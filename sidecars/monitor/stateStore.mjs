/**
 * Per-instance persisted state store (`state.json`) with atomic writes and target bookmark CRUD.
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveDataDir } from './paths.mjs';
import {
  DEFAULT_BAUD,
  DEFAULT_SORT_BY,
  DEFAULT_SORT_DIR,
  canonicalTargetKey,
  normalizeSortConfig,
  normalizeTargetInput,
} from './targets.mjs';

export function writeAtomicJson(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf-8');
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Best-effort temp cleanup
    }
    throw err;
  }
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

export function upsertSavedTarget(
  state,
  data,
  { prevTargetKey = null, updateLastUsed = false, preserveNicknameWhenOmitted = true } = {}
) {
  const spec = normalizeTargetInput(data || {});
  const prevKey = prevTargetKey ? canonicalTargetKey(prevTargetKey) : null;
  const existing = state.targets[spec.targetKey] || (prevKey ? state.targets[prevKey] : null);
  if (prevKey && prevKey !== spec.targetKey) {
    delete state.targets[prevKey];
  }
  const nowIso = new Date().toISOString();
  const nickname =
    preserveNicknameWhenOmitted && data?.nickname === undefined
      ? existing?.nickname || ''
      : spec.nickname;
  const record = {
    targetKey: spec.targetKey,
    portUrl: spec.portUrl,
    baud: spec.baud,
    nickname,
    createdAt: existing?.createdAt || nowIso,
    lastUsedAt: updateLastUsed ? nowIso : existing?.lastUsedAt || nowIso,
  };
  state.targets[spec.targetKey] = record;
  return { spec, record };
}

export function deleteSavedTarget(state, targetKey) {
  const key = canonicalTargetKey(targetKey);
  if (!key) return false;
  const existed = Boolean(state.targets[key]);
  delete state.targets[key];
  if (state.lastSelectedTargetKey === key) {
    state.lastSelectedTargetKey = null;
  }
  return existed;
}

export function createStateStore(stateFile = join(resolveDataDir(), 'state.json')) {
  let cachedState = null;

  function load() {
    if (!cachedState) {
      cachedState = loadPersistedStateFrom(stateFile);
    }
    return cachedState;
  }

  function save() {
    const data = load();
    try {
      writeAtomicJson(stateFile, data);
    } catch (err) {
      console.error('[serial_monitor] Failed to persist state.json:', err.message);
    }
  }

  return {
    stateFile,
    load,
    save,
    upsertSavedTarget(data, opts = {}) {
      const state = load();
      return upsertSavedTarget(state, data, opts);
    },
    deleteSavedTarget(targetKey) {
      const state = load();
      return deleteSavedTarget(state, targetKey);
    },
    setLastSelectedTargetKey(key) {
      const state = load();
      state.lastSelectedTargetKey = key ? canonicalTargetKey(key) : null;
      return state.lastSelectedTargetKey;
    },
    setSortConfig(cfg = {}) {
      const state = load();
      const next = normalizeSortConfig(cfg, {
        strict: true,
        fallback: { sortBy: state.sortBy, sortDir: state.sortDir },
      });
      state.sortBy = next.sortBy;
      state.sortDir = next.sortDir;
      return next;
    },
  };
}
