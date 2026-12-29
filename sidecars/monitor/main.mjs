/**
 * Antigravity Sidecar Composition Root for Serial Monitor (`serial-monitor/monitor`).
 */

import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  constructSidecarApp,
  createSidecarApp as createBootstrapApp,
  isEntrypoint,
  loadSidecarSdk,
} from '../../shared/js/sidecarBootstrap.mjs';
import { createStateStore } from './stateStore.mjs';
import { BrokerStreamManager } from './streamManager.mjs';
import { registerUiApi } from './uiApi.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

export async function createSidecarApp(options = {}) {
  return constructSidecarApp({
    SidecarApp: options.SidecarApp || null,
    webPort: options.webPort,
    uiToken: options.uiToken,
  });
}

export async function startSidecar(options = {}) {
  const ResponseCtor = options.Response || (await loadSidecarSdk()).Response;
  const stateStore = options.stateStore || createStateStore(options.stateFile);
  const streamManager = options.streamManager || new BrokerStreamManager(options);

  let server = null;
  const lifecycle = createBootstrapApp({
    createApp: () => createSidecarApp(options),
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
    onServer: (srv) => {
      server = srv;
    },
    cleanup: () => {
      streamManager.closeAll();
      server?.close?.();
      server?.closeAllConnections?.();
    },
  });

  const { app, stop } = await lifecycle.start({
    autoRun: options.autoRun !== false,
    registerSignalHandlers: options.registerSignalHandlers,
  });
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
