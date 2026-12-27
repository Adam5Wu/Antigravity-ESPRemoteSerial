/*
 * Serial Monitor Auxiliary Side Pane Frontend Entrypoint.
 *
 * Modular UI client for shared `serial_monitor.py` brokers via the Node.js sidecar:
 * - Discovers running brokers & persisted bookmarks via `POST /api/targets`
 * - Long-polls `POST /api/stream` (receiving lines, broker state, and merged target updates)
 * - Releases its UI watch lease on Detach or tab close so brokers still idle-exit
 */
import { apiFetch, apiPost, hideToast, observeThemeScheme, showToast } from './ui/api.js';
import { createArmControlsRegistry } from './ui/armControls.js';
import { compileQuery, computeUnreadDividerSeq, createLogViewport } from './ui/logView.js';
import { createRenderer, effectiveBrokerInfo } from './ui/render.js';
import { normalizeSortBy, normalizeSortDir, sortTargetsList } from './ui/sort.js';

const IDLE_TARGETS_POLL_MS = 10_000;

export function initMonitorApp(env = globalThis) {
  const doc = env.document;
  const win = env.window || env;
  const setT = env.setTimeout || setTimeout;
  const clearT = env.clearTimeout || clearTimeout;
  const setInt = env.setInterval || setInterval;
  const clearInt = env.clearInterval || clearInterval;
  const AbortCtrl = env.AbortController || AbortController;

  const $ = (id) => doc.getElementById(id);
  const h = (tag, cls, text, ...kids) => {
    const el = doc.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = String(text);
    if (kids.length) el.append(...kids);
    return el;
  };

  const clientId = `ui_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

  const state = {
    targets: [],
    selectedKey: null,
    initialLoadDone: false,
    sortBy: 'endpoint',
    sortDir: 'asc',
    sortEpoch: 0,
    sortInFlight: 0,

    // Stream state for selectedKey
    attached: false,
    connecting: false,
    sessionId: null,
    streamState: 'detached', // connecting | attached | reconnecting | stopped | detached
    sinceSeq: 0,
    sinceStateSeq: 0,
    liveBroker: null,
    pollEpoch: 0,
    pollAbort: null,

    // Log buffer & viewport state
    lines: [],
    clearedUpToSeq: 0,
    pendingRenderQueue: [],
    rafScheduled: false,
    following: true,
    scrolledUnreadCount: 0,

    // View toggles & search/highlight/filter
    showTs: true,
    wrapLines: true,
    filterOnly: false,
    filterRaw: '',
    querySpec: null,
    filterMatchCount: 0,
    filterTotalPool: 0,

    // Drawer / toast / visibility
    drawerOpen: false,
    toastTimer: null,
    actionBusy: false,
    pinBusy: false,
    unreadDivider: null,
    unreadDividerRendered: false,
    paneVisible: true,
    pausedByHide: false,
    hiddenPinnedKeys: [],
    hideDetachTimer: null,
    idleDiscoveryTimer: null,
  };

  const themeObserver = observeThemeScheme(env);

  function getSelectedTarget() {
    if (!state.selectedKey) return null;
    return state.targets.find((t) => t.targetKey === state.selectedKey) || null;
  }

  function setTargets(list) {
    state.targets = sortTargetsList(Array.isArray(list) ? list : [], state.sortBy, state.sortDir);
  }

  const armRegistry = createArmControlsRegistry({
    isBusy: () => state.actionBusy,
  });

  const stopBrokerCtrl = armRegistry.createTwoClickControl({
    btn: $('btn-stop'),
    labelEl: $('btn-stop-label'),
    idleLabel: 'Stop',
    armedLabel: 'Confirm',
    idleAria: 'Stop background broker daemon and release remote port (click twice to confirm)',
    armedAria: 'Confirm stopping background broker daemon',
  });

  const logView = createLogViewport({
    $,
    h,
    state,
    getSelectedTarget,
    env,
  });

  let renderer = null;

  function renderHeaderAndTargets() {
    renderer.renderHeaderAndTargets();
  }

  function renderMonitorToolbar() {
    renderer.renderMonitorToolbar();
  }

  // ---------- Stream Lifecycle & Long-Poll ----------
  function cancelActivePoll() {
    state.pollEpoch++;
    if (state.pollAbort) {
      try {
        state.pollAbort.abort();
      } catch {
        // ignore
      }
      state.pollAbort = null;
    }
  }

  function applyStreamSnapshot(snap) {
    if (!snap) return;

    if (snap.sessionId && snap.sessionId !== state.sessionId) {
      state.sessionId = snap.sessionId;
      state.lines = [];
      state.pendingRenderQueue = [];
      state.clearedUpToSeq = 0;
      state.sinceSeq = 0;
      logView.renderFullViewport();
    } else if (snap.truncated) {
      state.lines = [];
      state.pendingRenderQueue = [];
      state.clearedUpToSeq = 0;
      logView.renderFullViewport();
    }

    if (Array.isArray(snap.targets)) {
      if (state.sortInFlight === 0) {
        if (snap.sortBy !== undefined) state.sortBy = normalizeSortBy(snap.sortBy);
        if (snap.sortDir !== undefined) state.sortDir = normalizeSortDir(snap.sortDir);
      }
      setTargets(snap.targets);
    }

    state.streamState = snap.streamState || state.streamState;
    state.sinceStateSeq = Number(snap.stateSeq || 0);
    if (typeof snap.seq === 'number' && snap.seq > state.sinceSeq) {
      state.sinceSeq = snap.seq;
    }
    state.liveBroker = snap.broker || null;

    if (Array.isArray(snap.lines) && snap.lines.length > 0) {
      logView.enqueueLines(snap.lines);
    }

    if (state.unreadDivider && state.unreadDivider.seq === null && state.lines.length > 0) {
      state.unreadDivider.seq = computeUnreadDividerSeq(state.lines, state.unreadDivider.count);
      if (state.unreadDivider.seq !== null) {
        logView.renderFullViewport();
      }
    }

    if (snap.streamState === 'stopped' || snap.streamState === 'detached') {
      state.attached = false;
      state.liveBroker = null;
      if (snap.streamState === 'stopped' && !snap.broker) {
        const sel = getSelectedTarget();
        if (sel) {
          sel.active = false;
          sel.broker = null;
        }
      }
    } else {
      state.attached = true;
    }

    renderHeaderAndTargets();
  }

  async function runStreamLoop(targetKey, epoch) {
    while (state.pollEpoch === epoch && state.attached && state.selectedKey === targetKey) {
      const controller = new AbortCtrl();
      state.pollAbort = controller;
      try {
        const snap = await apiPost(
          '/api/stream',
          {
            targetKey,
            clientId,
            sinceSeq: state.sinceSeq,
            sinceStateSeq: state.sinceStateSeq,
            waitMs: 10_000,
          },
          { signal: controller.signal },
          env
        );
        if (state.pollEpoch !== epoch) return;
        applyStreamSnapshot(snap);

        if (snap.streamState === 'stopped' || snap.streamState === 'detached') {
          if (!Array.isArray(snap.targets)) {
            await refreshTargets();
          }
          logView.renderFullViewport();
          return;
        }
      } catch {
        if (controller.signal.aborted || state.pollEpoch !== epoch) return;
        await new Promise((r) => setT(r, 900));
      } finally {
        if (state.pollAbort === controller) {
          state.pollAbort = null;
        }
      }
    }
  }

  function resetLogState() {
    state.lines = [];
    state.pendingRenderQueue = [];
    state.clearedUpToSeq = 0;
    state.sessionId = null;
    state.sinceSeq = 0;
    state.sinceStateSeq = 0;
    state.following = true;
    state.scrolledUnreadCount = 0;
    state.unreadDivider = null;
    state.unreadDividerRendered = false;
    state.filterMatchCount = 0;
    state.filterTotalPool = 0;
  }

  function applyAttachedSnapshot(res, { resetLogs = false, epoch = null } = {}) {
    if (resetLogs) {
      resetLogState();
    }
    if (Array.isArray(res?.targets)) {
      setTargets(res.targets);
    }
    if (res?.snapshot?.targetKey) {
      state.selectedKey = res.snapshot.targetKey;
    }
    const unreadCount = Math.max(0, Number(res?.snapshot?.unreadCount || 0));
    if (unreadCount > 0) {
      const startSeq =
        res.snapshot?.unreadStartSeq ??
        computeUnreadDividerSeq(res.snapshot?.lines || [], unreadCount);
      state.unreadDivider = { seq: startSeq, count: unreadCount };
      state.unreadDividerRendered = false;
    } else {
      state.unreadDivider = null;
      state.unreadDividerRendered = false;
    }
    state.attached = true;
    applyStreamSnapshot(res.snapshot);
    if (state.unreadDivider && !state.unreadDividerRendered && state.lines.length > 0) {
      logView.renderFullViewport();
    } else if (state.lines.length === 0) {
      logView.renderFullViewport();
    }
    runStreamLoop(state.selectedKey, epoch ?? state.pollEpoch);
  }

  async function connectToTarget(payload, { resetLogsIfNewTarget = false } = {}) {
    cancelActivePoll();
    const epoch = state.pollEpoch;

    if (resetLogsIfNewTarget) {
      resetLogState();
    }

    state.connecting = true;
    renderHeaderAndTargets();
    logView.renderFullViewport();

    try {
      const res = await apiPost('/api/connect', { ...payload, clientId }, {}, env);
      if (state.pollEpoch !== epoch) return;

      state.connecting = false;
      applyAttachedSnapshot(res, { resetLogs: false, epoch });
    } catch (err) {
      state.connecting = false;
      state.attached = false;
      renderHeaderAndTargets();
      logView.renderFullViewport();
      showToast($, state, err.message || 'Failed to attach to serial broker', true, 3200, env);
    }
  }

  async function detachCurrentTarget({ fromAutoHide = false } = {}) {
    armRegistry.disarmAllTwoClick();
    const key = state.selectedKey;
    const wasAttached = state.attached;
    cancelActivePoll();
    if (fromAutoHide) {
      state.hiddenPinnedKeys = state.targets.filter((t) => t.pinned).map((t) => t.targetKey);
      state.pausedByHide = wasAttached;
    } else {
      state.pausedByHide = false;
    }
    state.attached = false;
    state.connecting = false;
    state.streamState = 'detached';
    state.liveBroker = null;
    renderHeaderAndTargets();

    if (!fromAutoHide && !key) return;
    try {
      const body = fromAutoHide ? { clientId } : { targetKey: key, clientId };
      const res = await apiPost('/api/detach', body, {}, env);
      if (Array.isArray(res.targets)) {
        setTargets(res.targets);
      }
      renderHeaderAndTargets();
    } catch (err) {
      if (!fromAutoHide) {
        showToast($, state, err.message || 'Detach failed', true, 3200, env);
      }
    }
  }

  async function togglePinTarget(target, { forcePinned = null, spawnIfMissing = true, silent = false } = {}) {
    if (!target || state.pinBusy) return;
    const nextPinned = forcePinned !== null ? Boolean(forcePinned) : !Boolean(target.pinned);
    const isSelected = target.targetKey === state.selectedKey;
    if (nextPinned && (target.broker?.unresponsive || target.broker?.state === 'unresponsive')) {
      showToast($, state, 'Broker is unresponsive; click Stop to terminate and clean up', true, 3200, env);
      return;
    }

    state.pinBusy = true;
    renderMonitorToolbar();
    try {
      const res = await apiPost(
        '/api/pin',
        {
          targetKey: target.targetKey,
          clientId,
          pinned: nextPinned,
          activeView: isSelected,
          spawnIfMissing,
        },
        {},
        env
      );
      if (Array.isArray(res.targets)) {
        setTargets(res.targets);
      }
      if (target.targetKey === state.selectedKey && nextPinned && res.snapshot && !state.attached) {
        cancelActivePoll();
        applyAttachedSnapshot(res, { resetLogs: false, epoch: state.pollEpoch });
      }
      if (!silent) {
        showToast(
          $,
          state,
          nextPinned ? 'Pinned — connection stays alive across tab switches' : 'Unpinned',
          false,
          2000,
          env
        );
      }
    } catch (err) {
      if (!silent) {
        showToast($, state, err.message || 'Failed to update pin state', true, 3200, env);
      }
    } finally {
      state.pinBusy = false;
      renderHeaderAndTargets();
    }
  }

  async function handleTargetChipClick(target) {
    const switching = state.selectedKey !== target.targetKey;
    if (switching) {
      armRegistry.disarmAllTwoClick();
    }
    const isUnresponsive = Boolean(target?.broker?.unresponsive || target?.broker?.state === 'unresponsive');
    if (isUnresponsive) {
      const wasAttached = state.attached;
      cancelActivePoll();
      renderer.closeMarkBar();
      state.selectedKey = target.targetKey;
      state.pausedByHide = false;
      state.attached = false;
      state.connecting = false;
      state.streamState = 'detached';
      state.liveBroker = null;
      resetLogState();
      renderHeaderAndTargets();
      logView.renderFullViewport();
      if (wasAttached) {
        try {
          const res = await apiPost('/api/detach', { clientId, keepPinned: true }, {}, env);
          if (Array.isArray(res.targets)) {
            setTargets(res.targets);
          }
        } catch {
          // Best-effort detach when selecting an unresponsive broker
        }
        renderHeaderAndTargets();
        logView.renderFullViewport();
      }
      showToast($, state, 'Broker is unresponsive; click Stop to terminate and clean up', true, 3200, env);
      return;
    }

    state.selectedKey = target.targetKey;
    state.pausedByHide = false;
    if (switching) {
      renderer.closeMarkBar();
      if (!state.attached) {
        state.streamState = 'detached';
        state.liveBroker = null;
      }
    }
    if (switching || !state.attached) {
      await connectToTarget({ targetKey: target.targetKey }, { resetLogsIfNewTarget: switching });
    } else {
      renderHeaderAndTargets();
    }
  }

  renderer = createRenderer({
    $,
    h,
    state,
    getSelectedTarget,
    stopBrokerCtrl,
    onTogglePin: togglePinTarget,
    onSelectChip: handleTargetChipClick,
    env,
  });

  // ---------- Target Discovery (POST /api/targets) ----------
  async function refreshTargets() {
    try {
      const reqSortEpoch = state.sortEpoch;
      const data = await apiPost('/api/targets', { clientId }, {}, env);
      if (reqSortEpoch === state.sortEpoch && state.sortInFlight === 0) {
        if (data.sortBy !== undefined) state.sortBy = normalizeSortBy(data.sortBy);
        if (data.sortDir !== undefined) state.sortDir = normalizeSortDir(data.sortDir);
      }
      setTargets(Array.isArray(data.targets) ? data.targets : []);

      if (!state.initialLoadDone) {
        state.initialLoadDone = true;
        if (state.targets.length === 0) {
          renderer.openDrawer();
          renderHeaderAndTargets();
          return;
        }

        const preferred =
          state.targets.find((t) => t.active && t.targetKey === data.lastSelectedTargetKey) ||
          state.targets.find((t) => t.active) ||
          state.targets.find((t) => t.targetKey === data.lastSelectedTargetKey) ||
          state.targets[0];

        if (preferred) {
          state.selectedKey = preferred.targetKey;
          renderHeaderAndTargets();
          logView.renderFullViewport();
          return;
        }
      }

      const prevSelectedKey = state.selectedKey;
      if (state.selectedKey && !state.targets.some((t) => t.targetKey === state.selectedKey)) {
        state.selectedKey = state.targets[0]?.targetKey || null;
      } else if (!state.selectedKey && state.targets.length > 0) {
        state.selectedKey = state.targets[0].targetKey;
      }

      const sel = state.selectedKey ? state.targets.find((t) => t.targetKey === state.selectedKey) : null;
      if (
        !state.attached &&
        !state.connecting &&
        !state.actionBusy &&
        state.streamState === 'stopped' &&
        (sel?.active || state.selectedKey !== prevSelectedKey)
      ) {
        state.streamState = 'detached';
      }

      if (state.attached && sel?.broker) {
        state.liveBroker = sel.broker;
      }

      if (
        state.paneVisible &&
        (state.pausedByHide || state.hiddenPinnedKeys.length > 0) &&
        !state.connecting
      ) {
        const wasPausedByHide = state.pausedByHide;
        const restorePinned = [...state.hiddenPinnedKeys];
        state.pausedByHide = false;
        state.hiddenPinnedKeys = [];

        const restoredSelected = restorePinned.includes(state.selectedKey);
        for (const k of restorePinned) {
          const tgt = state.targets.find((t) => t.targetKey === k);
          if (tgt?.active && !tgt.broker?.unresponsive) {
            await togglePinTarget(tgt, { forcePinned: true, spawnIfMissing: false, silent: true });
          }
        }

        if (wasPausedByHide && !restoredSelected && !state.attached && state.selectedKey) {
          const cur = getSelectedTarget();
          if (cur?.active && !cur.broker?.unresponsive) {
            connectToTarget({ targetKey: cur.targetKey, spawnIfMissing: false }, { resetLogsIfNewTarget: false });
            return;
          }
        }
      }

      renderHeaderAndTargets();
    } catch {
      // Ignore transient background poll error
    }
  }

  async function applySortChange(nextSortBy, nextSortDir) {
    state.sortBy = normalizeSortBy(nextSortBy);
    state.sortDir = normalizeSortDir(nextSortDir);
    const epoch = ++state.sortEpoch;
    state.sortInFlight++;
    setTargets(state.targets);
    renderHeaderAndTargets();

    try {
      const res = await apiPost('/api/targets/sort', { sortBy: state.sortBy, sortDir: state.sortDir }, {}, env);
      if (epoch !== state.sortEpoch) return;
      state.sortBy = normalizeSortBy(res.sortBy);
      state.sortDir = normalizeSortDir(res.sortDir);
      setTargets(state.targets);
      renderHeaderAndTargets();
    } catch (err) {
      if (epoch !== state.sortEpoch) return;
      showToast($, state, err.message || 'Failed to update sort order', true, 3200, env);
      refreshTargets();
    } finally {
      state.sortInFlight = Math.max(0, state.sortInFlight - 1);
    }
  }

  async function runAction(action, extra = {}, successMsg = '') {
    const target = getSelectedTarget();
    if (!target || state.actionBusy) return;

    state.actionBusy = true;
    renderMonitorToolbar();
    try {
      const res = await apiPost(
        '/api/action',
        {
          targetKey: target.targetKey,
          clientId,
          action,
          ...extra,
        },
        {},
        env
      );
      if (Array.isArray(res.targets)) {
        setTargets(res.targets);
      }
      if (action === 'stop') {
        cancelActivePoll();
        state.attached = false;
        state.streamState = 'stopped';
        state.liveBroker = null;
      }
      if (successMsg) {
        showToast($, state, successMsg, false, 2000, env);
      }
    } catch (err) {
      showToast($, state, err.message || `Action '${action}' failed`, true, 3200, env);
    } finally {
      state.actionBusy = false;
      renderHeaderAndTargets();
    }
  }

  // ---------- Event Wiring ----------
  $('toast').addEventListener('click', () => hideToast($, state, env));

  $('refresh-btn').addEventListener('click', () => {
    refreshTargets();
  });

  const sortKeySelect = $('sort-key-select');
  if (sortKeySelect) {
    sortKeySelect.addEventListener('change', () => {
      applySortChange(sortKeySelect.value, state.sortDir);
    });
  }

  const sortDirBtn = $('sort-dir-btn');
  if (sortDirBtn) {
    sortDirBtn.addEventListener('click', () => {
      applySortChange(state.sortBy, state.sortDir === 'desc' ? 'asc' : 'desc');
    });
  }

  $('toggle-drawer-btn').addEventListener('click', () => {
    if (state.drawerOpen) renderer.closeDrawer();
    else renderer.openDrawer(null);
  });

  $('edit-target-btn').addEventListener('click', () => {
    const tgt = getSelectedTarget();
    if (!tgt) return;
    if (state.drawerOpen && $('edit-prev-key').value === tgt.targetKey) {
      renderer.closeDrawer();
    } else {
      renderer.openDrawer(tgt);
    }
  });

  $('cfg-host').addEventListener('input', () => {
    const raw = $('cfg-host').value.trim();
    const urlMatch = /^[a-z0-9+.-]+:\/\/([^/:?\s]+):(\d{1,5})/i.exec(raw);
    if (urlMatch) {
      $('cfg-host').value = urlMatch[1];
      $('cfg-port').value = urlMatch[2];
    } else {
      const hpMatch = /^([^\s:/?]+):(\d{1,5})$/.exec(raw);
      if (hpMatch) {
        $('cfg-host').value = hpMatch[1];
        $('cfg-port').value = hpMatch[2];
      }
    }
    renderer.syncPortFieldVisibility();
  });

  $('cfg-port').addEventListener(
    'wheel',
    (ev) => {
      if (doc.activeElement !== $('cfg-port')) return;
      ev.preventDefault();
      const cur = Number.parseInt($('cfg-port').value || '3030', 10) || 3030;
      const delta = ev.deltaY < 0 ? 1 : -1;
      $('cfg-port').value = String(Math.max(1, Math.min(65535, cur + delta)));
    },
    { passive: false }
  );

  $('cfg-baud-select').addEventListener('change', () => {
    const isCustom = $('cfg-baud-select').value === 'custom';
    $('cfg-baud-custom').classList.toggle('hidden', !isCustom);
    if (isCustom) $('cfg-baud-custom').focus();
  });

  $('cfg-cancel-btn').addEventListener('click', () => renderer.closeDrawer());

  $('cfg-save-btn').addEventListener('click', async () => {
    try {
      const spec = renderer.readDrawerSpec();
      const res = await apiPost('/api/targets/save', { ...spec, clientId }, {}, env);
      setTargets(res.targets || state.targets);
      state.selectedKey = res.targetKey || state.selectedKey;
      renderer.closeDrawer();
      renderHeaderAndTargets();
      logView.renderFullViewport();
      showToast($, state, 'Target saved', false, 1800, env);
    } catch (err) {
      showToast($, state, err.message || 'Invalid target settings', true, 3200, env);
    }
  });

  $('cfg-delete-btn').addEventListener('click', async () => {
    const prevKey = $('edit-prev-key').value.trim();
    if (!prevKey) return;
    try {
      const res = await apiPost('/api/targets/delete', { targetKey: prevKey, clientId }, {}, env);
      setTargets(res.targets || []);
      if (state.selectedKey === prevKey && !state.targets.some((t) => t.targetKey === prevKey)) {
        cancelActivePoll();
        state.attached = false;
        state.connecting = false;
        state.streamState = 'detached';
        state.liveBroker = null;
        resetLogState();
        state.selectedKey = state.targets[0]?.targetKey || null;
      }
      renderer.closeDrawer();
      renderHeaderAndTargets();
      logView.renderFullViewport();
      showToast($, state, 'Removed saved bookmark', false, 1800, env);
    } catch (err) {
      showToast($, state, err.message || 'Delete failed', true, 3200, env);
    }
  });

  $('target-drawer').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      const spec = renderer.readDrawerSpec();
      renderer.closeDrawer();
      await connectToTarget(
        { ...spec, save: true },
        { resetLogsIfNewTarget: spec.prevTargetKey !== state.selectedKey }
      );
    } catch (err) {
      showToast($, state, err.message || 'Failed to connect', true, 3200, env);
    }
  });

  $('btn-attach').addEventListener('click', async () => {
    const tgt = getSelectedTarget();
    if (!tgt) return;
    if (state.attached) {
      await detachCurrentTarget();
      logView.renderFullViewport();
    } else {
      await connectToTarget({ targetKey: tgt.targetKey }, { resetLogsIfNewTarget: false });
    }
  });

  $('btn-reboot').addEventListener('click', () => {
    runAction('reboot', {}, 'RTS hardware reboot pulsed');
  });

  $('btn-pause').addEventListener('click', () => {
    const tgt = getSelectedTarget();
    const broker = effectiveBrokerInfo(state, tgt);
    if (broker?.state === 'paused') {
      runAction('resume', {}, 'Serial port resumed');
    } else {
      runAction('pause', { timeout: 300 }, 'Serial port paused (5m safety timeout)');
    }
  });

  $('btn-mark').addEventListener('click', (ev) => {
    if (ev.shiftKey) {
      renderer.openMarkBar();
      return;
    }
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const autoLabel = `mark-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    runAction('mark', { label: autoLabel });
  });

  $('mark-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const label = $('mark-input').value.trim() || 'checkpoint';
    renderer.closeMarkBar();
    runAction('mark', { label });
  });

  $('mark-cancel').addEventListener('click', () => renderer.closeMarkBar());

  $('btn-stop').addEventListener('click', () => {
    const tgt = getSelectedTarget();
    if (!tgt) return;
    stopBrokerCtrl.handleClick(tgt.targetKey, () => {
      runAction('stop', {}, 'Serial broker stopped');
    });
  });

  $('filter-input').addEventListener('input', () => {
    state.filterRaw = $('filter-input').value;
    state.querySpec = compileQuery(state.filterRaw);
    logView.renderFullViewport();
  });

  $('filter-clear').addEventListener('click', () => {
    $('filter-input').value = '';
    state.filterRaw = '';
    state.querySpec = null;
    logView.renderFullViewport();
  });

  $('toggle-filter').addEventListener('click', () => {
    state.filterOnly = !state.filterOnly;
    $('toggle-filter').classList.toggle('active', state.filterOnly);
    logView.renderFullViewport();
  });

  $('toggle-ts').addEventListener('click', () => {
    state.showTs = !state.showTs;
    $('toggle-ts').classList.toggle('active', state.showTs);
    $('log-viewport').classList.toggle('hide-ts', !state.showTs);
    if (state.querySpec) {
      logView.renderFullViewport();
    }
  });

  $('toggle-wrap').addEventListener('click', () => {
    state.wrapLines = !state.wrapLines;
    $('toggle-wrap').classList.toggle('active', state.wrapLines);
    $('log-viewport').classList.toggle('wrap-lines', state.wrapLines);
  });

  $('btn-clear').addEventListener('click', () => {
    state.clearedUpToSeq = state.sinceSeq;
    state.scrolledUnreadCount = 0;
    state.unreadDivider = null;
    state.unreadDividerRendered = false;
    logView.renderFullViewport();
  });

  $('log-viewport').addEventListener('scroll', () => {
    const vp = $('log-viewport');
    const distFromBottom = vp.scrollHeight - vp.scrollTop - vp.clientHeight;
    const atBottom = distFromBottom <= 28;
    if (atBottom !== state.following) {
      state.following = atBottom;
      if (atBottom) state.scrolledUnreadCount = 0;
      logView.updateFollowPill();
    }
  });

  $('follow-pill').addEventListener('click', () => logView.scrollToBottom());

  function cleanupApp() {
    cancelActivePoll();
    armRegistry.destroy();
    themeObserver?.disconnect?.();
    if (state.hideDetachTimer) {
      clearT(state.hideDetachTimer);
      state.hideDetachTimer = null;
    }
    if (state.idleDiscoveryTimer) {
      clearInt(state.idleDiscoveryTimer);
      state.idleDiscoveryTimer = null;
    }
    if (state.toastTimer) {
      clearT(state.toastTimer);
      state.toastTimer = null;
    }
  }

  win.addEventListener('pagehide', () => {
    cleanupApp();
    try {
      apiFetch(
        '/api/detach',
        {
          method: 'POST',
          body: JSON.stringify({ clientId }),
          keepalive: true,
        },
        env
      );
    } catch {
      // 15s sidecar lease TTL cleans up automatically as fallback
    }
  });

  function computePaneVisible() {
    if (doc.visibilityState === 'hidden') return false;
    const docEl = doc.documentElement;
    return docEl.clientWidth > 16 && docEl.clientHeight > 16;
  }

  function updatePaneVisibility() {
    const visible = computePaneVisible();
    if (visible === state.paneVisible) return;
    state.paneVisible = visible;

    if (!visible) {
      const hasLiveUiSessions = state.attached || state.targets.some((t) => t.pinned);
      if (hasLiveUiSessions && !state.hideDetachTimer) {
        state.hideDetachTimer = setT(() => {
          state.hideDetachTimer = null;
          if (!state.paneVisible && (state.attached || state.targets.some((t) => t.pinned))) {
            detachCurrentTarget({ fromAutoHide: true });
          }
        }, 3000);
      }
    } else {
      if (state.hideDetachTimer) {
        clearT(state.hideDetachTimer);
        state.hideDetachTimer = null;
      }
      refreshTargets();
    }
  }

  state.paneVisible = computePaneVisible();
  doc.addEventListener('visibilitychange', updatePaneVisibility);
  const ResizeObs = env.ResizeObserver;
  if (typeof ResizeObs === 'function' && doc.documentElement) {
    new ResizeObs(updatePaneVisibility).observe(doc.documentElement);
  }

  if (win && typeof win.__testHooks === 'function') {
    win.__testHooks({
      createTwoClickControl: armRegistry.createTwoClickControl,
      disarmAllTwoClick: armRegistry.disarmAllTwoClick,
      state,
      enqueueLines: logView.enqueueLines,
      flushPendingLines: logView.flushPendingLines,
      renderFullViewport: logView.renderFullViewport,
      applyAttachedSnapshot,
      compileQuery,
    });
  }

  if (state.paneVisible) {
    refreshTargets();
  }
  state.idleDiscoveryTimer = setInt(() => {
    // Active streams receive merged targets directly inside POST /api/stream long-poll responses.
    if (state.paneVisible && !state.attached && !state.connecting) {
      refreshTargets();
    }
  }, IDLE_TARGETS_POLL_MS);

  return {
    state,
    cleanup: cleanupApp,
    refreshTargets,
  };
}

if (typeof document !== 'undefined' && typeof window !== 'undefined' && !window.__MONITOR_APP_NO_AUTO_INIT__) {
  initMonitorApp(globalThis);
}
