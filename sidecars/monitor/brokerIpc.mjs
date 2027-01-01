/**
 * Broker IPC: TCP control requests, runtime discovery, stale lock/state cleanup, and broker spawn.
 */

import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import {
  BUNDLED_SCRIPT_PATH,
  buildCliChildEnv,
  discoverPythonExecutable,
  resolveBrokerPaths,
} from './paths.mjs';
import { DEFAULT_BAUD, canonicalTargetKey } from './targets.mjs';

// SYNC-INVARIANT [SYNC-CRB-ESPRS-LOCKS]: Mirror of Antigravity-CachedRAMBuild/sidecars/manager/locks.mjs & Antigravity-PluginCommon/ps/TestRamScratch.ps1. Keep lock filename & schema in sync.
const RAM_LOCK_FILE_RE =
  /[\\/]plugins[\\/]serial-monitor[\\/]\.locks[\\/]\d+-\d+-serial-broker-[0-9a-f]{8}\.json$/i;
// END SYNC-INVARIANT [SYNC-CRB-ESPRS-LOCKS]

function normalizeStartFt(val) {
  return val !== undefined && val !== null ? String(val).trim() : '';
}

/**
 * Send a single newline-delimited JSON command to a running broker's control port.
 */
export function sendCtrlRequest(ctrlHost, ctrlPort, payload, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: ctrlHost, port: Number(ctrlPort) });
    let settled = false;
    let buf = '';

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve(val);
    };

    socket.setTimeout(timeoutMs);
    socket.on('connect', () => {
      socket.write(`${JSON.stringify(payload)}\n`, 'utf-8');
    });
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf-8');
      const nlIdx = buf.indexOf('\n');
      if (nlIdx !== -1) {
        const line = buf.slice(0, nlIdx).trim();
        try {
          finish(null, line ? JSON.parse(line) : { ok: false, error: 'empty response' });
        } catch (err) {
          finish(new Error(`Invalid broker JSON: ${err.message}`));
        }
      }
    });
    socket.on('timeout', () => finish(new Error('Broker control request timed out')));
    socket.on('error', (err) => finish(err));
    socket.on('end', () => {
      const line = buf.trim();
      if (!line) {
        finish(new Error('Broker closed connection without responding'));
      } else {
        try {
          finish(null, JSON.parse(line));
        } catch (err) {
          finish(new Error(`Invalid broker JSON: ${err.message}`));
        }
      }
    });
  });
}

async function probeWin32ProcessStartFileTimeUtc(pid) {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 0) {
    return { ok: false, startFileTimeUtc: null };
  }

  const pythonExe = await discoverPythonExecutable();
  const pyRes = await new Promise((res) => {
    execFile(
      pythonExe,
      [BUNDLED_SCRIPT_PATH, '_probe-pid', String(numPid)],
      { windowsHide: true, timeout: 3000, env: buildCliChildEnv() },
      (err, stdout) => {
        if (err) {
          res(null);
          return;
        }
        try {
          const parsed = JSON.parse(String(stdout || '').trim());
          if (parsed?.ok === true) {
            const ft =
              parsed.startFileTimeUtc !== undefined && parsed.startFileTimeUtc !== null
                ? String(parsed.startFileTimeUtc).trim() || null
                : null;
            res({ ok: true, startFileTimeUtc: ft });
            return;
          }
        } catch {
          // Malformed JSON falls through to PowerShell fallback
        }
        res(null);
      }
    );
  });
  if (pyRes !== null) {
    return pyRes;
  }

  // Fallback to PowerShell .NET Process.StartTime.ToFileTimeUtc() when _probe-pid fails
  const psScript = `try { $p = [System.Diagnostics.Process]::GetProcessById(${numPid}); if (-not $p.HasExited) { $p.StartTime.ToFileTimeUtc().ToString() } } catch {}`;
  const psRes = await new Promise((res) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { windowsHide: true, timeout: 4000 },
      (err, stdout) => {
        if (err) res({ ok: false, startFileTimeUtc: null });
        else res({ ok: true, startFileTimeUtc: String(stdout || '').trim() || null });
      }
    );
  });
  return psRes;
}

async function probeBrokerProcessAlive(raw) {
  const pid = raw?.pid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return { alive: false, verifiedDead: true };
  }
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err?.code === 'ESRCH') {
      return { alive: false, verifiedDead: true };
    }
  }
  if (process.platform !== 'win32') {
    return { alive: true, verifiedDead: false };
  }
  const expectedFt = normalizeStartFt(raw?.startFileTimeUtc);
  if (!expectedFt) {
    return { alive: false, verifiedDead: true };
  }
  const probe = await probeWin32ProcessStartFileTimeUtc(pid);
  if (!probe.ok) {
    return { alive: false, verifiedDead: false };
  }
  if (probe.startFileTimeUtc === expectedFt) {
    return { alive: true, verifiedDead: false };
  }
  return { alive: false, verifiedDead: true };
}

function cleanupStaleBrokerFile(fpath, raw) {
  try {
    const cur = JSON.parse(readFileSync(fpath, 'utf-8').replace(/^\uFEFF/, ''));
    if (
      cur &&
      typeof cur === 'object' &&
      !Array.isArray(cur) &&
      (cur.pid !== raw.pid || normalizeStartFt(cur.startFileTimeUtc) !== normalizeStartFt(raw.startFileTimeUtc))
    ) {
      return;
    }
  } catch {
    return;
  }

  try {
    unlinkSync(fpath);
  } catch {
    return;
  }

  const ramLock = raw?.ram_lock_file;
  if (typeof ramLock === 'string' && RAM_LOCK_FILE_RE.test(ramLock) && existsSync(ramLock)) {
    try {
      const lockRaw = JSON.parse(readFileSync(ramLock, 'utf-8').replace(/^\uFEFF/, ''));
      if (
        lockRaw &&
        typeof lockRaw === 'object' &&
        (lockRaw.pid !== raw.pid ||
          normalizeStartFt(lockRaw.startFileTimeUtc) !== normalizeStartFt(raw.startFileTimeUtc))
      ) {
        return;
      }
    } catch {
      return;
    }
    try {
      unlinkSync(ramLock);
    } catch {
      // ignore
    }
  }
}

/**
 * Scan `<DATA_DIR>/runtime/mon_*.json` and ping all active brokers in parallel.
 * Live brokers that fail `ping` are preserved as `state: 'unresponsive'`.
 * Verified-dead brokers' stale `mon_*.json` (and matching `ram_lock_file`) are safely cleaned up.
 */
export async function listActiveBrokers({ cleanupStale = true } = {}) {
  const { runtimeDir } = resolveBrokerPaths();
  if (!existsSync(runtimeDir)) return [];

  let entries = [];
  try {
    entries = readdirSync(runtimeDir).filter((name) => name.startsWith('mon_') && name.endsWith('.json'));
  } catch {
    return [];
  }

  const probes = entries.map(async (name) => {
    const fpath = join(runtimeDir, name);
    let raw;
    try {
      raw = JSON.parse(readFileSync(fpath, 'utf-8').replace(/^\uFEFF/, ''));
    } catch {
      return null;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return null;
    }
    if (!raw.ctrl_host || !raw.ctrl_port) {
      if (cleanupStale) {
        const status = await probeBrokerProcessAlive(raw);
        if (status.verifiedDead) {
          cleanupStaleBrokerFile(fpath, raw);
        }
      }
      return null;
    }
    try {
      const resp = await sendCtrlRequest(raw.ctrl_host, Number(raw.ctrl_port), { cmd: 'ping' }, 350);
      if (resp?.ok) {
        return {
          ...raw,
          ...resp,
          unresponsive: false,
          state_file: fpath,
        };
      }
    } catch {
      // Ping failed/timed out; fall through to liveness verification
    }
    const status = await probeBrokerProcessAlive(raw);
    if (status.alive) {
      return {
        ...raw,
        state: 'unresponsive',
        unresponsive: true,
        state_file: fpath,
      };
    }
    if (cleanupStale && status.verifiedDead) {
      cleanupStaleBrokerFile(fpath, raw);
    }
    return null;
  });

  const results = await Promise.all(probes);
  return results.filter(Boolean);
}

export function indexActiveBrokersByKey(brokers) {
  const map = new Map();
  if (!Array.isArray(brokers)) return map;
  for (const b of brokers) {
    if (b?.target_key) {
      map.set(b.target_key, b);
    }
  }
  return map;
}

export async function findActiveBroker(targetKey) {
  const key = canonicalTargetKey(targetKey);
  const brokers = await listActiveBrokers();
  return brokers.find((b) => b.target_key === key) || null;
}

/**
 * Ensure a detached `serial_monitor.py` broker is running for `(portUrl, baud)`.
 * Reuses valid JSON emitted by `serial_monitor.py ensure` directly, falling back
 * to `findActiveBroker()` only when stdout JSON is malformed or incomplete.
 */
export async function ensureBroker({ portUrl, baud = DEFAULT_BAUD }) {
  const key = canonicalTargetKey(portUrl);
  const existing = await findActiveBroker(key);
  if (existing) {
    if (existing.unresponsive || existing.state === 'unresponsive') {
      throw new Error(`Broker for '${key}' is unresponsive; click Stop to terminate and clean up`);
    }
    return existing;
  }

  const pythonExe = await discoverPythonExecutable();
  const { scriptPath } = resolveBrokerPaths();
  if (!existsSync(scriptPath)) {
    throw new Error(`serial_monitor.py not found at ${scriptPath}`);
  }

  const args = [scriptPath, 'ensure', '--port', portUrl, '--baud', String(baud)];

  const stdout = await new Promise((resolvePromise, rejectPromise) => {
    execFile(
      pythonExe,
      args,
      { windowsHide: true, timeout: 15_000, maxBuffer: 2 * 1024 * 1024, env: buildCliChildEnv() },
      (err, out, stderr) => {
        if (err) {
          const detail = (stderr || out || err.message || '').toString().trim();
          if (/No module named ['"]serial['"]/i.test(detail)) {
            rejectPromise(
              new Error(
                `Python (${pythonExe}) is missing 'pyserial'. Install it ('pip install pyserial') or set SERIAL_MONITOR_PYTHON.`
              )
            );
            return;
          }
          rejectPromise(new Error(`Failed to start serial broker: ${detail}`));
          return;
        }
        resolvePromise(out);
      }
    );
  });

  let info = null;
  try {
    info = JSON.parse(String(stdout || '').trim());
  } catch {
    info = null;
  }

  if (info && typeof info === 'object' && !Array.isArray(info) && info.ctrl_host && info.ctrl_port) {
    return info;
  }

  const live = await findActiveBroker(key);
  if (live) return live;
  throw new Error(`Broker started for ${key} but could not be reached`);
}
