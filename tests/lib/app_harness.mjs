import {
  createDocumentWindowMock,
  makeClassList,
  makeElement,
} from '../../shared/test/domSandbox.mjs';
import { initMonitorApp } from '../../sidecars/monitor/app.js';

export { makeClassList, makeElement };

export const DEFAULT_APP_ELEMENT_IDS = [
  'header-badge',
  'target-row',
  'target-strip',
  'target-sort',
  'sort-key-label',
  'sort-key-select',
  'sort-dir-btn',
  'empty-state',
  'monitor-section',
  'status-pill',
  'status-text',
  'endpoint-summary',
  'telemetry-label',
  'btn-attach',
  'btn-reboot',
  'btn-pause',
  'btn-mark',
  'btn-stop',
  'btn-stop-label',
  'mark-form',
  'mark-input',
  'mark-cancel',
  'target-drawer',
  'toggle-drawer-btn',
  'edit-target-btn',
  'edit-prev-key',
  'cfg-host',
  'cfg-port',
  'cfg-port-sep',
  'cfg-baud-select',
  'cfg-baud-custom',
  'cfg-nickname',
  'cfg-delete-btn',
  'cfg-cancel-btn',
  'cfg-save-btn',
  'cfg-connect-btn',
  'filter-input',
  'filter-count',
  'filter-clear',
  'toggle-filter',
  'toggle-ts',
  'toggle-wrap',
  'btn-clear',
  'log-viewport',
  'follow-pill',
  'toast',
  'refresh-btn',
];

export function createAppSandbox(options = {}) {
  const {
    fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, targets: [] }) }),
    confirmDelayMs = null,
    autoHideDelayMs = null,
    initialLocalStorage = {},
    extraElementIds = [],
  } = options;

  const {
    document: doc,
    window: win,
    localStorage,
    docListeners,
    getEl,
    elements,
  } = createDocumentWindowMock({
    textContentClearMode: 'empty',
    defaultClientHeight: 600,
    initialLocalStorage,
  });

  for (const id of [...DEFAULT_APP_ELEMENT_IDS, ...extraElementIds]) {
    getEl(id);
  }
  getEl('btn-stop-label').textContent = 'Stop';

  win.sidecar = { fetch: fetchImpl };
  const timers = [];

  const sandbox = {
    document: doc,
    window: win,
    localStorage,
    getComputedStyle: () => ({ color: 'rgb(255, 255, 255)' }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: (fn) => {
      const t = setTimeout(fn, 0);
      timers.push(t);
      return t;
    },
    setTimeout: (fn, ms) => {
      let delay = ms;
      if (autoHideDelayMs !== null && ms === 3000) {
        delay = autoHideDelayMs;
      } else if (confirmDelayMs !== null && ms === 1500) {
        delay = confirmDelayMs;
      }
      const t = setTimeout(fn, delay);
      timers.push(t);
      return t;
    },
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    URLSearchParams,
    AbortController,
    Headers,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Math,
    Date,
    RegExp,
    JSON,
    Promise,
    Set,
    Map,
    Error,
    Intl,
    console,
  };

  let appHandle = null;

  function runApp() {
    appHandle = initMonitorApp(sandbox);
    return appHandle;
  }

  function cleanup() {
    if (appHandle?.cleanup) {
      appHandle.cleanup();
      appHandle = null;
    }
    for (const t of timers) {
      clearTimeout(t);
    }
    timers.length = 0;
  }

  return {
    sandbox,
    document: doc,
    getEl,
    elements,
    docListeners,
    timers,
    localStorage,
    runApp,
    cleanup,
  };
}
