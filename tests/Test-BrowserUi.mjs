import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readSidecarVersion } from '../shared/js/sidecarBootstrap.mjs';
import {
  createEnvGuard,
  launchBrowser,
  resolveChromiumExecutable,
  shouldFailOnMissingBrowser,
} from '../shared/test/headlessBrowser.mjs';
import { runOrderedSubtests } from '../shared/test/orderGuard.mjs';
import { startSidecar } from '../sidecars/monitor/main.mjs';
import { createStateStore } from '../sidecars/monitor/stateStore.mjs';
import {
  REPO_ROOT,
  createFakeStreamManager,
  startMockBrokerServers,
} from './lib/brokerFixture.mjs';

const EXPECTED_PANEL_VERSION = readSidecarVersion(path.join(REPO_ROOT, 'sidecars', 'monitor'));
assert.match(EXPECTED_PANEL_VERSION, /^v\d+\.\d+\.\d+/);

const ZETA_KEY = 'rfc2217://192.168.1.50:3031';
const ZETA_PORT_URL = 'rfc2217://192.168.1.50:3031?ign_set_control';
const COM4_KEY = 'com4';
const ZETA_CHIP = `#target-strip .target-chip[data-target-key="${ZETA_KEY}"]`;
const COM4_CHIP = `#target-strip .target-chip[data-target-key="${COM4_KEY}"]`;
const ZETA_SEED = { host: '192.168.1.50', port: 3031, baud: 128000, nickname: 'Zeta Node' };
const COM4_SEED = { host: 'COM4', baud: 74880, nickname: 'Alpha Bench' };

async function withIsolatedEspSidecar({ seedTargets = [], seedLines = [], writeBroker = false } = {}, fn) {
  const envGuard = createEnvGuard(['ANTIGRAVITY_APP_DATA_DIR', 'ANTIGRAVITY_EXECUTABLE_DATA_DIR']);
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'esp-browser-ui-'));
  const appDataDir = path.join(tempRoot, 'appData');
  fs.mkdirSync(appDataDir, { recursive: true });
  const stateFile = path.join(tempRoot, 'state.json');
  const token = 'esp-browser-token';
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

  const streamManager = createFakeStreamManager();
  for (const line of seedLines) {
    if (typeof line === 'string') {
      streamManager.pushLine(line);
    } else if (line && typeof line === 'object') {
      streamManager.pushLine(line.text, line.kind || 'device');
    }
  }

  const stateStore = createStateStore(stateFile);
  if (seedTargets.length > 0) {
    for (const target of seedTargets) {
      stateStore.upsertSavedTarget(target, { updateLastUsed: true });
    }
    stateStore.save();
  }

  const runtimeDir = path.join(appDataDir, 'sidecar_data', 'serial-monitor', 'monitor', 'data', 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });

  const mockBrokers = await startMockBrokerServers({
    runtimeDir,
    writeOnStart: writeBroker,
    brokers: [
      {
        stateFileName: 'mon_zeta.json',
        pid: process.pid,
        targetKey: ZETA_KEY,
        portUrl: ZETA_PORT_URL,
        getPayload: () => ({
          ok: true,
          pid: process.pid,
          target_key: ZETA_KEY,
          port_url: ZETA_PORT_URL,
          ...streamManager.getBrokerSummary(),
        }),
      },
    ],
  });

  const sidecar = await startSidecar({ webPort: 0, uiToken: token, stateStore, streamManager });
  const baseUrl = `http://127.0.0.1:${sidecar.webPort}/?token=${encodeURIComponent(token)}`;

  try {
    return await fn({
      baseUrl,
      token,
      tempRoot,
      appDataDir,
      stateStore,
      streamManager,
      sidecar,
      mockBrokerStateFile: mockBrokers.stateFiles[0],
      writeMockBroker: mockBrokers.writeStateFiles,
    });
  } finally {
    await sidecar.close();
    await mockBrokers.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
    envGuard.restore();
  }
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

  const browser = await launchBrowser({ executablePath: browserExe, viewport: { width: 420, height: 800 } });

  try {
    await runOrderedSubtests(
      t,
      [
        {
          name: 'empty state, theme & POST auth, target drawer & sort persistence',
          fn: async () => {
            await withIsolatedEspSidecar({}, async ({ baseUrl, token }) => {
              await browser.withPage('esp-browser-ui-targets-sort', async (page) => {
                await page.goto(baseUrl);
                await page.waitForSelector('#empty-state', { visible: true });
                assert.equal(await page.getText('#header-badge'), 'Idle');
                assert.equal(await page.isVisible('#panel-version'), true);
                assert.equal(await page.getText('#panel-version'), EXPECTED_PANEL_VERSION);
                await page.assertNoHorizontalOverflow();
                await page.setViewport(280, 800);
                try {
                  assert.equal(await page.isVisible('#panel-version'), true);
                  const versionRect = await page.getRect('#panel-version');
                  assert.ok(versionRect && versionRect.right <= 280, 'expected #panel-version to fit within narrow 280px viewport');
                  await page.assertNoHorizontalOverflow();
                } finally {
                  await page.setViewport(420, 800);
                }
                await page.assertThemeAndApiContract({ token, darkBg: '#1d1d1d', darkFg: '#eeeeee', lightBg: '#fafafa', lightFg: '#222222' });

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
                await page.waitForSelector(ZETA_CHIP, { visible: true });

                if (!(await page.isVisible('#target-drawer'))) {
                  await page.click('#toggle-drawer-btn');
                }
                await page.waitForSelector('#target-drawer', { visible: true });
                await page.fill('#cfg-host', 'COM4');
                await page.waitFor(() => {
                  const portEl = document.getElementById('cfg-port');
                  return portEl?.disabled || portEl?.classList.contains('hidden');
                }, { message: 'COM port hides/disables TCP port field' });
                await page.fill('#cfg-nickname', 'Alpha Bench');
                await page.click('#cfg-save-btn');
                await page.waitForSelector(COM4_CHIP, { visible: true });

                // #sort-key-select is an opacity:0 native <select> overlay
                await page.waitForSelector('#target-sort', { visible: true });
                await page.setSelectValue('#sort-key-select', 'nickname');
                await page.waitFor(() => document.querySelector('#target-strip .target-chip')?.dataset.targetKey === 'com4', {
                  message: 'sorted by nickname asc',
                });
                await page.click('#sort-dir-btn');
                await page.waitFor(() => document.querySelector('#target-strip .target-chip')?.dataset.targetKey === 'rfc2217://192.168.1.50:3031', {
                  message: 'sorted by nickname desc',
                });
                await page.reload();
                await page.waitForSelector(ZETA_CHIP, { visible: true });
                await page.waitForSelector(COM4_CHIP, { visible: true });
                assert.equal(await page.getValue('#sort-key-select'), 'nickname');
                assert.equal(await page.getText('#sort-dir-btn'), '↓');
                await page.assertClean();
              });
            });
          },
        },
        {
          name: 'active broker discovery, pin/unpin, unread pills, Enter nav & unread divider',
          fn: async () => {
            await withIsolatedEspSidecar(
              { seedTargets: [ZETA_SEED, COM4_SEED], writeBroker: true },
              async ({ baseUrl, streamManager, mockBrokerStateFile }) => {
                await browser.withPage('esp-browser-ui-pin-unread', async (page) => {
                  await page.goto(baseUrl);
                  await page.waitForSelector(ZETA_CHIP, { visible: true });
                  await page.click(ZETA_CHIP);
                  await page.waitForText('#status-text', 'Streaming');

                  await page.click(`${ZETA_CHIP} .chip-status`);
                  await page.waitForSelector(`${ZETA_CHIP}.pinned`, { visible: true });
                  await page.click(COM4_CHIP);
                  await page.waitForText('#endpoint-summary', /Alpha Bench/);

                  streamManager.setUnreadCount(ZETA_KEY, 5);
                  await page.click('#refresh-btn');
                  await page.waitForText(`${ZETA_CHIP} .chip-unread-pill`, '5');

                  streamManager.setUnreadCount(ZETA_KEY, 120);
                  await page.click('#refresh-btn');
                  await page.waitForText(`${ZETA_CHIP} .chip-unread-pill`, '99+');

                  streamManager.setUnreadCount(ZETA_KEY, 4);
                  for (let u = 0; u < 6; u += 1) {
                    streamManager.pushLine(`I (${90 + u}) bg: unread line ${u}`);
                  }
                  await page.waitForText(`${ZETA_CHIP} .chip-unread-pill`, '4');
                  await page.waitForText('#log-viewport', /unread line 5/);
                  await page.evaluate((sel) => document.querySelector(sel)?.focus(), ZETA_CHIP);
                  await page.press('Enter');
                  await page.waitForText('#endpoint-summary', /Zeta Node/);
                  await page.waitForSelector('.unread-divider', { visible: true });
                  assert.match(await page.getText('.unread-divider'), /4 new messages/i);

                  await page.click(`${ZETA_CHIP} .chip-status`);
                  await page.waitFor((sel) => !document.querySelector(sel)?.classList.contains('pinned'), {
                    args: [ZETA_CHIP],
                    message: 'Zeta Node chip unpinned',
                  });
                  await page.assertClean();
                });
                fs.rmSync(mockBrokerStateFile, { force: true });
              },
            );
          },
        },
        {
          name: 'delete resets to Idle, RAM/Disk telemetry, Reboot, Pause/Resume, Detach & Leased guards',
          fn: async () => {
            await withIsolatedEspSidecar(
              { seedTargets: [ZETA_SEED, COM4_SEED], writeBroker: false },
              async ({ baseUrl, streamManager, writeMockBroker }) => {
                await browser.withPage('esp-browser-ui-stream-lifecycle', async (page) => {
                  await page.goto(baseUrl);
                  await page.waitForSelector(COM4_CHIP, { visible: true });
                  await page.click(COM4_CHIP);
                  await page.waitForSelector('#monitor-section', { visible: true });
                  await page.click('#edit-target-btn');
                  await page.waitForSelector('#target-drawer', { visible: true });
                  await page.click('#cfg-delete-btn');
                  await page.waitFor(() => !document.querySelector('#target-strip .target-chip[data-target-key="com4"]'), {
                    message: 'COM4 bookmark deleted',
                  });

                  await page.waitForText('#endpoint-summary', /Zeta Node/);
                  await page.waitForText('#status-text', 'Idle');
                  await page.click('#btn-attach');
                  await page.waitForText('#status-text', 'Streaming');
                  assert.match(await page.getText('#telemetry-label'), /· RAM/);
                  await page.waitForText('#log-viewport', /ESP8266 starting/);

                  streamManager.setBrokerState('streaming', 'disk');
                  await page.waitForText('#telemetry-label', /· Disk/);

                  await page.click('#btn-reboot');
                  await page.waitForText('#log-viewport', /RTS reboot ready/);
                  await page.click('#btn-pause');
                  await page.waitForText('#status-text', 'Paused');
                  await page.click('#btn-pause');
                  await page.waitForText('#status-text', 'Streaming');
                  await page.click('#btn-mark');
                  await page.waitForText('#log-viewport', /MARK: mark-\d{6}/);

                  writeMockBroker();
                  await page.click('#btn-attach');
                  await page.waitForText('#status-text', 'Running (Detached)');
                  assert.equal(await page.getText('#btn-attach'), 'Attach');
                  await page.click('#btn-attach');
                  await page.waitForText('#status-text', 'Streaming');

                  streamManager.setBrokerState('leased', 'disk', { reason: 'esptool' });
                  await page.waitFor(() => document.getElementById('status-pill')?.classList.contains('state-leased'), {
                    message: 'Leased status pill rendered',
                  });
                  assert.equal(await page.getText('#status-text'), 'Flashing (esptool)');
                  assert.equal(await page.isDisabled('#btn-reboot'), true);
                  assert.equal(await page.isDisabled('#btn-pause'), true);
                  assert.equal(await page.isDisabled('#btn-mark'), false);
                  assert.equal(await page.isDisabled('#btn-stop'), false);
                  streamManager.setBrokerState('streaming', 'disk', null);
                  await page.waitForText('#status-text', 'Streaming');
                  await page.assertClean();
                });
              },
            );
          },
        },
        {
          name: 'edit target via Connect, Mark bar, Filter/Regex, Follow pill, Unresponsive, Clear & Stop',
          fn: async () => {
            await withIsolatedEspSidecar(
              { seedTargets: [ZETA_SEED], writeBroker: true },
              async ({ baseUrl, streamManager, mockBrokerStateFile }) => {
                await browser.withPage('esp-browser-ui-controls-stop', async (page) => {
                  await page.goto(baseUrl);
                  await page.waitForSelector(ZETA_CHIP, { visible: true });
                  await page.click(ZETA_CHIP);
                  await page.waitForText('#status-text', 'Streaming');

                  await page.click('#edit-target-btn');
                  await page.waitForSelector('#target-drawer', { visible: true });
                  await page.fill('#cfg-nickname', 'Zeta Renamed');
                  await page.selectOption('#cfg-baud-select', '115200');
                  await page.click('#cfg-connect-btn');
                  await page.waitForText('#endpoint-summary', /Zeta Renamed.*115200/);
                  await page.waitForText('#status-text', 'Streaming');

                  await page.click('#btn-mark', { shift: true });
                  await page.waitForSelector('#mark-form', { visible: true });
                  await page.click('#mark-cancel');
                  await page.waitForHidden('#mark-form');

                  await page.fill('#filter-input', '/[unclosed/i');
                  await page.waitForSelector('#filter-clear', { visible: true });
                  await page.click('#filter-clear');
                  assert.equal(await page.getValue('#filter-input'), '');

                  await page.click('#btn-mark', { shift: true });
                  await page.waitForSelector('#mark-form', { visible: true });
                  await page.fill('#mark-input', 'before-ota');
                  await page.click('#mark-form button[type="submit"]');
                  await page.waitForText('#log-viewport', /MARK: before-ota/);

                  for (let i = 0; i < 45; i += 1) {
                    streamManager.pushLine(`I (${200 + i}) loop: heartbeat line ${i}`);
                  }
                  await page.waitForText('#log-viewport', /heartbeat line 44/);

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

                  await page.evaluate(() => {
                    const vp = document.getElementById('log-viewport');
                    vp.scrollTop = 0;
                    vp.dispatchEvent(new Event('scroll'));
                  });
                  await page.waitForSelector('#follow-pill', { visible: true });
                  if (await page.hasClass('#toast', 'visible')) {
                    await page.click('#toast');
                    await page.waitFor(() => !document.getElementById('toast')?.classList.contains('visible'), {
                      message: 'toast dismissed on click',
                    });
                  }
                  await page.click('#follow-pill');
                  await page.waitForHidden('#follow-pill');

                  streamManager.setBrokerState('unresponsive', 'disk');
                  await page.waitFor(() => document.getElementById('status-pill')?.classList.contains('state-unresponsive'), {
                    message: 'Unresponsive status pill rendered',
                  });
                  assert.equal(await page.getText('#status-text'), 'Unresponsive');

                  await page.click('#btn-clear');
                  await page.waitFor(
                    () => document.querySelectorAll('#log-viewport .log-line').length === 0 && Boolean(document.querySelector('#log-viewport .log-empty-hint')),
                    { message: 'viewport cleared' },
                  );

                  // Two-Click Arm Stop: verify 1500ms TTL auto-disarm, then arm + confirm stop
                  await page.click('#btn-stop');
                  await page.waitFor(() => document.getElementById('btn-stop')?.classList.contains('armed'), {
                    message: 'stop button armed (pre-TTL expiry)',
                  });
                  await page.waitFor(() => !document.getElementById('btn-stop')?.classList.contains('armed'), {
                    message: 'stop button auto-disarmed after TTL',
                    timeoutMs: 3000,
                  });
                  assert.equal(await page.getText('#btn-stop-label'), 'Stop');

                  fs.rmSync(mockBrokerStateFile, { force: true });
                  await page.clickTwoClickArm('#btn-stop');
                  await page.waitForText('#status-text', 'Idle');
                  assert.ok(streamManager.actions.some((a) => a.action === 'stop'));

                  await page.assertNoHorizontalOverflow();
                  await page.assertClean();
                });
              },
            );
          },
        },
      ],
      { salt: 'esp-browser-ui' },
    );
  } finally {
    await browser.close();
  }
});
