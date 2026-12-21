/**
 * Antigravity Sidecar Backend for Serial Monitor (`serial-monitor/monitor`).
 *
 * Serves the Auxiliary Side Pane Web UI and exposes local loopback endpoints for:
 *   - GET  /api/targets         (Merged list of active brokers + persisted target bookmarks)
 *   - POST /api/targets/sort    (Update persisted target sort order { sortBy, sortDir })
 *   - POST /api/targets/save    (Create or update a saved target bookmark / nickname)
 *   - POST /api/targets/delete  (Remove a saved target bookmark)
 *   - POST /api/connect         (Ensure broker if needed and attach UI client stream)
 *   - POST /api/pin             (Pin or unpin a board session so it stays connected across tab switches)
 *   - POST /api/detach          (Release UI client stream lease so idle brokers can auto-exit)
 *   - GET  /api/stream          (Cursor long-poll for live log lines + broker state transitions)
 *   - POST /api/action          (Execute one-click `reboot`, `mark`, `pause`, `resume`, or `stop`)
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  BrokerStreamManager,
  DEFAULT_BAUD,
  canonicalTargetKey,
  describeEndpoint,
  listActiveBrokers,
  normalizeTargetInput,
  resolveDataDir,
} from './broker_client.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

const STATIC_ASSETS = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

const BOOT_ASSET_VERSION = Date.now().toString(36);

export const DEFAULT_SORT_BY = 'endpoint';
export const DEFAULT_SORT_DIR = 'asc';
const VALID_SORT_BY = new Set(['endpoint', 'nickname']);
const VALID_SORT_DIR = new Set(['asc', 'desc']);
const NATURAL_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function normalizeSortConfig(input = {}) {
  const rawBy = typeof input?.sortBy === 'string' ? input.sortBy.trim().toLowerCase() : '';
  const rawDir = typeof input?.sortDir === 'string' ? input.sortDir.trim().toLowerCase() : '';
  return {
    sortBy: VALID_SORT_BY.has(rawBy) ? rawBy : DEFAULT_SORT_BY,
    sortDir: VALID_SORT_DIR.has(rawDir) ? rawDir : DEFAULT_SORT_DIR,
  };
}

export function parseIpv4SortableInt(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(host || '').trim());
  if (!m) return null;
  const o1 = Number(m[1]);
  const o2 = Number(m[2]);
  const o3 = Number(m[3]);
  const o4 = Number(m[4]);
  if (o1 > 255 || o2 > 255 || o3 > 255 || o4 > 255) return null;
  return (((o1 << 24) >>> 0) + (o2 << 16) + (o3 << 8) + o4) >>> 0;
}

function getEndpointSortParts(item) {
  const host = String(item?.host || item?.displayEndpoint || '').trim();
  const ip = parseIpv4SortableInt(host);
  let group = 1; // hostname / non-IPv4 remote
  if (ip !== null) {
    group = 0; // IPv4
  } else if (item?.isRemote === false) {
    group = 2; // local serial port (e.g. COM4)
  }
  const port = typeof item?.port === 'number' && Number.isFinite(item.port) ? item.port : -1;
  return { host, ip, group, port, targetKey: String(item?.targetKey || '') };
}

export function compareEndpoints(a, b) {
  const pa = getEndpointSortParts(a);
  const pb = getEndpointSortParts(b);
  if (pa.group !== pb.group) return pa.group - pb.group;
  if (pa.group === 0) {
    if (pa.ip !== pb.ip) return pa.ip - pb.ip;
  } else {
    const hostCmp = NATURAL_COLLATOR.compare(pa.host, pb.host);
    if (hostCmp !== 0) return hostCmp;
  }
  if (pa.port !== pb.port) return pa.port - pb.port;
  return NATURAL_COLLATOR.compare(pa.targetKey, pb.targetKey);
}

export function sortTargets(items, sortConfig = {}) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const { sortBy, sortDir } = normalizeSortConfig(sortConfig);
  const sign = sortDir === 'desc' ? -1 : 1;
  return [...items].sort((a, b) => {
    if (sortBy === 'nickname') {
      const nickA = String(a?.nickname || '').trim();
      const nickB = String(b?.nickname || '').trim();
      if (nickA && nickB) {
        const nickCmp = NATURAL_COLLATOR.compare(nickA, nickB) * sign;
        if (nickCmp !== 0) return nickCmp;
      } else if (nickA !== nickB) {
        return nickA ? -1 : 1;
      }
      return compareEndpoints(a, b);
    }
    const epCmp = compareEndpoints(a, b) * sign;
    if (epCmp !== 0) return epCmp;
    return NATURAL_COLLATOR.compare(String(a?.targetKey || ''), String(b?.targetKey || ''));
  });
}

function getAssetVersion(filename) {
  try {
    return Math.trunc(statSync(join(__dirname, filename)).mtimeMs).toString(36);
  } catch {
    return BOOT_ASSET_VERSION;
  }
}

export function renderIndexHtml() {
  const html = readFileSync(join(__dirname, 'index.html'), 'utf-8');
  return html
    .replace('href="/styles.css"', `href="/styles.css?v=${getAssetVersion('styles.css')}"`)
    .replace('src="/app.js"', `src="/app.js?v=${getAssetVersion('app.js')}"`);
}

function getStateFilePath() {
  return join(resolveDataDir(), 'state.json');
}

function loadPersistedStateFrom(stateFile) {
  const fallback = {
    version: 1,
    targets: {},
    lastSelectedTargetKey: null,
    sortBy: DEFAULT_SORT_BY,
    sortDir: DEFAULT_SORT_DIR,
  };
  try {
    if (!existsSync(stateFile)) return fallback;
    const raw = JSON.parse(readFileSync(stateFile, 'utf-8'));
    const targets = {};
    if (raw?.targets && typeof raw.targets === 'object') {
      for (const [, entry] of Object.entries(raw.targets)) {
        try {
          const norm = normalizeTargetInput({
            portUrl: entry?.portUrl,
            host: entry?.host,
            port: entry?.port,
            baud: entry?.baud ?? DEFAULT_BAUD,
            nickname: entry?.nickname ?? '',
          });
          targets[norm.targetKey] = {
            targetKey: norm.targetKey,
            portUrl: norm.portUrl,
            baud: norm.baud,
            nickname: norm.nickname,
            createdAt: typeof entry?.createdAt === 'string' ? entry.createdAt : new Date().toISOString(),
            lastUsedAt: typeof entry?.lastUsedAt === 'string' ? entry.lastUsedAt : null,
          };
        } catch {
          // Skip malformed saved entries
        }
      }
    }
    const sortCfg = normalizeSortConfig({ sortBy: raw?.sortBy, sortDir: raw?.sortDir });
    return {
      version: 1,
      targets,
      lastSelectedTargetKey:
        typeof raw?.lastSelectedTargetKey === 'string' ? canonicalTargetKey(raw.lastSelectedTargetKey) : null,
      sortBy: sortCfg.sortBy,
      sortDir: sortCfg.sortDir,
    };
  } catch (err) {
    console.error('[serial_monitor] Failed to load state.json, starting fresh:', err.message);
    return fallback;
  }
}

let cachedStateFile = null;
let cachedPersisted = null;

function getPersistedState() {
  const stateFile = getStateFilePath();
  if (!cachedPersisted || cachedStateFile !== stateFile) {
    cachedStateFile = stateFile;
    cachedPersisted = loadPersistedStateFrom(stateFile);
  }
  return cachedPersisted;
}

function savePersistedState() {
  const stateFile = getStateFilePath();
  const data = getPersistedState();
  try {
    mkdirSync(dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
    renameSync(tmp, stateFile);
  } catch (err) {
    console.error('[serial_monitor] Failed to persist state.json:', err.message);
  }
}

export const streamManager = new BrokerStreamManager();

export async function buildMergedTargets(sortOverride = null, clientId = null) {
  const persisted = getPersistedState();
  if (clientId) {
    streamManager.touchClientPresence(clientId);
  }
  const activeBrokers = await listActiveBrokers();
  streamManager.syncActiveBrokers(activeBrokers);
  if (clientId) {
    streamManager.syncClientReadBaselines(clientId, activeBrokers);
  }
  const brokerMap = new Map();
  for (const b of activeBrokers) {
    if (b?.target_key) {
      brokerMap.set(b.target_key, b);
    }
  }

  const attachedKeys = streamManager.getAttachedTargetKeys();
  const allKeys = new Set([...Object.keys(persisted.targets), ...brokerMap.keys()]);

  const items = [];
  for (const key of allKeys) {
    const saved = persisted.targets[key] || null;
    const broker = brokerMap.get(key) || null;
    const portUrl = broker?.port_url || saved?.portUrl || key;
    const endpoint = describeEndpoint(portUrl);
    const clientStatus = streamManager.getClientTargetStatus(key, clientId, broker);

    items.push({
      targetKey: key,
      saved: Boolean(saved),
      nickname: saved?.nickname || '',
      portUrl,
      configuredBaud: saved?.baud || broker?.baud || DEFAULT_BAUD,
      activeBaud: broker?.baud || null,
      isRemote: endpoint.isRemote,
      host: endpoint.host,
      port: endpoint.port,
      displayEndpoint: endpoint.displayEndpoint,
      active: Boolean(broker),
      uiAttached: clientId ? clientStatus.attached : attachedKeys.has(key),
      pinned: clientStatus.pinned,
      unreadCount: clientStatus.unreadCount,
      lastUsedAt: saved?.lastUsedAt || null,
      broker: broker
        ? {
            pid: broker.pid,
            state: broker.state || 'unknown',
            unresponsive: Boolean(broker.unresponsive || broker.state === 'unresponsive'),
            baud: broker.baud,
            watcherCount: Number(broker.watcher_count ?? 0),
            watchers: Array.isArray(broker.watchers) ? broker.watchers : [],
            leaseHolder: broker.lease_holder || null,
            linesLogged: Number(broker.lines_logged ?? 0),
            bytesRx: Number(broker.bytes_rx ?? 0),
            idleSecondsRemaining:
              typeof broker.idle_seconds_remaining === 'number' ? broker.idle_seconds_remaining : null,
            startedAt: broker.started_at || null,
            logFile: broker.log_file || null,
            logStorage: broker.log_storage || null,
          }
        : null,
    });
  }

  return sortTargets(items, sortOverride || { sortBy: persisted.sortBy, sortDir: persisted.sortDir });
}

function jsonError(ResponseCtor, message, status = 400) {
  return new ResponseCtor(JSON.stringify({ ok: false, error: message }), {
    status,
    contentType: 'application/json',
  });
}

// ---------------------------------------------------------------------------
// Sidecar HTTP Server Registration
// ---------------------------------------------------------------------------

async function loadSidecarSdk() {
  try {
    return await import('sidecar_sdk');
  } catch (err) {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND') throw err;
    const fallbackSdk = join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs');
    if (existsSync(fallbackSdk)) {
      return await import(pathToFileURL(fallbackSdk).href);
    }
    throw err;
  }
}

export async function startSidecar(options = {}) {
  const { Response, SidecarApp } = await loadSidecarSdk();
  const hasCustomWebPort = options.webPort !== undefined && options.webPort !== null;
  const hasCustomUiToken = options.uiToken !== undefined && options.uiToken !== null;
  const savedSidecarEnv = {
    ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
    ANTIGRAVITY_CSRF_TOKEN: process.env.ANTIGRAVITY_CSRF_TOKEN,
    ANTIGRAVITY_SIDECAR_WEB_PORT: process.env.ANTIGRAVITY_SIDECAR_WEB_PORT,
    ANTIGRAVITY_SIDECAR_UI_TOKEN: process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN,
  };
  let app;
  try {
    if (hasCustomWebPort || hasCustomUiToken) {
      if (!process.env.ANTIGRAVITY_LS_ADDRESS) process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:1';
      if (!process.env.ANTIGRAVITY_CSRF_TOKEN) process.env.ANTIGRAVITY_CSRF_TOKEN = 'sidecar-local';
    }
    if (hasCustomWebPort) {
      process.env.ANTIGRAVITY_SIDECAR_WEB_PORT = String(options.webPort);
    }
    if (hasCustomUiToken) {
      process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = String(options.uiToken);
    }
    app = new SidecarApp();
  } finally {
    if (hasCustomWebPort || hasCustomUiToken) {
      for (const [k, v] of Object.entries(savedSidecarEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  app.page('/', () =>
    new Response(renderIndexHtml(), {
      contentType: 'text/html; charset=utf-8',
      headers: { 'Cache-Control': 'no-store' },
    })
  );

  for (const [route, [filename, contentType]] of Object.entries(STATIC_ASSETS)) {
    app.api(
      route,
      () =>
        new Response(readFileSync(join(__dirname, filename), 'utf-8'), {
          contentType,
          headers: { 'Cache-Control': 'no-store' },
        }),
      'GET'
    );
  }

  app.api(
    '/api/targets',
    async (data) => {
      const persisted = getPersistedState();
      const clientId = String(data?.clientId || '').trim() || null;
      const targets = await buildMergedTargets(null, clientId);
      return {
        ok: true,
        targets,
        lastSelectedTargetKey: persisted.lastSelectedTargetKey,
        sortBy: persisted.sortBy,
        sortDir: persisted.sortDir,
      };
    },
    'GET'
  );

  app.api(
    '/api/targets/sort',
    async (data) => {
      const persisted = getPersistedState();
      if (data?.sortBy !== undefined) {
        const rawBy = typeof data.sortBy === 'string' ? data.sortBy.trim().toLowerCase() : '';
        if (!VALID_SORT_BY.has(rawBy)) {
          return jsonError(Response, "Invalid sortBy; expected 'endpoint' or 'nickname'", 400);
        }
        persisted.sortBy = rawBy;
      }
      if (data?.sortDir !== undefined) {
        const rawDir = typeof data.sortDir === 'string' ? data.sortDir.trim().toLowerCase() : '';
        if (!VALID_SORT_DIR.has(rawDir)) {
          return jsonError(Response, "Invalid sortDir; expected 'asc' or 'desc'", 400);
        }
        persisted.sortDir = rawDir;
      }
      savePersistedState();
      return {
        ok: true,
        sortBy: persisted.sortBy,
        sortDir: persisted.sortDir,
        targets: await buildMergedTargets(),
      };
    },
    'POST'
  );

  app.api(
    '/api/targets/save',
    async (data) => {
      try {
        const persisted = getPersistedState();
        const spec = normalizeTargetInput(data || {});
        const prevKey = data?.prevTargetKey ? canonicalTargetKey(data.prevTargetKey) : null;
        const existing = persisted.targets[spec.targetKey] || (prevKey ? persisted.targets[prevKey] : null);

        if (prevKey && prevKey !== spec.targetKey) {
          delete persisted.targets[prevKey];
        }

        persisted.targets[spec.targetKey] = {
          targetKey: spec.targetKey,
          portUrl: spec.portUrl,
          baud: spec.baud,
          nickname: spec.nickname,
          createdAt: existing?.createdAt || new Date().toISOString(),
          lastUsedAt: existing?.lastUsedAt || new Date().toISOString(),
        };
        persisted.lastSelectedTargetKey = spec.targetKey;
        savePersistedState();

        return {
          ok: true,
          targetKey: spec.targetKey,
          targets: await buildMergedTargets(),
        };
      } catch (err) {
        return jsonError(Response, err.message || 'Invalid target configuration', 400);
      }
    },
    'POST'
  );

  app.api(
    '/api/targets/delete',
    async (data) => {
      const key = canonicalTargetKey(data?.targetKey || '');
      if (!key) return jsonError(Response, 'Missing targetKey', 400);

      const persisted = getPersistedState();
      delete persisted.targets[key];
      if (persisted.lastSelectedTargetKey === key) {
        persisted.lastSelectedTargetKey = null;
      }
      savePersistedState();

      return {
        ok: true,
        targets: await buildMergedTargets(),
      };
    },
    'POST'
  );

  app.api(
    '/api/connect',
    async (data) => {
      try {
        const persisted = getPersistedState();
        const clientId = String(data?.clientId || 'default').trim() || 'default';
        let portUrl = '';
        let baud = DEFAULT_BAUD;
        let targetKey = data?.targetKey ? canonicalTargetKey(data.targetKey) : '';

        if (data?.host || data?.portUrl) {
          const spec = normalizeTargetInput(data);
          targetKey = spec.targetKey;
          portUrl = spec.portUrl;
          baud = spec.baud;

          if (data?.save) {
            const prevKey = data?.prevTargetKey ? canonicalTargetKey(data.prevTargetKey) : null;
            if (prevKey && prevKey !== spec.targetKey) {
              delete persisted.targets[prevKey];
            }
            const existing = persisted.targets[spec.targetKey];
            persisted.targets[spec.targetKey] = {
              targetKey: spec.targetKey,
              portUrl: spec.portUrl,
              baud: spec.baud,
              nickname: spec.nickname || existing?.nickname || '',
              createdAt: existing?.createdAt || new Date().toISOString(),
              lastUsedAt: new Date().toISOString(),
            };
          }
        } else if (targetKey) {
          const saved = persisted.targets[targetKey];
          if (saved) {
            portUrl = saved.portUrl;
            baud = data?.baud ? Number(data.baud) : saved.baud;
            saved.lastUsedAt = new Date().toISOString();
          } else {
            portUrl = targetKey;
            if (/^rfc2217:\/\//i.test(portUrl) && !portUrl.includes('?')) {
              portUrl = `${portUrl}?ign_set_control`;
            }
            if (data?.baud) baud = Number(data.baud);
          }
        } else {
          return jsonError(Response, 'Specify a targetKey or host/port configuration', 400);
        }

        persisted.lastSelectedTargetKey = targetKey;
        savePersistedState();

        const snapshot = await streamManager.connect({
          targetKey,
          portUrl,
          baud,
          clientId,
          spawnIfMissing: data?.spawnIfMissing !== false,
        });

        return {
          ok: true,
          snapshot,
          targets: await buildMergedTargets(null, clientId),
        };
      } catch (err) {
        return jsonError(Response, err.message || 'Failed to connect to serial broker', 502);
      }
    },
    'POST'
  );

  app.api(
    '/api/pin',
    async (data) => {
      try {
        const persisted = getPersistedState();
        const clientId = String(data?.clientId || 'default').trim() || 'default';
        const targetKey = data?.targetKey ? canonicalTargetKey(data.targetKey) : '';
        if (!targetKey) {
          return jsonError(Response, 'Missing targetKey', 400);
        }
        const pinned = Boolean(data?.pinned);
        const activeView = Boolean(data?.activeView);
        const saved = persisted.targets[targetKey];
        let portUrl = saved?.portUrl || targetKey;
        if (/^rfc2217:\/\//i.test(portUrl) && !portUrl.includes('?')) {
          portUrl = `${portUrl}?ign_set_control`;
        }
        const baud = data?.baud ? Number(data.baud) : saved?.baud || DEFAULT_BAUD;

        const res = await streamManager.setPin({
          targetKey,
          portUrl,
          baud,
          clientId,
          pinned,
          activeView,
          spawnIfMissing: data?.spawnIfMissing !== false,
        });

        return {
          ok: true,
          pinned: res.pinned,
          attached: res.attached,
          snapshot: res.snapshot,
          targets: await buildMergedTargets(null, clientId),
        };
      } catch (err) {
        return jsonError(Response, err.message || 'Failed to update pin state', 502);
      }
    },
    'POST'
  );

  app.api(
    '/api/detach',
    async (data) => {
      const clientId = String(data?.clientId || '').trim();
      const targetKey = data?.targetKey ? canonicalTargetKey(data.targetKey) : '';

      if (targetKey) {
        await streamManager.detachClient(targetKey, clientId || null);
      } else if (clientId) {
        streamManager.detachClientEverywhere(clientId, null, { keepPinned: false });
      }

      return {
        ok: true,
        targets: await buildMergedTargets(null, clientId || null),
      };
    },
    'POST'
  );

  app.api(
    '/api/stream',
    async (data) => {
      const targetKey = canonicalTargetKey(data?.targetKey || '');
      if (!targetKey) return jsonError(Response, 'Missing targetKey', 400);

      const snapshot = await streamManager.poll({
        targetKey,
        clientId: String(data?.clientId || 'default'),
        sinceSeq: Number(data?.sinceSeq || 0),
        sinceStateSeq: Number(data?.sinceStateSeq || 0),
        waitMs: Number(data?.waitMs ?? 10_000),
      });

      return {
        ok: true,
        ...snapshot,
      };
    },
    'GET'
  );

  app.api(
    '/api/action',
    async (data) => {
      const targetKey = canonicalTargetKey(data?.targetKey || '');
      const action = String(data?.action || '').trim();
      if (!targetKey || !action) {
        return jsonError(Response, 'Missing targetKey or action', 400);
      }

      try {
        const clientId = String(data?.clientId || '').trim() || null;
        const result = await streamManager.executeAction(targetKey, action, data || {});
        return {
          ok: true,
          result,
          targets: await buildMergedTargets(null, clientId),
        };
      } catch (err) {
        return jsonError(Response, err.message || `Action '${action}' failed`, 502);
      }
    },
    'POST'
  );

  console.log(`[serial_monitor] state file: ${getStateFilePath()}`);
  const server = await app.run();
  return {
    app,
    server,
    webPort: server.address().port,
    close: async () => {
      streamManager.closeAll();
      await app.close();
    },
  };
}

const isEntrypoint = Boolean(
  process.argv[1] &&
    resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase()
);
if (isEntrypoint) {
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
