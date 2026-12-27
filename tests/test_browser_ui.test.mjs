import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  launchBrowser,
  resolveChromiumExecutable,
  runWithFailureArtifacts,
  shouldFailOnMissingBrowser,
} from '../shared/test/headlessBrowser.mjs';
import { startSidecar } from '../sidecars/monitor/main.mjs';
import { createStateStore } from '../sidecars/monitor/stateStore.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createFakeStreamManager() {
  let seq = 0;
  let stateSeq = 1;
  let sessionId = 'sess-browser-1';
  let brokerState = 'streaming';
  let logStorage = 'ramdisk';
  let attachedKey = null;
  let lines = [];
  const actions = [];
  const waiters = new Set();

  const notify = () => {
    stateSeq += 1;
    for (const wake of [...waiters]) {
      waiters.delete(wake);
      wake();
    }
  };

  const makeBroker = () => ({
    pid: 4242,
    state: brokerState,
    unresponsive: brokerState === 'unresponsive',
    baud: 74880,
    watcherCount: attachedKey ? 1 : 0,
    watchers: attachedKey ? [{ pid: process.pid, label: 'UI' }] : [],
    leaseHolder: null,
    linesLogged: lines.length,
    bytesRx: lines.reduce((sum, l) => sum + (l.text?.length || 0), 0),
    logFile: 'C:\\Temp\\esp-test.log',
    logStorage,
  });

  const makeSnapshot = (targetKey, sinceSeq = 0) => ({
    targetKey,
    sessionId,
    streamState: brokerState === 'stopped' ? 'stopped' : 'attached',
    seq,
    stateSeq,
    truncated: false,
    broker: brokerState === 'stopped' ? null : makeBroker(),
    lines: lines.filter((l) => l.seq > sinceSeq),
  });

  return {
    actions,
    pushLine(text, kind = 'device') {
      seq += 1;
      lines.push({
        seq,
        ts: '07:00:01.000',
        kind,
        text,
      });
      notify();
    },
    setBrokerState(nextState, nextStorage = logStorage) {
      brokerState = nextState;
      logStorage = nextStorage;
      notify();
    },
    touchClientPresence() {},
    syncActiveBrokers() {},
    syncClientReadBaselines() {},
    getAttachedTargetKeys() {
      return new Set(attachedKey ? [attachedKey] : []);
    },
    getClientTargetStatus(key) {
      return {
        attached: key === attachedKey,
        pinned: false,
        unreadCount: 0,
      };
    },
    async connect({ targetKey }) {
      attachedKey = targetKey;
      brokerState = 'streaming';
      sessionId = `sess-${targetKey}`;
      if (lines.length === 0) {
        seq = 1;
        lines = [
          { seq: 1, ts: '07:00:00.100', kind: 'device', text: 'I (100) boot: ESP8266 starting' },
        ];
      }
      notify();
      return makeSnapshot(targetKey, 0);
    },
    async setPin({ targetKey, pinned }) {
      return {
        pinned: Boolean(pinned),
        attached: targetKey === attachedKey,
        snapshot: targetKey === attachedKey ? makeSnapshot(targetKey, 0) : null,
      };
    },
    async detachClient(targetKey) {
      if (attachedKey === targetKey) attachedKey = null;
      notify();
    },
    _markClientSeen() {},
    async _snapshotActiveViewCursors() {},
    detachClientEverywhere() {
      attachedKey = null;
      notify();
    },
    async poll({ targetKey, sinceSeq = 0, sinceStateSeq = 0, waitMs = 1000 }) {
      if (sinceSeq >= seq && sinceStateSeq >= stateSeq && waitMs > 0) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            waiters.delete(finish);
            resolve();
          }, Math.min(waitMs, 1500));
          const finish = () => {
            clearTimeout(timer);
            resolve();
          };
          waiters.add(finish);
        });
      }
      return makeSnapshot(targetKey, sinceSeq);
    },
    async executeAction(targetKey, action, data) {
      actions.push({ targetKey, action, label: data?.label || '' });
      if (action === 'pause') {
        brokerState = 'paused';
      } else if (action === 'resume') {
        brokerState = 'streaming';
      } else if (action === 'stop') {
        brokerState = 'stopped';
        attachedKey = null;
      } else if (action === 'mark') {
        seq += 1;
        lines.push({
          seq,
          ts: '07:00:02.000',
          kind: 'mark',
          text: `MARK: ${data?.label || 'checkpoint'}`,
        });
      } else if (action === 'reboot') {
        seq += 1;
        lines.push({
          seq,
          ts: '07:00:03.000',
          kind: 'device',
          text: 'I (12) boot: RTS reboot ready',
        });
      }
      notify();
      return { ok: true, action };
    },
    closeAll() {
      for (const wake of [...waiters]) {
        waiters.delete(wake);
        wake();
      }
    },
  };
}

test('BrowserUi: full Serial Monitor side-pane workflows in Headless Chromium', async (t) => {
  const browserExe = resolveChromiumExecutable();
  if (!browserExe) {
    if (shouldFailOnMissingBrowser()) {
      assert.fail('No Chromium/Chrome/Edge executable available in CI.');
    }
    t.skip('No local Chromium/Chrome/Edge executable available.');
    return;
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'esp-browser-ui-'));
  const appDataDir = path.join(tempRoot, 'appData');
  fs.mkdirSync(appDataDir, { recursive: true });
  const stateFile = path.join(tempRoot, 'state.json');
  const token = 'esp-browser-token';
  const savedAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const savedExecData = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

  const streamManager = createFakeStreamManager();
  const stateStore = createStateStore(stateFile);
  const sidecar = await startSidecar({
    webPort: 0,
    uiToken: token,
    stateStore,
    streamManager,
  });

  const baseUrl = `http://127.0.0.1:${sidecar.webPort}/?token=${encodeURIComponent(token)}`;
  let browser;
  let page;

  try {
    browser = await launchBrowser({ executablePath: browserExe, viewport: { width: 420, height: 800 } });
    page = await browser.newPage();

    await runWithFailureArtifacts(page, 'esp-browser-ui', async () => {
      // 1. Empty state, theme sync, zero overflow, POST-only tokenized /api/*
      await page.goto(baseUrl);
      await page.waitForSelector('#empty-state', { visible: true });
      assert.equal(await page.getText('#header-badge'), 'Idle');
      await page.assertNoHorizontalOverflow();

      await page.dispatchHostMessage({
        type: 'theme-change',
        payload: { cssVariables: { '--background': '#1d1d1d', '--foreground': '#eeeeee' } },
      });
      await page.waitFor(() => document.documentElement.dataset.theme === 'dark', { message: 'dark theme sync' });
      await page.dispatchHostMessage({
        type: 'theme-change',
        payload: { cssVariables: { '--background': '#fafafa', '--foreground': '#222222' } },
      });
      await page.waitFor(() => document.documentElement.dataset.theme === 'light', { message: 'light theme sync' });

      const apiReqs = page.networkRequests.filter((r) => new URL(r.url).pathname.startsWith('/api/'));
      assert.ok(apiReqs.length >= 1, 'Expected initial /api/targets POST');
      assert.ok(apiReqs.every((r) => r.method === 'POST'), 'All /api/* requests must be POST');
      assert.ok(
        apiReqs.every((r) => {
          const hdrs = Object.fromEntries(
            Object.entries(r.requestHeaders || {}).map(([k, v]) => [k.toLowerCase(), v]),
          );
          return hdrs['x-sidecar-token'] === token;
        }),
        'All /api/* requests must carry X-Sidecar-Token',
      );

      // 2. + Target drawer: wheel port, custom baud reveal, Save remote target, local COM4 toggle, Edit & Delete
      if (!(await page.isVisible('#target-drawer'))) {
        await page.click('#toggle-drawer-btn');
      }
      await page.waitForSelector('#target-drawer', { visible: true });
      await page.fill('#cfg-host', '192.168.1.50');
      assert.equal(await page.getValue('#cfg-port'), '3030');
      await page.click('#cfg-port');
      await page.wheel('#cfg-port', -120);
      assert.equal(await page.getValue('#cfg-port'), '3031');
      await page.selectOption('#cfg-baud-select', 'custom');
      await page.waitForSelector('#cfg-baud-custom', { visible: true });
      await page.fill('#cfg-baud-custom', '128000');
      await page.fill('#cfg-nickname', 'Zeta Node');
      await page.click('#cfg-save-btn');
      await page.waitFor(
        () => document.querySelectorAll('#target-strip .target-chip').length === 1,
        { message: 'first saved target chip rendered' },
      );

      // Add a second target (local COM4 hides/disables port)
      if (!(await page.isVisible('#target-drawer'))) {
        await page.click('#toggle-drawer-btn');
      }
      await page.waitForSelector('#target-drawer', { visible: true });
      await page.fill('#cfg-host', 'COM4');
      await page.waitFor(
        () => {
          const portEl = document.getElementById('cfg-port');
          return portEl?.disabled || portEl?.classList.contains('hidden');
        },
        { message: 'COM port hides/disables TCP port field' },
      );
      await page.fill('#cfg-nickname', 'Alpha Bench');
      await page.click('#cfg-save-btn');
      await page.waitFor(
        () => document.querySelectorAll('#target-strip .target-chip').length === 2,
        { message: 'second saved target chip rendered' },
      );

      // 3. Target sort controls & persistence across reload
      // #sort-key-select is an opacity:0 native <select> overlay covering #sort-key-label.
      await page.waitForSelector('#target-sort', { visible: true });
      await page.evaluate(() => {
        const sel = document.getElementById('sort-key-select');
        sel.value = 'nickname';
        sel.dispatchEvent(new Event('input', { bubbles: true }));
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await page.waitFor(
        () => (document.querySelectorAll('#target-strip .target-chip')[0]?.textContent || '').includes('Alpha Bench'),
        { message: 'sorted by nickname asc' },
      );
      await page.click('#sort-dir-btn');
      await page.waitFor(
        () => (document.querySelectorAll('#target-strip .target-chip')[0]?.textContent || '').includes('Zeta Node'),
        { message: 'sorted by nickname desc' },
      );
      await page.reload();
      await page.waitFor(
        () => document.querySelectorAll('#target-strip .target-chip').length === 2,
        { message: 'chips restored after reload' },
      );
      assert.equal(await page.getValue('#sort-key-select'), 'nickname');
      assert.equal(await page.getText('#sort-dir-btn'), '↓');

      // Delete COM4 bookmark via Edit -> Delete
      await page.click('#target-strip .target-chip:nth-child(2)');
      await page.waitForSelector('#monitor-section', { visible: true });
      await page.click('#edit-target-btn');
      await page.waitForSelector('#target-drawer', { visible: true });
      await page.click('#cfg-delete-btn');
      await page.waitFor(
        () => document.querySelectorAll('#target-strip .target-chip').length === 1,
        { message: 'bookmark deleted' },
      );

      // 4. Connect remote target (auto-selected after deleting COM4), verify live toolbar, RAM telemetry, Reboot, Pause/Resume, Mark, Shift+Click Mark
      await page.waitFor(
        () => (document.getElementById('endpoint-summary')?.textContent || '').includes('Zeta Node'),
        { message: 'Zeta Node auto-selected after deleting COM4' },
      );
      await page.waitFor(
        () => (document.getElementById('status-text')?.textContent || '').trim() === 'Idle',
        { message: 'deleting selected target resets status cleanly to Idle' },
      );
      await page.click('#btn-attach');
      await page.waitFor(
        () => (document.getElementById('status-text')?.textContent || '').trim() === 'Streaming',
        { message: 'Streaming status pill' },
      );
      assert.match(await page.getText('#telemetry-label'), /· RAM/);
      await page.waitFor(
        () => (document.getElementById('log-viewport')?.textContent || '').includes('ESP8266 starting'),
        { message: 'initial boot log rendered' },
      );

      // Disk failover telemetry update
      streamManager.setBrokerState('streaming', 'disk');
      await page.waitFor(
        () => (document.getElementById('telemetry-label')?.textContent || '').includes('· Disk'),
        { message: 'Disk storage tier telemetry' },
      );

      // Reboot, Pause, Resume, Mark, Shift+Click Mark
      await page.click('#btn-reboot');
      await page.waitFor(
        () => (document.getElementById('log-viewport')?.textContent || '').includes('RTS reboot ready'),
        { message: 'reboot log line rendered' },
      );
      await page.click('#btn-pause');
      await page.waitFor(
        () => (document.getElementById('status-text')?.textContent || '').trim() === 'Paused',
        { message: 'Paused status pill' },
      );
      await page.click('#btn-pause'); // Resume
      await page.waitFor(
        () => (document.getElementById('status-text')?.textContent || '').trim() === 'Streaming',
        { message: 'resumed Streaming status pill' },
      );
      await page.click('#btn-mark');
      await page.waitFor(
        () => /MARK: mark-\d{6}/.test(document.getElementById('log-viewport')?.textContent || ''),
        { message: 'default timestamped mark inserted' },
      );
      await page.click('#btn-mark', { shift: true });
      await page.waitForSelector('#mark-form', { visible: true });
      await page.fill('#mark-input', 'before-ota');
      await page.click('#mark-form button[type="submit"]');
      await page.waitFor(
        () => (document.getElementById('log-viewport')?.textContent || '').includes('MARK: before-ota'),
        { message: 'custom Shift+Click mark inserted' },
      );

      // 5. Filter/Highlight regex, TS/Wrap toggles, scroll-up Follow pill, Clear, Unresponsive state
      for (let i = 0; i < 45; i += 1) {
        streamManager.pushLine(`I (${200 + i}) loop: heartbeat line ${i}`);
      }
      await page.waitFor(
        () => (document.getElementById('log-viewport')?.textContent || '').includes('heartbeat line 44'),
        { message: 'streamed bulk lines rendered' },
      );

      await page.fill('#filter-input', '/boot|ready/i');
      await page.waitForSelector('#filter-count', { visible: true });
      await page.waitForSelector('#filter-clear', { visible: true });
      await page.click('#toggle-filter');
      assert.equal(await page.hasClass('#toggle-filter', 'active'), true);
      await page.click('#toggle-filter');
      await page.click('#filter-clear');
      assert.equal(await page.getValue('#filter-input'), '');

      await page.click('#toggle-ts');
      assert.equal(await page.hasClass('#toggle-ts', 'active'), false);
      await page.click('#toggle-wrap');
      assert.equal(await page.hasClass('#toggle-wrap', 'active'), false);
      await page.click('#toggle-wrap');

      // Scroll viewport up -> Follow pill appears -> click snaps back to bottom
      await page.evaluate(() => {
        const vp = document.getElementById('log-viewport');
        vp.scrollTop = 0;
        vp.dispatchEvent(new Event('scroll'));
      });
      await page.waitForSelector('#follow-pill', { visible: true });
      if (await page.hasClass('#toast', 'visible')) {
        await page.click('#toast');
        await page.waitFor(
          () => !document.getElementById('toast')?.classList.contains('visible'),
          { message: 'toast dismissed on click' },
        );
      }
      await page.click('#follow-pill');
      await page.waitFor(
        () => document.getElementById('follow-pill')?.classList.contains('hidden'),
        { message: 'follow pill hides after snapping to bottom' },
      );

      // Unresponsive state pill
      streamManager.setBrokerState('unresponsive', 'disk');
      await page.waitFor(
        () => document.getElementById('status-pill')?.classList.contains('state-unresponsive'),
        { message: 'Unresponsive status pill rendered' },
      );
      assert.equal(await page.getText('#status-text'), 'Unresponsive');

      // Clear local viewport
      await page.click('#btn-clear');
      await page.waitFor(
        () =>
          document.querySelectorAll('#log-viewport .log-line').length === 0 &&
          Boolean(document.querySelector('#log-viewport .log-empty-hint')),
        { message: 'viewport cleared' },
      );

      // Two-Click Arm Stop
      await page.click('#btn-stop');
      await page.waitFor(
        () => document.getElementById('btn-stop')?.classList.contains('armed'),
        { message: 'stop button armed' },
      );
      assert.equal(await page.getText('#btn-stop-label'), 'Confirm');
      await sleep(300); // pass 250ms guardMs
      await page.click('#btn-stop');
      await page.waitFor(
        () => (document.getElementById('status-text')?.textContent || '').trim() === 'Idle',
        { message: 'broker stopped -> Idle status' },
      );
      assert.ok(streamManager.actions.some((a) => a.action === 'stop'));

      await page.assertNoHorizontalOverflow();
      await page.assertClean();
    });
  } finally {
    if (page) await page.close();
    if (browser) await browser.close();
    await sidecar.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
    if (savedAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = savedAppData;
    if (savedExecData === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = savedExecData;
  }
});
