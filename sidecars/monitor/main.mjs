/**
 * Antigravity Sidecar Composition Root for Serial Monitor (`serial-monitor/monitor`).
 */

import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createStateStore } from './stateStore.mjs';
import { BrokerStreamManager } from './streamManager.mjs';
import { registerUiApi } from './uiApi.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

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
        const fallbackSdk = join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs');
        if (existsSync(fallbackSdk)) {
          return await import(pathToFileURL(fallbackSdk).href);
        }
        sdkPromise = null;
        throw err;
      }
    })();
  }
  return sdkPromise;
}

export async function createSidecarApp(options = {}) {
  const { SidecarApp } = await loadSidecarSdk();
  const hasWebPort = options.webPort !== undefined && options.webPort !== null;
  const hasUiToken = options.uiToken !== undefined && options.uiToken !== null;
  if (!hasWebPort && !hasUiToken) return new SidecarApp();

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
    return new SidecarApp();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

export async function startSidecar(options = {}) {
  const { Response } = await loadSidecarSdk();
  const app = await createSidecarApp(options);
  const stateStore = options.stateStore || createStateStore(options.stateFile);
  const streamManager = options.streamManager || new BrokerStreamManager(options);

  registerUiApi(app, {
    webRoot: __dirname,
    stateStore,
    streamManager,
    Response,
  });

  console.log(`[serial_monitor] state file: ${stateStore.stateFile}`);
  const server = await app.run();
  return {
    app,
    server,
    webPort: server.address().port,
    streamManager,
    stateStore,
    close: async () => {
      streamManager.closeAll();
      await app.close();
    },
  };
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  let argPath;
  let selfPath;
  try {
    argPath = realpathSync(process.argv[1]);
    selfPath = realpathSync(__filename);
  } catch {
    argPath = resolve(process.argv[1]);
    selfPath = resolve(__filename);
  }
  return process.platform === 'win32'
    ? argPath.toLowerCase() === selfPath.toLowerCase()
    : argPath === selfPath;
}

if (isEntrypoint()) {
  startSidecar()
    .then((handle) => {
      let shuttingDown = false;
      const shutdown = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        handle.close().finally(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('[serial_monitor] Sidecar failed to start:', err);
      process.exit(1);
    });
}
