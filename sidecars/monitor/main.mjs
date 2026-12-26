/**
 * Antigravity Sidecar Composition Root for Serial Monitor (`serial-monitor/monitor`).
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getAntigravityAppDataDir } from '../../shared/js/dataDir.mjs';
import { createSidecarApp as createBootstrapApp, isEntrypoint } from '../../shared/js/sidecarBootstrap.mjs';
import { createStateStore } from './stateStore.mjs';
import { BrokerStreamManager } from './streamManager.mjs';
import { registerUiApi } from './uiApi.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

let sdkPromise = null;

async function loadSidecarSdk() {
  if (!sdkPromise) {
    sdkPromise = (async () => {
      try {
        return await import('sidecar_sdk');
      } catch (err) {
        if (err?.code !== 'ERR_MODULE_NOT_FOUND') {
          sdkPromise = null;
          throw err;
        }
        const candidates = [
          join(getAntigravityAppDataDir(), 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs'),
          join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs'),
        ];
        for (const fallbackSdk of candidates) {
          if (existsSync(fallbackSdk)) {
            return await import(pathToFileURL(fallbackSdk).href);
          }
        }
        sdkPromise = null;
        throw err;
      }
    })();
  }
  return sdkPromise;
}

export async function createSidecarApp(options = {}) {
  const SidecarAppCtor = options.SidecarApp || (await loadSidecarSdk()).SidecarApp;
  const hasWebPort = options.webPort !== undefined && options.webPort !== null;
  const hasUiToken = options.uiToken !== undefined && options.uiToken !== null;
  if (!hasWebPort && !hasUiToken) return new SidecarAppCtor();

  const keys = [
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_SIDECAR_WEB_PORT',
    'ANTIGRAVITY_SIDECAR_UI_TOKEN',
  ];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    process.env.ANTIGRAVITY_LS_ADDRESS ||= '127.0.0.1:1';
    process.env.ANTIGRAVITY_CSRF_TOKEN ||= 'sidecar-local';
    if (hasWebPort) process.env.ANTIGRAVITY_SIDECAR_WEB_PORT = String(options.webPort);
    if (hasUiToken) process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = String(options.uiToken);
    return new SidecarAppCtor();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

export async function startSidecar(options = {}) {
  const ResponseCtor = options.Response || (await loadSidecarSdk()).Response;
  const stateStore = options.stateStore || createStateStore(options.stateFile);
  const streamManager = options.streamManager || new BrokerStreamManager(options);

  let server = null;
  const lifecycle = createBootstrapApp({
    createApp: async () => {
      const app = await createSidecarApp(options);
      if (typeof app?.run === 'function') {
        const origRun = app.run.bind(app);
        app.run = async (...args) => {
          server = await origRun(...args);
          return server;
        };
      }
      return app;
    },
    registerRoutes: (app) => {
      registerUiApi(app, {
        webRoot: __dirname,
        stateStore,
        streamManager,
        Response: ResponseCtor,
      });
    },
    onStart: () => {
      console.log(`[serial_monitor] state file: ${stateStore.stateFile}`);
    },
    cleanup: () => {
      streamManager.closeAll();
    },
  });

  const { app, stop } = await lifecycle.start({ autoRun: options.autoRun !== false });
  const webPort = server?.address?.()?.port ?? app?.port ?? null;

  return {
    app,
    server,
    webPort,
    streamManager,
    stateStore,
    close: () => stop('close'),
  };
}

if (isEntrypoint(import.meta.url)) {
  startSidecar().catch((err) => {
    console.error('[serial_monitor] Sidecar failed to start:', err);
    process.exit(1);
  });
}
