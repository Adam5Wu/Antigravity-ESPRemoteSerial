import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readSidecarVersion } from '../../shared/js/sidecarBootstrap.mjs';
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
import {
  createFakeStreamManager,
  startMockBrokerServers,
} from '../../tests/lib/brokerFixture.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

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
  const expectedPanelVersion = readSidecarVersion(path.join(REPO_ROOT, 'sidecars', 'monitor'));
  assert.match(expectedPanelVersion, /^v\d+\.\d+\.\d+/);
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

  const streamManager = createFakeStreamManager({ mockData });
  const mockBrokers = await startMockBrokerServers({ runtimeDir, mockData });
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

        const expectedPinnedCount = (mockData.targets || []).filter((t) => t.pinned).length;
        if (expectedPinnedCount > 0) {
          const pinnedCount = await page.evaluate(() => document.querySelectorAll('#target-strip .target-chip.pinned').length);
          assert.equal(pinnedCount, expectedPinnedCount);
        }

        const expectedUnreadCount = (mockData.targets || []).filter((t) => t.active && Number(t.unreadCount) > 0).length;
        if (expectedUnreadCount > 0) {
          const unreadPillCount = await page.evaluate(() => document.querySelectorAll('#target-strip .chip-unread-pill').length);
          assert.equal(unreadPillCount, expectedUnreadCount);
        }

        if (mockData.unreadDivider && Number(mockData.unreadDivider.count) > 0) {
          const dividerVisible = await page.isVisible('#log-viewport .unread-divider');
          assert.equal(dividerVisible, true);
          const dividerLabel = await page.getText('#log-viewport .unread-divider-label');
          const expectedCount = Math.floor(Number(mockData.unreadDivider.count));
          assert.equal(dividerLabel, `${expectedCount} new message${expectedCount === 1 ? '' : 's'}`);
        }

        await page.assertNoHorizontalOverflow();
      },
    });
  } finally {
    if (browser) {
      await browser.close();
    }
    await sidecar.close();
    await mockBrokers.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
    envGuard.restore();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
