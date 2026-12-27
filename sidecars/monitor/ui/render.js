/**
 * Header target chips, monitor toolbar, target configuration drawer, and mark bar rendering.
 */
import { SORT_LABELS } from './sort.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PIN_SVG_PATH_D =
  'M9.828.722a.5.5 0 0 1 .354.146l4.95 4.95a.5.5 0 0 1-.707.707l-.707-.707-3.182 3.182.707 2.829a.5.5 0 0 1-.838.474l-2.475-2.475-3.535 3.535a.5.5 0 0 1-.707-.707l3.535-3.535L4.16 6.544a.5.5 0 0 1 .474-.838l2.829.707 3.182-3.182-.707-.707a.5.5 0 0 1 .354-.854z';
const PRESET_BAUDS = new Set(['9600', '57600', '74880', '115200', '230400', '460800', '921600']);

export function formatUnreadBadge(count) {
  return count > 99 ? '99+' : String(count);
}

export function formatBytes(n) {
  const bytes = Number(n) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function effectiveBrokerInfo(state, target) {
  if (!target) return null;
  if (state.selectedKey === target.targetKey && state.liveBroker) {
    return {
      pid: state.liveBroker.pid,
      state: state.liveBroker.state || 'streaming',
      unresponsive: Boolean(state.liveBroker.unresponsive || state.liveBroker.state === 'unresponsive'),
      baud: state.liveBroker.baud || target.configuredBaud,
      watcherCount: Number(state.liveBroker.watcherCount ?? 0),
      watchers: state.liveBroker.watchers || [],
      leaseHolder: state.liveBroker.leaseHolder || null,
      linesLogged: Number(state.liveBroker.linesLogged ?? 0),
      bytesRx: Number(state.liveBroker.bytesRx ?? 0),
      logFile: state.liveBroker.logFile || null,
      logStorage: state.liveBroker.logStorage || null,
    };
  }
  return target.broker || null;
}

export function createRenderer({
  $,
  h,
  state,
  getSelectedTarget,
  stopBrokerCtrl,
  onTogglePin,
  onSelectChip,
  env = globalThis,
}) {
  const doc = env.document;
  const setT = env.setTimeout || setTimeout;

  function createPinSvg() {
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'chip-pin-svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    const path = doc.createElementNS(SVG_NS, 'path');
    path.setAttribute('fill', 'currentColor');
    path.setAttribute('d', PIN_SVG_PATH_D);
    svg.appendChild(path);
    return svg;
  }

  function renderSortControls() {
    const label = $('sort-key-label');
    const sel = $('sort-key-select');
    const dirBtn = $('sort-dir-btn');
    if (label) label.textContent = SORT_LABELS[state.sortBy] || 'IP / Host';
    if (sel) sel.value = state.sortBy;
    if (dirBtn) {
      const isDesc = state.sortDir === 'desc';
      dirBtn.textContent = isDesc ? '↓' : '↑';
      dirBtn.title = isDesc
        ? 'Sorted descending (click for ascending)'
        : 'Sorted ascending (click for descending)';
      dirBtn.setAttribute(
        'aria-label',
        isDesc ? 'Sort descending; click for ascending' : 'Sort ascending; click for descending'
      );
    }
  }

  function renderMonitorToolbar() {
    const target = getSelectedTarget();
    if (!target) return;

    const broker = effectiveBrokerInfo(state, target);
    const isRunning =
      Boolean(broker) && (state.streamState !== 'stopped' || (!state.attached && !state.actionBusy));
    const bState = broker?.state || 'idle';
    const baud = broker?.baud || target.configuredBaud;

    const pill = $('status-pill');
    const statusText = $('status-text');
    pill.className = 'status-pill';

    if (state.connecting) {
      pill.classList.add('state-reconnecting');
      statusText.textContent = 'Connecting…';
    } else if (!isRunning) {
      pill.classList.add('state-idle');
      statusText.textContent = 'Idle';
    } else if (bState === 'unresponsive') {
      pill.classList.add('state-unresponsive');
      statusText.textContent = 'Unresponsive';
    } else if (bState === 'leased') {
      pill.classList.add('state-leased');
      const reason = broker?.leaseHolder?.reason || 'esptool';
      statusText.textContent = `Flashing (${reason})`;
    } else if (bState === 'paused') {
      pill.classList.add('state-paused');
      statusText.textContent = 'Paused';
    } else if (bState === 'reconnecting' || state.streamState === 'reconnecting') {
      pill.classList.add('state-reconnecting');
      statusText.textContent = 'Reconnecting…';
    } else if (state.attached) {
      pill.classList.add('state-streaming');
      statusText.textContent = 'Streaming';
    } else {
      pill.classList.add('state-streaming');
      statusText.textContent = 'Running (Detached)';
    }

    const titlePrefix = target.nickname ? `${target.nickname} · ` : '';
    $('endpoint-summary').textContent = `${titlePrefix}${target.displayEndpoint} @ ${baud}`;

    const tel = $('telemetry-label');
    if (isRunning && broker) {
      const wCount = broker.watcherCount ?? 0;
      const storageSuffix =
        broker.logStorage === 'ramdisk'
          ? ' · RAM'
          : broker.logStorage === 'disk'
            ? ' · Disk'
            : '';
      tel.textContent = `${wCount}w · ${formatBytes(broker.bytesRx)}${storageSuffix}`;
      const tierLabel =
        broker.logStorage === 'ramdisk'
          ? 'RAMDisk'
          : broker.logStorage === 'disk'
            ? 'Disk'
            : '';
      const watcherNames = (broker.watchers || []).map((w) => w.label || `pid-${w.pid}`).join(', ') || 'none';
      tel.title = [
        `Broker PID: ${broker.pid}`,
        `Watchers (${wCount}): ${watcherNames}`,
        `Lines logged: ${broker.linesLogged}`,
        broker.logFile ? `Log${tierLabel ? ` (${tierLabel})` : ''}: ${broker.logFile}` : '',
      ]
        .filter(Boolean)
        .join('\n');
    } else {
      tel.textContent = target.saved ? 'Saved' : '';
      tel.title = target.portUrl || '';
    }

    const attachBtn = $('btn-attach');
    const isUnresponsive = bState === 'unresponsive';
    if (state.connecting) {
      attachBtn.textContent = 'Connecting…';
      attachBtn.disabled = true;
      attachBtn.classList.remove('ctrl-primary');
    } else if (state.attached) {
      attachBtn.textContent = 'Detach';
      attachBtn.disabled = false;
      attachBtn.classList.remove('ctrl-primary');
      attachBtn.title = 'Detach this UI view (broker stays alive for agents or idles out after 60s)';
    } else if (isRunning) {
      attachBtn.textContent = 'Attach';
      attachBtn.disabled = isUnresponsive;
      attachBtn.classList.add('ctrl-primary');
      attachBtn.title = isUnresponsive
        ? 'Broker is unresponsive; click Stop to terminate and clean up'
        : 'Attach live UI stream to this running broker';
    } else {
      attachBtn.textContent = 'Start';
      attachBtn.disabled = false;
      attachBtn.classList.add('ctrl-primary');
      attachBtn.title = `Start serial broker (${target.displayEndpoint} @ ${baud}) and attach`;
    }

    const busyOrNotRunning = state.actionBusy || !isRunning;
    $('btn-reboot').disabled = busyOrNotRunning || isUnresponsive || bState === 'leased' || bState === 'paused';

    const pauseBtn = $('btn-pause');
    pauseBtn.disabled = busyOrNotRunning || isUnresponsive || bState === 'leased';
    if (bState === 'paused') {
      pauseBtn.textContent = 'Resume';
      pauseBtn.classList.add('ctrl-active');
      pauseBtn.title = 'Re-acquire serial port and resume streaming';
    } else {
      pauseBtn.textContent = 'Pause';
      pauseBtn.classList.remove('ctrl-active');
      pauseBtn.title = 'Temporarily release serial port';
    }

    $('btn-mark').disabled = busyOrNotRunning || isUnresponsive;
    const stopBtn = $('btn-stop');
    stopBtn.disabled = busyOrNotRunning;
    if (busyOrNotRunning && stopBrokerCtrl.armed) {
      stopBrokerCtrl.disarm();
    }
  }

  function renderHeaderAndTargets() {
    const activeCount = state.targets.filter((t) => t.active).length;
    const badge = $('header-badge');
    if (state.attached) {
      badge.textContent = activeCount > 1 ? `Attached · ${activeCount} active` : 'Attached';
      badge.classList.add('live');
    } else if (activeCount > 0) {
      badge.textContent = `${activeCount} active`;
      badge.classList.add('live');
    } else {
      badge.textContent = 'Idle';
      badge.classList.remove('live');
    }

    const row = $('target-row');
    const strip = $('target-strip');
    strip.textContent = '';
    if (state.targets.length === 0) {
      if (row) row.classList.add('hidden');
      strip.classList.add('hidden');
    } else {
      if (row) row.classList.remove('hidden');
      strip.classList.remove('hidden');
      for (const t of state.targets) {
        const isSelected = t.targetKey === state.selectedKey;
        const isPinned = Boolean(t.pinned);
        const isUnresponsive = Boolean(t.broker?.unresponsive || t.broker?.state === 'unresponsive');
        const unreadCount = !isSelected && t.active ? Math.max(0, Number(t.unreadCount || 0)) : 0;

        const chip = h('div', `target-chip${isSelected ? ' selected' : ''}${isPinned ? ' pinned' : ''}`);
        chip.setAttribute('data-target-key', t.targetKey);
        chip.setAttribute('role', 'tab');
        chip.setAttribute('tabindex', '0');
        chip.setAttribute('aria-selected', isSelected ? 'true' : 'false');

        const bState = t.broker?.state || (t.active ? 'streaming' : 'idle');
        const statusClass = t.active ? bState : 'idle';
        const nick = (t.nickname || '').trim();
        const labelName = nick || t.displayEndpoint;

        const hoverRing = h('span', 'chip-hover-ring');
        hoverRing.setAttribute('aria-hidden', 'true');
        const statusBtn = h(
          'button',
          `chip-status ${statusClass}`,
          null,
          h('span', `chip-dot ${statusClass}`),
          hoverRing,
          createPinSvg()
        );
        statusBtn.type = 'button';
        statusBtn.disabled = isUnresponsive && !isPinned;
        statusBtn.title = statusBtn.disabled
          ? 'Broker is unresponsive; click Stop to terminate'
          : isPinned
            ? 'Click to unpin'
            : 'Pin to persist connection';
        statusBtn.setAttribute('aria-label', isPinned ? `Unpin ${labelName}` : `Pin ${labelName}`);
        statusBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          onTogglePin(t);
        });
        chip.appendChild(statusBtn);

        chip.appendChild(h('span', 'chip-title', labelName));

        const baud = t.activeBaud || t.configuredBaud;
        if (!nick) {
          chip.appendChild(h('span', 'chip-sub', `${baud}`));
        }

        if (unreadCount > 0) {
          chip.appendChild(h('span', `chip-unread-pill ${statusClass}`, formatUnreadBadge(unreadCount)));
        }

        const pinTag = isPinned ? ' · pinned' : '';
        const unreadTag =
          unreadCount > 0 ? ` · ${unreadCount} new message${unreadCount === 1 ? '' : 's'}` : '';
        chip.title = `${nick ? `${nick} — ` : ''}${t.displayEndpoint} @ ${baud} baud (${
          t.active ? `active: ${bState}` : 'saved / idle'
        }${pinTag})${unreadTag} — Right-click to ${isPinned ? 'unpin' : 'pin'}`;

        chip.addEventListener('click', () => onSelectChip(t));
        chip.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            onSelectChip(t);
          }
        });
        chip.addEventListener('contextmenu', (ev) => {
          ev.preventDefault();
          onTogglePin(t);
        });
        strip.appendChild(chip);
      }
    }

    const hasTargets = state.targets.length > 0 || Boolean(state.selectedKey);
    $('empty-state').classList.toggle('hidden', hasTargets);
    $('monitor-section').classList.toggle('hidden', !hasTargets);

    renderSortControls();
    renderMonitorToolbar();
  }

  function syncPortFieldVisibility() {
    const val = $('cfg-host').value.trim();
    const isLocalCom = /^com\d+$/i.test(val);
    $('cfg-port-sep').classList.toggle('hidden', isLocalCom);
    $('cfg-port').classList.toggle('hidden', isLocalCom);
  }

  function setBaudControlValue(baud) {
    const str = String(baud || 74880);
    const sel = $('cfg-baud-select');
    const custom = $('cfg-baud-custom');
    if (PRESET_BAUDS.has(str)) {
      sel.value = str;
      custom.classList.add('hidden');
    } else {
      sel.value = 'custom';
      custom.value = str;
      custom.classList.remove('hidden');
    }
  }

  function getBaudControlValue() {
    const sel = $('cfg-baud-select').value;
    if (sel === 'custom') {
      return Number.parseInt($('cfg-baud-custom').value, 10);
    }
    return Number.parseInt(sel, 10);
  }

  function openDrawer(editTarget = null) {
    state.drawerOpen = true;
    $('target-drawer').classList.remove('hidden');
    $('toggle-drawer-btn').classList.add('active');

    if (editTarget) {
      $('edit-prev-key').value = editTarget.targetKey;
      $('cfg-host').value = editTarget.host || editTarget.displayEndpoint || '';
      $('cfg-port').value = editTarget.port || 3030;
      setBaudControlValue(editTarget.configuredBaud || editTarget.activeBaud || 74880);
      $('cfg-nickname').value = editTarget.nickname || '';
      $('cfg-delete-btn').classList.toggle('hidden', !editTarget.saved);
      $('cfg-connect-btn').textContent = editTarget.active ? 'Save & Attach' : 'Start & Save';
    } else {
      $('edit-prev-key').value = '';
      if (!$('cfg-host').value) {
        $('cfg-host').value = '';
        $('cfg-port').value = '3030';
        setBaudControlValue(74880);
      }
      $('cfg-nickname').value = '';
      $('cfg-delete-btn').classList.add('hidden');
      $('cfg-connect-btn').textContent = 'Connect';
    }

    syncPortFieldVisibility();
    setT(() => $('cfg-host').focus(), 20);
  }

  function closeDrawer() {
    state.drawerOpen = false;
    $('target-drawer').classList.add('hidden');
    $('toggle-drawer-btn').classList.remove('active');
    $('edit-prev-key').value = '';
  }

  function readDrawerSpec() {
    const host = $('cfg-host').value.trim();
    const isLocalCom = /^com\d+$/i.test(host);
    const port = isLocalCom ? '' : $('cfg-port').value.trim();
    const baud = getBaudControlValue();
    const nickname = $('cfg-nickname').value.trim();
    const prevTargetKey = $('edit-prev-key').value.trim() || undefined;
    return { host, port, baud, nickname, prevTargetKey };
  }

  function openMarkBar() {
    $('mark-form').classList.remove('hidden');
    const input = $('mark-input');
    if (!input.value) input.value = 'checkpoint';
    input.focus();
    input.select();
  }

  function closeMarkBar() {
    $('mark-form').classList.add('hidden');
  }

  return {
    renderHeaderAndTargets,
    renderMonitorToolbar,
    syncPortFieldVisibility,
    openDrawer,
    closeDrawer,
    readDrawerSpec,
    openMarkBar,
    closeMarkBar,
  };
}
