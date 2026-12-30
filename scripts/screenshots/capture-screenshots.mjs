import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createEnvGuard,
  launchBrowser,
  resolveChromiumExecutable,
  shouldFailOnMissingBrowser,
} from '../../shared/test/headlessBrowser.mjs';
import {
  capturePanelThemes,
  parseScreenshotArgs,
} from '../../shared/test/screenshotHarness.mjs';
import { startSidecar } from '../../sidecars/monitor/main.mjs';
import { createStateStore } from '../../sidecars/monitor/stateStore.mjs';
import { normalizeTargetInput } from '../../sidecars/monitor/targets.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function readPluginPanelVersion() {
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
  return `v${String(manifest.version).trim().replace(/^[vV]/, '')}`;
}

function createFakeStreamManager(mockData) {
  let stateSeq = 1;
  let attachedKey = null;
  const waiters = new Set();
  const brokerMap = new Map();
  const lines = Array.isArray(mockData.lines) ? mockData.lines.map((l) => ({ ...l })) : [];
  const seq = lines.length > 0 ? lines[lines.length - 1].seq : 0;

  for (const t of mockData.targets || []) {
    if (!t.active || !t.broker) continue;
    const norm = normalizeTargetInput(t);
    const b = t.broker;
    brokerMap.set(norm.targetKey, {
      pid: b.pid,
      state: b.state,
      unresponsive: b.state === 'unresponsive',
      baud: b.baud,
      watcherCount: b.watcherCount,
      watchers: Array.from({ length: b.watcherCount || 0 }, (_, idx) => ({
        pid: 20000 + idx,
        label: idx === 0 ? 'UI' : 'pio-agent',
      })),
      leaseHolder: null,
      linesLogged: lines.length,
      bytesRx: b.bytesRx,
      logFile: b.logFile,
      logStorage: b.logStorage,
    });
  }

  const notify = () => {
    stateSeq += 1;
    for (const wake of [...waiters]) {
      waiters.delete(wake);
      wake();
    }
  };

  const makeSnapshot = (targetKey, sinceSeq = 0) => ({
    targetKey,
    sessionId: `sess-screenshot-${targetKey}`,
    streamState: 'attached',
    seq,
    stateSeq,
    truncated: false,
    broker: brokerMap.get(targetKey) || null,
    lines: lines.filter((l) => l.seq > sinceSeq),
  });

  return {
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
      notify();
      return { ...makeSnapshot(targetKey, 0), unreadCount: 0 };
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
    markClientSeen() {},
    async snapshotActiveViewCursors() {},
    detachClientEverywhere() {
      attachedKey = null;
      notify();
    },
    async poll({ targetKey, sinceSeq = 0, sinceStateSeq = 0, waitMs = 1000 }) {
      if (sinceSeq >= seq && sinceStateSeq >= stateSeq && waitMs > 0) {
        await new Promise((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            waiters.delete(finish);
            resolve();
          }, Math.min(waitMs, 1500));
          waiters.add(finish);
        });
      }
      return makeSnapshot(targetKey, sinceSeq);
    },
    async executeAction(_targetKey, action) {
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

async function startMockBrokerServers(mockData, runtimeDir) {
  const servers = [];
  const sockets = new Set();
  const lineCount = Array.isArray(mockData.lines) ? mockData.lines.length : 0;
  let idx = 0;

  for (const t of mockData.targets || []) {
    if (!t.active || !t.broker) continue;
    const norm = normalizeTargetInput(t);
    const b = t.broker;
    const payload = JSON.stringify({
      ok: true,
      pid: b.pid,
      target_key: norm.targetKey,
      port_url: norm.portUrl,
      state: b.state,
      baud: b.baud,
      watcher_count: b.watcherCount,
      watchers: Array.from({ length: b.watcherCount || 0 }, (_, wi) => ({
        pid: 20000 + wi,
        label: wi === 0 ? 'UI' : 'pio-agent',
      })),
      lines_logged: lineCount,
      bytes_rx: b.bytesRx,
      log_file: b.logFile,
      log_storage: b.logStorage,
    });

    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('\n')) {
          socket.end(`${payload}\n`);
        }
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const ctrlPort = server.address().port;
    servers.push(server);

    const stateFile = path.join(runtimeDir, `mon_mock_${idx}.json`);
    idx += 1;
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        pid: b.pid,
        ctrl_host: '127.0.0.1',
        ctrl_port: ctrlPort,
        target_key: norm.targetKey,
        port_url: norm.portUrl,
      }),
      'utf8',
    );
  }

  return async () => {
    for (const sock of sockets) {
      sock.destroy();
    }
    await Promise.all(servers.map((srv) => new Promise((resolve) => srv.close(() => resolve()))));
  };
}

async function main() {
  const args = parseScreenshotArgs(process.argv.slice(2));
  const browserExe = resolveChromiumExecutable();
  if (!browserExe) {
    if (args.checkOnly && !shouldFailOnMissingBrowser()) {
      console.log('[SKIP] No Chromium/Chrome/Edge executable found');
      return;
    }
    throw new Error('No Chromium/Chrome/Edge executable found. Set ANTIGRAVITY_TEST_BROWSER to override.');
  }

  const mockData = JSON.parse(fs.readFileSync(path.join(__dirname, 'mock-data.json'), 'utf8'));
  const expectedPanelVersion = readPluginPanelVersion();
  const outDir = args.outDir ? path.resolve(args.outDir) : path.join(REPO_ROOT, 'assets');
  const themes = args.theme === 'both' ? ['dark', 'light'] : [args.theme];
  const outDark = themes.includes('dark') ? path.join(outDir, 'panel-dark.png') : null;
  const outLight = themes.includes('light') ? path.join(outDir, 'panel-light.png') : null;

  const envGuard = createEnvGuard(['ANTIGRAVITY_APP_DATA_DIR', 'ANTIGRAVITY_EXECUTABLE_DATA_DIR']);
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'esp-screenshots-'));
  const appDataDir = path.join(tempRoot, 'appData');
  const runtimeDir = path.join(appDataDir, 'sidecar_data', 'serial-monitor', 'monitor', 'data', 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

  const stateStore = createStateStore(path.join(tempRoot, 'state.json'));
  for (const t of mockData.targets || []) {
    stateStore.upsertSavedTarget(t, { updateLastUsed: true });
  }
  if (mockData.selectedTargetKey) {
    stateStore.setLastSelectedTargetKey(mockData.selectedTargetKey);
  }
  stateStore.save();

  const streamManager = createFakeStreamManager(mockData);
  const stopBrokers = await startMockBrokerServers(mockData, runtimeDir);
  const uiToken = 'esp-screenshot-token';
  const sidecar = await startSidecar({
    webPort: 0,
    uiToken,
    stateStore,
    streamManager,
    autoRun: true,
    registerSignalHandlers: false,
  });
  const baseUrl = `http://127.0.0.1:${sidecar.webPort}/`;

  let browser = null;
  try {
    browser = await launchBrowser({
      executablePath: browserExe,
      viewport: { width: 656, height: 567, deviceScaleFactor: args.scale },
    });

    await capturePanelThemes({
      browser,
      url: baseUrl,
      token: uiToken,
      outDark,
      outLight,
      width: 656,
      minHeight: 567,
      deviceScaleFactor: args.scale,
      fullPage: false,
      checkOnly: args.checkOnly,
      artifactName: 'esprs-panel',
      themes,
      setupPage: async (page) => {
        await page.waitForSelector('#target-strip .target-chip', { visible: true });
        await page.waitFor(
          () => document.querySelectorAll('#target-strip .target-chip').length === 4,
          { message: '4 target chips rendered' },
        );
        await page.click('#btn-attach');
        await page.waitForText('#status-text', 'Streaming');
        await page.waitForSelector('#log-viewport .log-line', { visible: true });
        await page.waitFor(
          (expectedCount) => document.querySelectorAll('#log-viewport .log-line').length === expectedCount,
          { args: [mockData.lines.length], message: 'all mock log lines rendered' },
        );
        await page.fill('#filter-input', mockData.filterQuery);
        await page.waitForSelector('#filter-count:not(.hidden)', { visible: true });
      },
      assertDom: async (page) => {
        const versionText = await page.getText('#panel-version');
        assert.equal(versionText, expectedPanelVersion);

        const chipCount = await page.evaluate(() => document.querySelectorAll('#target-strip .target-chip').length);
        assert.equal(chipCount, 4);

        const statusText = await page.getText('#status-text');
        assert.equal(statusText, 'Streaming');

        const telemetry = await page.getText('#telemetry-label');
        assert.match(telemetry, /· RAM$/);

        const filterCountVisible = await page.isVisible('#filter-count:not(.hidden)');
        assert.equal(filterCountVisible, true);
        const filterCount = await page.getText('#filter-count');
        assert.ok(filterCount && filterCount.length > 0);

        const lineCount = await page.evaluate(() => document.querySelectorAll('#log-viewport .log-line').length);
        assert.ok(lineCount > 10, `Expected > 10 log lines, got ${lineCount}`);

        await page.assertNoHorizontalOverflow();
      },
    });
  } finally {
    if (browser) {
      await browser.close();
    }
    await sidecar.close();
    await stopBrokers();
    fs.rmSync(tempRoot, { recursive: true, force: true });
    envGuard.restore();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
