/**
 * Sidecar HTTP route handlers, static UI serving with `?v=<mtimeMs>`, and merged target payload builder.
 */

import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildClassicUiBundle, createClassicUiBundleServer } from '../../shared/js/classicUiBundle.mjs';
import { injectSidecarVersion, jsonError, readSidecarVersion } from '../../shared/js/sidecarBootstrap.mjs';
import { indexActiveBrokersByKey, listActiveBrokers } from './brokerIpc.mjs';
import { serializeBrokerInfo } from './session.mjs';
import {
  DEFAULT_BAUD,
  HttpError,
  canonicalTargetKey,
  describeEndpoint,
  ensureIgnSetControl,
  normalizeTargetInput,
  parseValidBaud,
} from './targets.mjs';

const STATIC_ASSETS = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8', false],
};

const BOOT_ASSET_VERSION = Date.now().toString(36);

class FallbackResponse {
  constructor(body, { contentType = 'text/plain', status = 200, headers } = {}) {
    this.body = body;
    this.contentType = contentType;
    this.status = status;
    this.headers = headers;
  }
}

function getAssetVersion(webRoot, filename) {
  try {
    return Math.trunc(statSync(join(webRoot, filename)).mtimeMs).toString(36);
  } catch {
    return BOOT_ASSET_VERSION;
  }
}

export function renderIndexHtml(webRoot, appVersion = null) {
  const resolvedVersion =
    appVersion ??
    buildClassicUiBundle({
      entryPath: join(webRoot, 'app.js'),
      allowedRoots: [webRoot, resolve(webRoot, '..', '..', 'shared', 'ui')],
    }).hash;
  const panelVersion = readSidecarVersion(webRoot);
  const html = readFileSync(join(webRoot, 'index.html'), 'utf-8');
  return injectSidecarVersion(
    html
      .replace('href="/styles.css"', `href="/styles.css?v=${getAssetVersion(webRoot, 'styles.css')}"`)
      .replace('src="/app.js"', `src="/app.js?v=${resolvedVersion}"`),
    panelVersion
  );
}

export async function buildMergedTargets({ stateStore, streamManager, clientId = null, activeBrokers = null }) {
  const persisted = stateStore.load();
  if (clientId) {
    streamManager.touchClientPresence(clientId);
  }
  const brokers = activeBrokers ?? (await listActiveBrokers());
  streamManager.syncActiveBrokers(brokers);
  if (clientId) {
    streamManager.syncClientReadBaselines(clientId, brokers);
  }
  const brokerMap = indexActiveBrokersByKey(brokers);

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
      broker: serializeBrokerInfo(broker),
    });
  }

  return items;
}

export function registerUiApi(app, { webRoot, stateStore, streamManager, Response: ResponseCtor = FallbackResponse }) {
  const sharedRoot = resolve(webRoot, '..', '..', 'shared');
  const bundleServer = createClassicUiBundleServer({
    entryPath: join(webRoot, 'app.js'),
    allowedRoots: [webRoot, join(sharedRoot, 'ui')],
    watchMtimes: true,
  });

  app.page('/', () =>
    new ResponseCtor(renderIndexHtml(webRoot, bundleServer.getVersion()), {
      contentType: 'text/html; charset=utf-8',
      headers: { 'Cache-Control': 'no-store' },
    })
  );

  app.api(
    '/app.js',
    () =>
      new ResponseCtor(bundleServer.getBundle().code, {
        contentType: 'application/javascript; charset=utf-8',
        headers: { 'Cache-Control': 'no-store' },
      }),
    'GET'
  );

  for (const [route, [relPath, contentType, isShared]] of Object.entries(STATIC_ASSETS)) {
    const filePath = isShared ? join(sharedRoot, relPath) : join(webRoot, relPath);
    app.api(
      route,
      () =>
        new ResponseCtor(readFileSync(filePath, 'utf-8'), {
          contentType,
          headers: { 'Cache-Control': 'no-store' },
        }),
      'GET'
    );
  }

  app.api(
    '/api/targets',
    async (data) => {
      const persisted = stateStore.load();
      const clientId = String(data?.clientId || '').trim() || null;
      const targets = await buildMergedTargets({ stateStore, streamManager, clientId });
      return {
        ok: true,
        targets,
        lastSelectedTargetKey: persisted.lastSelectedTargetKey,
        sortBy: persisted.sortBy,
        sortDir: persisted.sortDir,
      };
    },
    'POST'
  );

  app.api(
    '/api/targets/sort',
    async (data) => {
      try {
        const next = stateStore.setSortConfig({ sortBy: data?.sortBy, sortDir: data?.sortDir });
        stateStore.save();
        return {
          ok: true,
          sortBy: next.sortBy,
          sortDir: next.sortDir,
        };
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 400;
        const code = err instanceof HttpError && err.code ? err.code : 'INVALID_SORT_CONFIG';
        return jsonError(ResponseCtor, err.message || 'Invalid sort configuration', status, { code });
      }
    },
    'POST'
  );

  app.api(
    '/api/targets/save',
    async (data) => {
      try {
        const clientId = String(data?.clientId || '').trim() || null;
        const { spec } = stateStore.upsertSavedTarget(data || {}, {
          prevTargetKey: data?.prevTargetKey,
          updateLastUsed: false,
          preserveNicknameWhenOmitted: false,
        });
        stateStore.setLastSelectedTargetKey(spec.targetKey);
        stateStore.save();

        return {
          ok: true,
          targetKey: spec.targetKey,
          targets: await buildMergedTargets({ stateStore, streamManager, clientId }),
        };
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 400;
        const code = err instanceof HttpError && err.code ? err.code : 'INVALID_TARGET';
        return jsonError(ResponseCtor, err.message || 'Invalid target configuration', status, { code });
      }
    },
    'POST'
  );

  app.api(
    '/api/targets/delete',
    async (data) => {
      const key = canonicalTargetKey(data?.targetKey || '');
      if (!key) {
        return jsonError(ResponseCtor, 'Missing targetKey', 400, { code: 'MISSING_TARGET_KEY' });
      }
      const clientId = String(data?.clientId || '').trim() || null;

      stateStore.deleteSavedTarget(key);
      stateStore.save();

      return {
        ok: true,
        targets: await buildMergedTargets({ stateStore, streamManager, clientId }),
      };
    },
    'POST'
  );

  app.api(
    '/api/connect',
    async (data) => {
      try {
        const persisted = stateStore.load();
        const clientId = String(data?.clientId || 'default').trim() || 'default';
        let portUrl = '';
        let baud = DEFAULT_BAUD;
        let targetKey = data?.targetKey ? canonicalTargetKey(data.targetKey) : '';
        let spec = null;

        if (data?.host || data?.portUrl) {
          spec = normalizeTargetInput(data);
          targetKey = spec.targetKey;
          portUrl = spec.portUrl;
          baud = spec.baud;
        } else if (targetKey) {
          const saved = persisted.targets[targetKey];
          if (saved) {
            portUrl = saved.portUrl;
            baud = parseValidBaud(data?.baud, saved.baud);
          } else {
            portUrl = ensureIgnSetControl(targetKey);
            baud = parseValidBaud(data?.baud, DEFAULT_BAUD);
          }
        } else {
          throw new HttpError(400, 'Specify a targetKey or host/port configuration', 'MISSING_TARGET');
        }

        const snapshot = await streamManager.connect({
          targetKey,
          portUrl,
          baud,
          clientId,
          spawnIfMissing: data?.spawnIfMissing !== false,
        });

        if (spec && data?.save) {
          stateStore.upsertSavedTarget(data, {
            prevTargetKey: data?.prevTargetKey,
            updateLastUsed: true,
            preserveNicknameWhenOmitted: true,
          });
        } else if (!spec && targetKey && persisted.targets[targetKey]) {
          persisted.targets[targetKey].lastUsedAt = new Date().toISOString();
        }

        stateStore.setLastSelectedTargetKey(targetKey);
        stateStore.save();

        return {
          ok: true,
          snapshot,
          targets: await buildMergedTargets({ stateStore, streamManager, clientId }),
        };
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 502;
        const code = err instanceof HttpError && err.code ? err.code : 'CONNECT_FAILED';
        return jsonError(ResponseCtor, err.message || 'Failed to connect to serial broker', status, { code });
      }
    },
    'POST'
  );

  app.api(
    '/api/pin',
    async (data) => {
      try {
        const persisted = stateStore.load();
        const clientId = String(data?.clientId || 'default').trim() || 'default';
        const targetKey = data?.targetKey ? canonicalTargetKey(data.targetKey) : '';
        if (!targetKey) {
          throw new HttpError(400, 'Missing targetKey', 'MISSING_TARGET_KEY');
        }
        const pinned = Boolean(data?.pinned);
        const activeView = Boolean(data?.activeView);
        const saved = persisted.targets[targetKey];
        const portUrl = ensureIgnSetControl(saved?.portUrl || targetKey);
        const baud = parseValidBaud(data?.baud, saved?.baud || DEFAULT_BAUD);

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
          targets: await buildMergedTargets({ stateStore, streamManager, clientId }),
        };
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 502;
        const code = err instanceof HttpError && err.code ? err.code : 'PIN_FAILED';
        return jsonError(ResponseCtor, err.message || 'Failed to update pin state', status, { code });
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
        const keepPinned = Boolean(data?.keepPinned);
        const keepTargetKey = data?.keepTargetKey ? canonicalTargetKey(data.keepTargetKey) : null;
        streamManager.markClientSeen(clientId);
        await streamManager.snapshotActiveViewCursors(clientId, keepTargetKey);
        streamManager.detachClientEverywhere(clientId, keepTargetKey, { keepPinned });
      }

      return {
        ok: true,
        targets: await buildMergedTargets({ stateStore, streamManager, clientId: clientId || null }),
      };
    },
    'POST'
  );

  app.api(
    '/api/stream',
    async (data) => {
      const targetKey = canonicalTargetKey(data?.targetKey || '');
      if (!targetKey) {
        return jsonError(ResponseCtor, 'Missing targetKey', 400, { code: 'MISSING_TARGET_KEY' });
      }

      const clientId = String(data?.clientId || 'default').trim() || 'default';
      const snapshot = await streamManager.poll({
        targetKey,
        clientId,
        sinceSeq: Number(data?.sinceSeq || 0),
        sinceStateSeq: Number(data?.sinceStateSeq || 0),
        waitMs: Number(data?.waitMs ?? 10_000),
      });

      const payload = {
        ok: true,
        ...snapshot,
      };
      if (data?.includeTargets !== false) {
        const persisted = stateStore.load();
        payload.targets = await buildMergedTargets({ stateStore, streamManager, clientId });
        payload.sortBy = persisted.sortBy;
        payload.sortDir = persisted.sortDir;
      }
      return payload;
    },
    'POST'
  );

  app.api(
    '/api/action',
    async (data) => {
      const targetKey = canonicalTargetKey(data?.targetKey || '');
      const action = String(data?.action || '').trim();
      if (!targetKey || !action) {
        return jsonError(ResponseCtor, 'Missing targetKey or action', 400, { code: 'MISSING_ACTION_PARAMS' });
      }

      try {
        const clientId = String(data?.clientId || '').trim() || null;
        const result = await streamManager.executeAction(targetKey, action, data || {});
        return {
          ok: true,
          result,
          targets: await buildMergedTargets({ stateStore, streamManager, clientId }),
        };
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 502;
        const code = err instanceof HttpError && err.code ? err.code : 'ACTION_FAILED';
        return jsonError(ResponseCtor, err.message || `Action '${action}' failed`, status, { code });
      }
    },
    'POST'
  );
}
