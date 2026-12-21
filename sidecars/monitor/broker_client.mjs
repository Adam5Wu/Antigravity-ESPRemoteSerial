/**
 * Pure Node.js client for the bundled `tools/serial_monitor.py` broker daemon.
 *
 * Responsibilities:
 * - Discover running `_broker` daemons via `<DATA_DIR>/runtime/mon_*.json` + TCP `ping`.
 * - Spawn new brokers on demand via `serial_monitor.py ensure --port ... --baud ...`.
 * - Manage live TCP `subscribe` streams with a ring buffer (`seq` cursor) + long-poll wakeup,
 *   automatically closing the `subscribe` socket when no UI client has polled within 15s (or on
 *   explicit detach) so `serial_monitor.py`'s 60s idle auto-shutdown continues to work normally.
 * - Execute one-shot control commands (`reboot`, `mark`, `pause`, `resume`, `stop`).
 */

import { execFile, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BUNDLED_SCRIPT_PATH = join(__dirname, '..', '..', 'tools', 'serial_monitor.py');

export const DEFAULT_BAUD = 74880;
export const DEFAULT_RFC2217_PORT = 3030;
const MAX_BUFFER_LINES = 5000;
const INITIAL_TAIL_LINES = 400;
const CLIENT_LEASE_TTL_MS = 15_000;
const SWEEP_INTERVAL_MS = 2_500;
const BROKER_STOP_SENTINEL = '=== [BROKER_STOPPED] ===';

let cachedPythonExe = null;

function hasPyserial(pythonCandidate) {
  try {
    const res = spawnSync(pythonCandidate, ['-c', 'import serial'], {
      windowsHide: true,
      timeout: 3500,
      stdio: 'ignore',
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

function discoverPythonExecutable() {
  if (process.env.SERIAL_MONITOR_PYTHON) {
    return process.env.SERIAL_MONITOR_PYTHON;
  }
  if (cachedPythonExe) {
    return cachedPythonExe;
  }

  const home = homedir();
  const pioCore = process.env.PLATFORMIO_CORE_DIR || join(home, '.platformio');
  const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming');

  const pathCandidates = [
    join(pioCore, 'penv', 'Scripts', 'python.exe'),
    join(appData, 'uv', 'tools', 'platformio', 'Scripts', 'python.exe'),
    join(home, 'scoop', 'persist', 'uv', 'tools', 'versions', 'platformio', 'Scripts', 'python.exe'),
    join(home, 'scoop', 'persist', 'uv', 'tools', 'platformio', 'Scripts', 'python.exe'),
    join(home, 'pipx', 'venvs', 'platformio', 'Scripts', 'python.exe'),
  ];

  for (const p of pathCandidates) {
    if (existsSync(p) && hasPyserial(p)) {
      cachedPythonExe = p;
      return p;
    }
  }

  for (const cmd of ['python', 'py']) {
    if (hasPyserial(cmd)) {
      cachedPythonExe = cmd;
      return cmd;
    }
  }

  return 'python';
}

export function resolveAppDataDir() {
  const appDir = (process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  if (appDir) return resolve(appDir);
  return join(homedir(), '.gemini', 'antigravity');
}

export function resolveDataDir() {
  const execDir = (process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || '').trim();
  if (execDir) return resolve(execDir);
  return join(resolveAppDataDir(), 'sidecar_data', 'serial-monitor', 'monitor', 'data');
}

export function resolveRuntimeDir() {
  return join(resolveDataDir(), 'runtime');
}

export function buildCliChildEnv() {
  const env = { ...process.env };
  delete env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const trimmedAppData = (env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  if (trimmedAppData) {
    env.ANTIGRAVITY_APP_DATA_DIR = trimmedAppData;
  } else {
    delete env.ANTIGRAVITY_APP_DATA_DIR;
    const dataDir = resolveDataDir();
    const suffix = join('sidecar_data', 'serial-monitor', 'monitor', 'data');
    const normData = dataDir.replace(/[\\/]+$/, '');
    const normSuffix = suffix.replace(/[\\/]+$/, '');
    if (normData.toLowerCase().endsWith(normSuffix.toLowerCase())) {
      const root = normData.slice(0, normData.length - normSuffix.length).replace(/[\\/]+$/, '');
      if (root) {
        env.ANTIGRAVITY_APP_DATA_DIR = root;
      }
    }
  }
  return env;
}

export function resolveBrokerPaths({ probePython = false } = {}) {
  const scriptPath = process.env.SERIAL_MONITOR_SCRIPT || BUNDLED_SCRIPT_PATH;
  const dataDir = resolveDataDir();
  const runtimeDir = join(dataDir, 'runtime');
  const pythonExe = probePython
    ? discoverPythonExecutable()
    : process.env.SERIAL_MONITOR_PYTHON || cachedPythonExe || 'python';

  return { pythonExe, scriptPath, dataDir, runtimeDir };
}

/**
 * Exact JavaScript equivalent of `canonical_target_key(port_spec)` in `serial_monitor.py`.
 */
export function canonicalTargetKey(portSpec) {
  const spec = String(portSpec || '').trim();
  const schemeIdx = spec.indexOf('://');
  if (schemeIdx !== -1) {
    const scheme = spec.slice(0, schemeIdx).toLowerCase();
    let rest = spec.slice(schemeIdx + 3);
    const qIdx = rest.indexOf('?');
    if (qIdx !== -1) rest = rest.slice(0, qIdx);
    const hIdx = rest.indexOf('#');
    if (hIdx !== -1) rest = rest.slice(0, hIdx);
    const slashIdx = rest.indexOf('/');
    if (slashIdx === -1) {
      return `${scheme}://${rest.toLowerCase()}`;
    }
    const netloc = rest.slice(0, slashIdx).toLowerCase();
    const path = rest.slice(slashIdx);
    return `${scheme}://${netloc}${path}`;
  }
  return spec.toLowerCase();
}

/**
 * Extract human-friendly endpoint info from a `portUrl` or `targetKey`.
 */
export function describeEndpoint(portSpec) {
  const key = canonicalTargetKey(portSpec);
  const schemeIdx = key.indexOf('://');
  if (schemeIdx !== -1) {
    const scheme = key.slice(0, schemeIdx);
    const rest = key.slice(schemeIdx + 3);
    const slashIdx = rest.indexOf('/');
    const netloc = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
    let host = netloc;
    let port = null;
    const colonIdx = netloc.lastIndexOf(':');
    if (colonIdx > 0 && !netloc.endsWith(']')) {
      host = netloc.slice(0, colonIdx);
      const parsedPort = Number.parseInt(netloc.slice(colonIdx + 1), 10);
      if (Number.isInteger(parsedPort)) port = parsedPort;
    }
    return {
      isRemote: true,
      scheme,
      host,
      port,
      displayEndpoint: netloc,
    };
  }
  const raw = String(portSpec || '').trim();
  const upperCom = /^com\d+$/i.test(raw) ? raw.toUpperCase() : raw || key;
  return {
    isRemote: false,
    scheme: 'serial',
    host: upperCom,
    port: null,
    displayEndpoint: upperCom,
  };
}

/**
 * Normalize user target inputs (`{ host, port, baud, portUrl, nickname }`) into a validated spec.
 */
export function normalizeTargetInput(input = {}) {
  const rawBaud = input.baud !== undefined && input.baud !== '' ? Number(input.baud) : DEFAULT_BAUD;
  if (!Number.isInteger(rawBaud) || rawBaud < 300 || rawBaud > 12_000_000) {
    throw new Error('Baud rate must be an integer between 300 and 12,000,000');
  }

  const nickname = typeof input.nickname === 'string' ? input.nickname.trim().slice(0, 64) : '';
  let portUrl = typeof input.portUrl === 'string' ? input.portUrl.trim() : '';
  let hostInput = typeof input.host === 'string' ? input.host.trim() : '';
  let portInput =
    input.port !== undefined && input.port !== null && String(input.port).trim() !== ''
      ? String(input.port).trim()
      : '';

  if (!portUrl) {
    if (!hostInput) {
      throw new Error('Host/IP (or COM port) is required');
    }

    // Case 1: Full URL pasted into host field (e.g. rfc2217://192.168.1.50:3030?ign_set_control)
    if (hostInput.includes('://')) {
      portUrl = hostInput;
    } else if (/^com\d+$/i.test(hostInput)) {
      // Case 2: Local Windows COM port name (e.g. COM4)
      portUrl = hostInput.toUpperCase();
    } else {
      // Case 3: Remote host[:port] + port
      let host = hostInput;
      let portStr = portInput;

      // Support pasting `192.168.1.50:3030` directly into Host input
      const hostPortMatch = /^([^\s:/?]+):(\d{1,5})$/.exec(host);
      if (hostPortMatch) {
        host = hostPortMatch[1];
        portStr = hostPortMatch[2];
      }

      if (!host || /[\s/?#\\]/.test(host)) {
        throw new Error(`Invalid host '${host}'`);
      }

      const portNum = portStr ? Number.parseInt(portStr, 10) : DEFAULT_RFC2217_PORT;
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        throw new Error('TCP port must be between 1 and 65535');
      }
      portUrl = `rfc2217://${host}:${portNum}?ign_set_control`;
    }
  }

  // Ensure rfc2217:// URLs always include ?ign_set_control unless query flags were already provided
  if (/^rfc2217:\/\//i.test(portUrl) && !portUrl.includes('?')) {
    portUrl = `${portUrl}?ign_set_control`;
  }

  const targetKey = canonicalTargetKey(portUrl);
  if (!targetKey) {
    throw new Error('Invalid serial port target');
  }
  const endpoint = describeEndpoint(portUrl);
  if (endpoint.isRemote && (!endpoint.host || !endpoint.port)) {
    throw new Error('Remote RFC2217 target requires both host and TCP port (e.g. 192.168.1.50:3030)');
  }

  return {
    targetKey,
    portUrl,
    baud: rawBaud,
    nickname,
    ...endpoint,
  };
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
  const { pythonExe } = resolveBrokerPaths({ probePython: true });
  // Stdlib-only Win32 GetProcessTimes probe (does NOT import serial_monitor.py or pyserial)
  const pyCode = [
    'import ctypes, sys',
    'from ctypes import wintypes',
    'class FT(ctypes.Structure):',
    '    _fields_ = [("lo", wintypes.DWORD), ("hi", wintypes.DWORD)]',
    'k = ctypes.windll.kernel32',
    'k.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]',
    'k.OpenProcess.restype = wintypes.HANDLE',
    'k.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]',
    'k.WaitForSingleObject.restype = wintypes.DWORD',
    'k.GetProcessTimes.argtypes = [wintypes.HANDLE, ctypes.POINTER(FT), ctypes.POINTER(FT), ctypes.POINTER(FT), ctypes.POINTER(FT)]',
    'k.GetProcessTimes.restype = wintypes.BOOL',
    'k.CloseHandle.argtypes = [wintypes.HANDLE]',
    'k.CloseHandle.restype = wintypes.BOOL',
    'h = k.OpenProcess(0x101000, False, int(sys.argv[1]))',
    'if not h: sys.exit(0)',
    'try:',
    '    if k.WaitForSingleObject(h, 0) == 0: sys.exit(0)',
    '    ct, et, kt, ut = FT(), FT(), FT(), FT()',
    '    if k.GetProcessTimes(h, ctypes.byref(ct), ctypes.byref(et), ctypes.byref(kt), ctypes.byref(ut)):',
    '        print((int(ct.hi) << 32) | int(ct.lo))',
    'finally:',
    '    k.CloseHandle(h)',
  ].join('\n');

  const pyRes = await new Promise((res) => {
    execFile(
      pythonExe,
      ['-c', pyCode, String(pid)],
      { windowsHide: true, timeout: 3000, env: buildCliChildEnv() },
      (err, stdout) => {
        if (err) res(null);
        else res({ ok: true, startFileTimeUtc: String(stdout || '').trim() || null });
      }
    );
  });
  if (pyRes !== null) {
    return pyRes;
  }

  // Fallback to PowerShell .NET Process.StartTime.ToFileTimeUtc() when pythonExe fails to spawn
  const psScript = `try { $p = [System.Diagnostics.Process]::GetProcessById(${Number(pid)}); if (-not $p.HasExited) { $p.StartTime.ToFileTimeUtc().ToString() } } catch {}`;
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

async function queryWin32ProcessStartFileTimeUtc(pid) {
  const res = await probeWin32ProcessStartFileTimeUtc(pid);
  return res.startFileTimeUtc;
}

const RAM_LOCK_FILE_RE = /[\\/]plugins[\\/]serial-monitor[\\/]\.locks[\\/]\d+-\d+\.json$/i;

function normalizeStartFt(val) {
  return val !== undefined && val !== null ? String(val).trim() : '';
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
  const expectedFt =
    typeof raw?.startFileTimeUtc === 'string' || typeof raw?.startFileTimeUtc === 'number'
      ? String(raw.startFileTimeUtc).trim()
      : '';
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

export async function findActiveBroker(targetKey) {
  const key = canonicalTargetKey(targetKey);
  const brokers = await listActiveBrokers();
  return brokers.find((b) => b.target_key === key) || null;
}

/**
 * Ensure a detached `serial_monitor.py` broker is running for `(portUrl, baud)`.
 */
export async function ensureBroker({ portUrl, baud = DEFAULT_BAUD }) {
  const key = canonicalTargetKey(portUrl);
  const existing = await findActiveBroker(key);
  if (existing) {
    return existing;
  }

  const { pythonExe, scriptPath } = resolveBrokerPaths({ probePython: true });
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
    info = JSON.parse(stdout);
  } catch {
    // Fall back to fresh discovery below
  }

  const live = await findActiveBroker(key);
  if (live) return live;
  if (info?.ctrl_host && info?.ctrl_port) return info;
  throw new Error(`Broker started for ${key} but could not be reached`);
}

const LINE_TS_RE = /^\[(\d{4}-\d{2}-\d{2}\s+(\d{2}:\d{2}:\d{2}\.\d{3}))\]\s?(.*)$/;
const META_RE = /^===\s*\[MONITOR\]\s*(.*?)\s*===$/;
const MARK_RE = /^===\s*\[MARK\]\s*(.*?)\s*===$/;

export function parseBrokerLogLine(rawLine, seq) {
  const clean = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  const match = LINE_TS_RE.exec(clean);
  if (!match) {
    return { seq, fullTs: '', ts: '', kind: 'device', text: clean };
  }
  const [, fullTs, shortTs, body] = match;
  const metaMatch = META_RE.exec(body);
  if (metaMatch) {
    return { seq, fullTs, ts: shortTs, kind: 'meta', text: metaMatch[1] };
  }
  const markMatch = MARK_RE.exec(body);
  if (markMatch) {
    return { seq, fullTs, ts: shortTs, kind: 'mark', text: markMatch[1] };
  }
  return { seq, fullTs, ts: shortTs, kind: 'device', text: body };
}

function formatNowShortTs() {
  const now = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`;
}

let nextSessionCounter = 1;

/**
 * Live `subscribe` stream session to a single `serial_monitor.py` broker.
 */
export class StreamSession {
  constructor({ targetKey, portUrl, baud }) {
    this.sessionId = `s${Date.now().toString(36)}_${nextSessionCounter++}`;
    this.targetKey = targetKey;
    this.portUrl = portUrl || targetKey;
    this.baud = baud || DEFAULT_BAUD;

    this.state = 'connecting'; // connecting | attached | reconnecting | stopped | detached
    this.lastError = null;
    this.brokerInfo = null;

    this.seq = 0;
    this.stateSeq = 1;
    this.deviceLineCount = 0;
    this.lines = []; // { seq, fullTs, ts, kind, text }

    this.clients = new Map(); // clientId -> { lastSeenMs, pinned, activeView, seenDeviceCount }
    this.waiters = new Set(); // () => void

    this._socket = null;
    this._closed = false;
    this._intentionalStop = false;
    this._firstAttach = true;
    this._reconnectTimer = null;
    this._statusRefreshTimer = null;
    this._refreshInFlight = false;
    this._refreshPending = false;
  }

  touchClient(clientId, opts = {}) {
    if (!clientId) return null;
    const now = Date.now();
    let entry = this.clients.get(clientId);
    if (!entry) {
      entry = {
        lastSeenMs: now,
        pinned: false,
        activeView: false,
        seenDeviceCount: this.deviceLineCount,
      };
      this.clients.set(clientId, entry);
    }
    entry.lastSeenMs = now;
    if (typeof opts.pinned === 'boolean') {
      entry.pinned = opts.pinned;
    }
    if (typeof opts.activeView === 'boolean') {
      entry.activeView = opts.activeView;
    }
    if (entry.activeView || opts.markRead) {
      entry.seenDeviceCount = this.deviceLineCount;
    }
    return entry;
  }

  refreshClientTimestamp(clientId, nowMs = Date.now()) {
    if (!clientId) return;
    const entry = this.clients.get(clientId);
    if (entry) {
      entry.lastSeenMs = nowMs;
    }
  }

  getClientMeta(clientId) {
    if (!clientId) return null;
    const entry = this.clients.get(clientId);
    if (!entry) return null;
    return {
      attached: true,
      pinned: Boolean(entry.pinned),
      activeView: Boolean(entry.activeView),
      unreadCount: entry.activeView ? 0 : Math.max(0, this.deviceLineCount - entry.seenDeviceCount),
    };
  }

  isPinnedByAny() {
    for (const entry of this.clients.values()) {
      if (entry.pinned) return true;
    }
    return false;
  }

  removeClient(clientId) {
    this.clients.delete(clientId);
    return this.clients.size;
  }

  pruneExpiredClients(nowMs = Date.now()) {
    for (const [cid, entry] of this.clients.entries()) {
      const seenAt = typeof entry === 'number' ? entry : entry.lastSeenMs;
      if (nowMs - seenAt > CLIENT_LEASE_TTL_MS) {
        this.clients.delete(cid);
      }
    }
    return this.clients.size;
  }

  markIntentionalStop() {
    this._intentionalStop = true;
  }

  _bumpState() {
    this.stateSeq++;
    this._notifyWaiters();
  }

  _pushLine(entry) {
    this.lines.push(entry);
    if (this.lines.length > MAX_BUFFER_LINES) {
      this.lines.splice(0, this.lines.length - MAX_BUFFER_LINES);
    }
    if (entry.kind === 'device') {
      this.deviceLineCount++;
      for (const client of this.clients.values()) {
        if (client.activeView) {
          client.seenDeviceCount = this.deviceLineCount;
        }
      }
    }
    this._notifyWaiters();
  }

  _pushSystemNotice(text) {
    const seq = ++this.seq;
    this._pushLine({
      seq,
      fullTs: '',
      ts: formatNowShortTs(),
      kind: 'meta',
      text,
    });
  }

  _notifyWaiters() {
    if (this.waiters.size === 0) return;
    const pending = [...this.waiters];
    this.waiters.clear();
    for (const wake of pending) {
      try {
        wake();
      } catch {
        // ignore
      }
    }
  }

  applyBrokerInfo(latest) {
    if (!latest || this._closed) return;
    const prev = this.brokerInfo;
    const prevLeasePid = prev?.lease_holder?.pid ?? null;
    const nextLeasePid = latest?.lease_holder?.pid ?? null;
    const stateChanged =
      !prev ||
      prev.pid !== latest.pid ||
      prev.state !== latest.state ||
      prev.baud !== latest.baud ||
      prev.watcher_count !== latest.watcher_count ||
      prev.log_storage !== latest.log_storage ||
      prev.log_file !== latest.log_file ||
      prevLeasePid !== nextLeasePid;

    this.brokerInfo = latest;
    this.portUrl = latest.port_url || this.portUrl;
    this.baud = latest.baud || this.baud;
    if (stateChanged) {
      this._bumpState();
    }
  }

  scheduleStatusRefresh(delayMs = 40) {
    if (this._closed) return;
    if (this._refreshInFlight) {
      this._refreshPending = true;
      return;
    }
    if (this._statusRefreshTimer) return;

    this._statusRefreshTimer = setTimeout(async () => {
      this._statusRefreshTimer = null;
      if (this._closed) return;
      this._refreshInFlight = true;
      let nextDelay = null;
      try {
        const latest = await findActiveBroker(this.targetKey);
        if (latest) {
          this.applyBrokerInfo(latest);
          if (latest.state === 'starting' || latest.state === 'resuming') {
            nextDelay = 250;
          }
        }
      } catch {
        // ignore transient ping failure
      } finally {
        this._refreshInFlight = false;
        if (!this._closed) {
          if (this._refreshPending) {
            this._refreshPending = false;
            this.scheduleStatusRefresh(35);
          } else if (nextDelay !== null) {
            this.scheduleStatusRefresh(nextDelay);
          }
        }
      }
    }, delayMs);
  }

  async start({ spawnIfMissing = false } = {}) {
    if (this._closed) return;
    this._connectLoop(spawnIfMissing);
  }

  async _connectLoop(spawnIfMissing) {
    if (this._closed) return;

    let broker =
      this._firstAttach && this.brokerInfo?.ctrl_host && this.brokerInfo?.ctrl_port
        ? this.brokerInfo
        : await findActiveBroker(this.targetKey);
    if (!broker && spawnIfMissing && !this._intentionalStop) {
      try {
        broker = await ensureBroker({ portUrl: this.portUrl, baud: this.baud });
      } catch (err) {
        this.state = 'reconnecting';
        this.lastError = err.message;
        this._bumpState();
        this._scheduleReconnect(1200, true);
        return;
      }
    }

    if (!broker) {
      this.state = 'stopped';
      this.brokerInfo = null;
      this._bumpState();
      return;
    }

    this.brokerInfo = broker;
    this.portUrl = broker.port_url || this.portUrl;
    this.baud = broker.baud || this.baud;

    const tailLines = this._firstAttach ? INITIAL_TAIL_LINES : 0;
    const sock = net.createConnection({
      host: broker.ctrl_host,
      port: Number(broker.ctrl_port),
    });
    this._socket = sock;
    sock.setKeepAlive(true, 15_000);

    let gotAck = false;
    let buf = '';
    let stoppedSentinelSeen = false;

    sock.on('connect', () => {
      if (this._closed) {
        sock.destroy();
        return;
      }
      const req = {
        cmd: 'subscribe',
        tail_lines: tailLines,
        client_pid: process.pid,
        label: 'serial-ui',
      };
      sock.write(`${JSON.stringify(req)}\n`, 'utf-8');
    });

    sock.on('data', (chunk) => {
      if (this._closed) return;
      buf += chunk.toString('utf-8');
      let nlIdx;
      while ((nlIdx = buf.indexOf('\n')) !== -1) {
        const rawLine = buf.slice(0, nlIdx);
        buf = buf.slice(nlIdx + 1);

        if (!gotAck) {
          gotAck = true;
          try {
            const ack = JSON.parse(rawLine.trim());
            if (!ack?.ok) {
              this.lastError = ack?.error || 'Broker rejected subscription';
              this.state = 'stopped';
              this._bumpState();
              sock.destroy();
              return;
            }
            this._firstAttach = false;
            this.state = 'attached';
            this.lastError = null;
            if (this.brokerInfo) {
              this.brokerInfo = {
                ...this.brokerInfo,
                ...(ack.state ? { state: ack.state } : {}),
                ...(ack.log_file ? { log_file: ack.log_file } : {}),
                ...(ack.log_storage ? { log_storage: ack.log_storage } : {}),
              };
            }
            this.scheduleStatusRefresh(20);
            this._bumpState();
          } catch (err) {
            this.lastError = `Malformed subscribe ack: ${err.message}`;
            sock.destroy();
            return;
          }
          continue;
        }

        if (rawLine.trim() === BROKER_STOP_SENTINEL) {
          stoppedSentinelSeen = true;
          this._intentionalStop = true;
          this.state = 'stopped';
          this.brokerInfo = null;
          this._pushSystemNotice('Broker stopped');
          this._bumpState();
          sock.destroy();
          return;
        }

        const entry = parseBrokerLogLine(rawLine, ++this.seq);
        if (this.brokerInfo) {
          let hintedState = null;
          if (entry.kind === 'device' && this.brokerInfo.state !== 'streaming') {
            hintedState = 'streaming';
          } else if (entry.kind === 'meta') {
            if (/^(Connected|Reconnected) to\b/.test(entry.text)) {
              hintedState = 'streaming';
            } else if (/^(Serial link dropped|Reconnect pending)\b/.test(entry.text)) {
              hintedState = 'reconnecting';
            } else if (/^Paused for\b/.test(entry.text)) {
              hintedState = 'leased';
            } else if (/^Paused \(/.test(entry.text)) {
              hintedState = 'paused';
            }
          }
          if (hintedState && this.brokerInfo.state !== hintedState) {
            this.brokerInfo = { ...this.brokerInfo, state: hintedState };
            this.stateSeq++;
          }
        }
        this._pushLine(entry);
        if (entry.kind === 'meta' || (entry.kind === 'device' && this._refreshPending)) {
          this.scheduleStatusRefresh(25);
        }
      }
    });

    sock.on('error', (err) => {
      if (this._closed || stoppedSentinelSeen || this._intentionalStop) return;
      this.lastError = err.message;
    });

    sock.on('close', () => {
      if (this._socket === sock) {
        this._socket = null;
      }
      if (this._closed) return;

      if (stoppedSentinelSeen || this._intentionalStop) {
        this.state = 'stopped';
        this.brokerInfo = null;
        this._bumpState();
        return;
      }

      if (this.clients.size === 0) {
        this.destroy();
        return;
      }

      this.state = 'reconnecting';
      this._bumpState();
      this._scheduleReconnect(600, true);
    });
  }

  _scheduleReconnect(delayMs, spawnIfMissing) {
    if (this._closed || this._reconnectTimer) return;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this._closed && this.clients.size > 0 && !this._intentionalStop) {
        this._connectLoop(spawnIfMissing);
      }
    }, delayMs);
  }

  getSnapshot(sinceSeq = 0) {
    let slice = [];
    let truncated = false;

    if (this.lines.length > 0) {
      const oldestSeq = this.lines[0].seq;
      if (sinceSeq > 0 && sinceSeq < oldestSeq - 1) {
        truncated = true;
      }
      if (sinceSeq <= 0) {
        slice = this.lines;
      } else {
        let idx = this.lines.length;
        while (idx > 0 && this.lines[idx - 1].seq > sinceSeq) {
          idx--;
        }
        slice = this.lines.slice(idx);
      }
    }

    return {
      sessionId: this.sessionId,
      targetKey: this.targetKey,
      portUrl: this.portUrl,
      baud: this.baud,
      streamState: this.state,
      stateSeq: this.stateSeq,
      seq: this.seq,
      truncated,
      lastError: this.lastError,
      broker: this.brokerInfo,
      lines: slice,
    };
  }

  waitForUpdate({ sinceSeq = 0, sinceStateSeq = 0, waitMs = 10_000 } = {}) {
    if (
      this._closed ||
      this.seq > sinceSeq ||
      (sinceStateSeq > 0 && this.stateSeq !== sinceStateSeq) ||
      this.state === 'stopped'
    ) {
      return Promise.resolve(this.getSnapshot(sinceSeq));
    }

    const clampedWait = Math.max(0, Math.min(Number(waitMs) || 10_000, 15_000));
    if (clampedWait === 0) {
      return Promise.resolve(this.getSnapshot(sinceSeq));
    }

    return new Promise((resolve) => {
      let timer = null;
      const wake = () => {
        if (timer) clearTimeout(timer);
        this.waiters.delete(wake);
        resolve(this.getSnapshot(sinceSeq));
      };
      this.waiters.add(wake);
      timer = setTimeout(wake, clampedWait);
    });
  }

  destroy() {
    if (this._closed) return;
    this._closed = true;
    this.state = 'detached';
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._statusRefreshTimer) {
      clearTimeout(this._statusRefreshTimer);
      this._statusRefreshTimer = null;
    }
    if (this._socket) {
      try {
        this._socket.destroy();
      } catch {
        // ignore
      }
      this._socket = null;
    }
    this.clients.clear();
    this._notifyWaiters();
  }
}

export class BrokerStreamManager {
  constructor() {
    this.sessions = new Map(); // targetKey -> StreamSession
    this.knownClients = new Set(); // clientId
    this.clientReadState = new Map(); // clientId -> Map<targetKey, { brokerPid, seenLinesLogged, seenSessionId, seenDeviceCount, seenSeq }>
    this._sweepTimer = setInterval(() => this._sweepIdleSessions(), SWEEP_INTERVAL_MS);
    this._sweepTimer.unref?.();
  }

  _getReadCursor(clientId, targetKey) {
    if (!clientId) return null;
    const map = this.clientReadState.get(clientId);
    return map ? map.get(targetKey) || null : null;
  }

  _setReadCursor(clientId, targetKey, cursor) {
    if (!clientId) return;
    let map = this.clientReadState.get(clientId);
    if (!map) {
      map = new Map();
      this.clientReadState.set(clientId, map);
    }
    map.set(targetKey, cursor);
  }

  _deleteReadCursor(clientId, targetKey) {
    if (!clientId) return;
    const map = this.clientReadState.get(clientId);
    if (map) {
      map.delete(targetKey);
    }
  }

  async _queryBrokerLinesLogged(broker, timeoutMs = 250) {
    const fallback = Number(broker?.lines_logged ?? 0);
    if (!broker?.ctrl_host || !broker?.ctrl_port || broker?.unresponsive || broker?.state === 'unresponsive') {
      return fallback;
    }
    try {
      const resp = await sendCtrlRequest(broker.ctrl_host, Number(broker.ctrl_port), { cmd: 'ping' }, timeoutMs);
      if (resp?.ok && typeof resp.lines_logged === 'number') {
        return resp.lines_logged;
      }
    } catch {
      // Fall back to cached brokerInfo.lines_logged
    }
    return fallback;
  }

  _findUnreadStartSeq(lines, unreadCount, prevSeenSeq = null) {
    if (unreadCount <= 0 || !Array.isArray(lines) || lines.length === 0) {
      return null;
    }
    if (prevSeenSeq !== null && prevSeenSeq !== undefined) {
      let firstDeviceSeq = null;
      for (const entry of lines) {
        if (entry?.kind === 'device') {
          if (firstDeviceSeq === null) firstDeviceSeq = entry.seq;
          if (entry.seq > prevSeenSeq) {
            return entry.seq;
          }
        }
      }
      // Only fall back to firstDeviceSeq if the ring buffer rolled past prevSeenSeq
      if (lines[0].seq > prevSeenSeq) {
        return firstDeviceSeq;
      }
      return null;
    }
    let count = 0;
    let earliestDeviceSeq = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      const entry = lines[i];
      if (entry?.kind === 'device') {
        earliestDeviceSeq = entry.seq;
        count++;
        if (count >= unreadCount) {
          return entry.seq;
        }
      }
    }
    return earliestDeviceSeq;
  }

  async _settleInitialTailReplay(session, expectLines = false) {
    if (session.state === 'connecting') {
      await session.waitForUpdate({ sinceSeq: 0, sinceStateSeq: session.stateSeq, waitMs: 350 });
    }
    if (!expectLines) return;
    const deadline = Date.now() + 250;
    let lastSeq = session.seq;
    while (Date.now() < deadline) {
      const remaining = Math.min(30, deadline - Date.now());
      if (remaining <= 0) break;
      await session.waitForUpdate({ sinceSeq: lastSeq, sinceStateSeq: session.stateSeq, waitMs: remaining });
      if (session.seq === lastSeq) {
        if (session.seq > 0) break;
      } else {
        lastSeq = session.seq;
      }
    }
  }

  syncClientReadBaselines(clientId, activeBrokers) {
    if (!clientId || !Array.isArray(activeBrokers)) return;
    const brokerByKey = new Map();
    for (const b of activeBrokers) {
      if (b?.target_key) brokerByKey.set(b.target_key, b);
    }

    const isFirstSync = !this.knownClients.has(clientId);
    if (isFirstSync) {
      this.knownClients.add(clientId);
    }

    for (const [key, b] of brokerByKey.entries()) {
      const session = this.sessions.get(key);
      const entry =
        session && !session._closed && session.state !== 'stopped' ? session.clients.get(clientId) : null;
      const linesLogged = Number(b.lines_logged ?? 0);
      if (entry?.activeView) {
        this._setReadCursor(clientId, key, {
          brokerPid: b.pid ?? null,
          seenLinesLogged: linesLogged,
          seenSessionId: session.sessionId,
          seenDeviceCount: session.deviceLineCount,
          seenSeq: session.seq,
        });
      } else {
        const cur = this._getReadCursor(clientId, key);
        if (!cur || cur.brokerPid !== (b.pid ?? null)) {
          this._setReadCursor(clientId, key, {
            brokerPid: b.pid ?? null,
            seenLinesLogged: isFirstSync ? linesLogged : 0,
            seenSessionId: null,
            seenDeviceCount: null,
            seenSeq: null,
          });
        }
      }
    }

    const clientMap = this.clientReadState.get(clientId);
    if (clientMap) {
      for (const key of Array.from(clientMap.keys())) {
        if (!brokerByKey.has(key)) {
          clientMap.delete(key);
        }
      }
    }
  }

  _sweepIdleSessions() {
    const now = Date.now();
    for (const [key, session] of this.sessions.entries()) {
      const remaining = session.pruneExpiredClients(now);
      if (remaining === 0) {
        session.destroy();
        this.sessions.delete(key);
      }
    }
  }

  getAttachedTargetKeys() {
    const out = new Set();
    for (const [key, session] of this.sessions.entries()) {
      if (!session._closed && session.state !== 'stopped') {
        out.add(key);
      }
    }
    return out;
  }

  syncActiveBrokers(activeBrokers) {
    if (!Array.isArray(activeBrokers)) return;
    const byKey = new Map();
    for (const b of activeBrokers) {
      if (b?.target_key) byKey.set(b.target_key, b);
    }
    for (const [key, session] of this.sessions.entries()) {
      if (session._closed || session.state === 'stopped') continue;
      const latest = byKey.get(key);
      if (latest) {
        session.applyBrokerInfo(latest);
      }
    }
  }

  touchClientPresence(clientId) {
    if (!clientId) return;
    const now = Date.now();
    for (const session of this.sessions.values()) {
      session.refreshClientTimestamp(clientId, now);
    }
  }

  getClientTargetStatus(targetKey, clientId = null, activeBroker = null) {
    const key = canonicalTargetKey(targetKey);
    const session = this.sessions.get(key);
    const hasLiveSession = Boolean(session && !session._closed && session.state !== 'stopped');
    const cursor = clientId ? this._getReadCursor(clientId, key) : null;
    const brokerDelta =
      activeBroker && cursor && cursor.brokerPid === (activeBroker.pid ?? null)
        ? Math.max(0, Number(activeBroker.lines_logged ?? 0) - cursor.seenLinesLogged)
        : 0;

    if (hasLiveSession && clientId) {
      const meta = session.getClientMeta(clientId);
      if (meta) {
        return {
          ...meta,
          unreadCount: meta.activeView ? 0 : meta.unreadCount,
        };
      }
    }
    if (!clientId && hasLiveSession) {
      return {
        attached: session.clients.size > 0,
        pinned: session.isPinnedByAny(),
        unreadCount: 0,
      };
    }
    return {
      attached: false,
      pinned: false,
      unreadCount: activeBroker ? brokerDelta : 0,
    };
  }

  /**
   * Detach a specific `clientId` from all targets EXCEPT `keepTargetKey` (if provided).
   * When `keepPinned` is true, pinned sessions remain connected in the background with `activeView: false`.
   */
  detachClientEverywhere(clientId, keepTargetKey = null, { keepPinned = false } = {}) {
    if (!clientId) return;
    const now = Date.now();
    for (const [key, session] of this.sessions.entries()) {
      if (keepTargetKey && key === keepTargetKey) continue;
      const entry = session.clients.get(clientId);
      if (!entry) continue;
      if (keepPinned && entry.pinned) {
        if (entry.activeView) {
          entry.activeView = false;
          entry.seenDeviceCount = session.deviceLineCount;
        }
        entry.lastSeenMs = now;
        continue;
      }
      const rem = session.removeClient(clientId);
      if (rem === 0) {
        session.destroy();
        this.sessions.delete(key);
      }
    }
  }

  async detachClient(targetKey, clientId) {
    const key = canonicalTargetKey(targetKey);
    const session = this.sessions.get(key);
    if (!session) return { detached: true };
    if (clientId) {
      const entry = session.clients.get(clientId);
      if (entry?.activeView) {
        const exactLines = await this._queryBrokerLinesLogged(session.brokerInfo);
        this._setReadCursor(clientId, key, {
          brokerPid: session.brokerInfo?.pid ?? null,
          seenLinesLogged: exactLines,
          seenSessionId: null,
          seenDeviceCount: null,
          seenSeq: null,
        });
      }
      const rem = session.removeClient(clientId);
      if (rem === 0) {
        session.destroy();
        this.sessions.delete(key);
      }
    } else {
      session.destroy();
      this.sessions.delete(key);
    }
    return { detached: true };
  }

  /**
   * Ensure broker (if needed) and attach `clientId` to a live `StreamSession`.
   */
  async connect({ portUrl, targetKey, baud = DEFAULT_BAUD, clientId, spawnIfMissing = true }) {
    const key = canonicalTargetKey(targetKey || portUrl);
    if (!key) throw new Error('Missing targetKey or portUrl');
    const cid = clientId || 'default';
    this.knownClients.add(cid);

    // Snapshot read cursors on any activeView tabs being left before detaching unpinned ones
    if (clientId) {
      this.touchClientPresence(clientId);
      for (const [otherKey, otherSess] of this.sessions.entries()) {
        if (otherKey === key) continue;
        const otherEntry = otherSess.clients.get(cid);
        if (!otherEntry?.activeView) continue;
        if (otherEntry.pinned) {
          const exactLines = await this._queryBrokerLinesLogged(otherSess.brokerInfo);
          this._setReadCursor(cid, otherKey, {
            brokerPid: otherSess.brokerInfo?.pid ?? null,
            seenLinesLogged: exactLines,
            seenSessionId: otherSess.sessionId,
            seenDeviceCount: otherSess.deviceLineCount,
            seenSeq: otherSess.seq,
          });
        } else {
          const exactLines = await this._queryBrokerLinesLogged(otherSess.brokerInfo);
          this._setReadCursor(cid, otherKey, {
            brokerPid: otherSess.brokerInfo?.pid ?? null,
            seenLinesLogged: exactLines,
            seenSessionId: null,
            seenDeviceCount: null,
            seenSeq: null,
          });
        }
      }
      this.detachClientEverywhere(clientId, key, { keepPinned: true });
    }

    let broker = await findActiveBroker(key);
    if (!broker && spawnIfMissing) {
      broker = await ensureBroker({ portUrl: portUrl || key, baud });
    }
    if (!broker) {
      throw new Error(`No active serial monitor broker for '${key}'`);
    }

    let session = this.sessions.get(key);
    if (session && (session._closed || session.state === 'stopped')) {
      session.destroy();
      this.sessions.delete(key);
      session = null;
    }

    const reusingLiveSession = Boolean(session);
    const prevCursor = this._getReadCursor(cid, key);
    const prevEntry = reusingLiveSession ? session.clients.get(cid) : null;
    const brokerLines = Number(broker.lines_logged ?? 0);
    const brkUnread =
      prevCursor && prevCursor.brokerPid === (broker.pid ?? null)
        ? Math.max(0, brokerLines - prevCursor.seenLinesLogged)
        : 0;
    let unreadCount = 0;
    if (reusingLiveSession && prevEntry && !prevEntry.activeView) {
      unreadCount = Math.max(0, session.deviceLineCount - prevEntry.seenDeviceCount);
    } else if (!reusingLiveSession) {
      unreadCount = brkUnread;
    }
    const prevSeenSeq =
      reusingLiveSession && prevCursor?.seenSessionId === session.sessionId ? prevCursor.seenSeq : null;

    if (!session) {
      session = new StreamSession({
        targetKey: key,
        portUrl: broker.port_url || portUrl || key,
        baud: broker.baud || baud,
      });
      session.brokerInfo = broker;
      this.sessions.set(key, session);
      session.touchClient(cid, { activeView: true, markRead: true });
      await session.start({ spawnIfMissing: false });
    } else {
      session.brokerInfo = broker;
      session.touchClient(cid, { activeView: true, markRead: true });
      session.scheduleStatusRefresh(10);
    }

    await this._settleInitialTailReplay(session, !reusingLiveSession && brokerLines > 0);
    const unreadStartSeq = this._findUnreadStartSeq(
      session.lines,
      unreadCount,
      reusingLiveSession ? prevSeenSeq : null
    );

    session.touchClient(cid, { activeView: true, markRead: true });
    this._setReadCursor(cid, key, {
      brokerPid: broker.pid ?? null,
      seenLinesLogged: brokerLines,
      seenSessionId: session.sessionId,
      seenDeviceCount: session.deviceLineCount,
      seenSeq: session.seq,
    });

    return {
      ...session.getSnapshot(0),
      unreadCount,
      unreadStartSeq,
    };
  }

  /**
   * Pin or unpin a target session for `clientId`.
   * Pinned sessions remain connected in the background across tab switches and track unread device lines.
   */
  async setPin({ portUrl, targetKey, baud = DEFAULT_BAUD, clientId, pinned, activeView = false, spawnIfMissing = true }) {
    const key = canonicalTargetKey(targetKey || portUrl);
    if (!key) throw new Error('Missing targetKey or portUrl');
    const cid = clientId || 'default';
    this.knownClients.add(cid);

    this.touchClientPresence(cid);

    if (!pinned) {
      const session = this.sessions.get(key);
      if (!session || session._closed) {
        return { targetKey: key, pinned: false, attached: false, snapshot: null };
      }
      const entry = session.clients.get(cid);
      if (!entry) {
        return { targetKey: key, pinned: false, attached: false, snapshot: null };
      }
      entry.pinned = false;
      if (!entry.activeView) {
        // Preserve accumulated unread count when handing off from StreamSession to broker.lines_logged
        const currentUnread = Math.max(0, session.deviceLineCount - entry.seenDeviceCount);
        const exactLines = await this._queryBrokerLinesLogged(session.brokerInfo);
        this._setReadCursor(cid, key, {
          brokerPid: session.brokerInfo?.pid ?? null,
          seenLinesLogged: Math.max(0, exactLines - currentUnread),
          seenSessionId: null,
          seenDeviceCount: null,
          seenSeq: null,
        });
        const rem = session.removeClient(cid);
        if (rem === 0) {
          session.destroy();
          this.sessions.delete(key);
        }
        return { targetKey: key, pinned: false, attached: false, snapshot: null };
      }
      return { targetKey: key, pinned: false, attached: true, snapshot: null };
    }

    if (activeView) {
      for (const [otherKey, otherSess] of this.sessions.entries()) {
        if (otherKey === key) continue;
        const otherEntry = otherSess.clients.get(cid);
        if (!otherEntry?.activeView) continue;
        if (otherEntry.pinned) {
          const exactLines = await this._queryBrokerLinesLogged(otherSess.brokerInfo);
          this._setReadCursor(cid, otherKey, {
            brokerPid: otherSess.brokerInfo?.pid ?? null,
            seenLinesLogged: exactLines,
            seenSessionId: otherSess.sessionId,
            seenDeviceCount: otherSess.deviceLineCount,
            seenSeq: otherSess.seq,
          });
        } else {
          const exactLines = await this._queryBrokerLinesLogged(otherSess.brokerInfo);
          this._setReadCursor(cid, otherKey, {
            brokerPid: otherSess.brokerInfo?.pid ?? null,
            seenLinesLogged: exactLines,
            seenSessionId: null,
            seenDeviceCount: null,
            seenSeq: null,
          });
        }
      }
      this.detachClientEverywhere(cid, key, { keepPinned: true });
    }

    let broker = await findActiveBroker(key);
    if (broker && (broker.unresponsive || broker.state === 'unresponsive')) {
      throw new Error(`Broker for '${key}' is unresponsive; click Stop to terminate and clean up`);
    }
    if (!broker && spawnIfMissing) {
      broker = await ensureBroker({ portUrl: portUrl || key, baud });
    }
    if (!broker) {
      throw new Error(`No active serial monitor broker for '${key}'`);
    }

    let session = this.sessions.get(key);
    if (session && (session._closed || session.state === 'stopped')) {
      session.destroy();
      this.sessions.delete(key);
      session = null;
    }

    const reusingLiveSession = Boolean(session);
    const prevCursor = this._getReadCursor(cid, key);
    const brokerLines = Number(broker.lines_logged ?? 0);
    const existingEntry = reusingLiveSession ? session.clients.get(cid) : null;
    const brkUnread =
      prevCursor && prevCursor.brokerPid === (broker.pid ?? null)
        ? Math.max(0, brokerLines - prevCursor.seenLinesLogged)
        : 0;
    let unreadCount = 0;
    if (activeView) {
      if (reusingLiveSession && existingEntry && !existingEntry.activeView) {
        unreadCount = Math.max(0, session.deviceLineCount - existingEntry.seenDeviceCount);
      } else if (!reusingLiveSession) {
        unreadCount = brkUnread;
      }
    }
    const prevSeenSeq =
      reusingLiveSession && prevCursor?.seenSessionId === session.sessionId ? prevCursor.seenSeq : null;

    if (!session) {
      session = new StreamSession({
        targetKey: key,
        portUrl: broker.port_url || portUrl || key,
        baud: broker.baud || baud,
      });
      session.brokerInfo = broker;
      this.sessions.set(key, session);
      session.touchClient(cid, { pinned: true, activeView: Boolean(activeView), markRead: true });
      await session.start({ spawnIfMissing: false });
    } else {
      session.brokerInfo = broker;
      const existingActive = Boolean(existingEntry?.activeView);
      session.touchClient(cid, { pinned: true, activeView: Boolean(activeView) || existingActive, markRead: true });
      session.scheduleStatusRefresh(10);
    }

    if (activeView) {
      await this._settleInitialTailReplay(session, !reusingLiveSession && brokerLines > 0);
      const unreadStartSeq = this._findUnreadStartSeq(
        session.lines,
        unreadCount,
        reusingLiveSession ? prevSeenSeq : null
      );
      session.touchClient(cid, { markRead: true });
      this._setReadCursor(cid, key, {
        brokerPid: broker.pid ?? null,
        seenLinesLogged: brokerLines,
        seenSessionId: session.sessionId,
        seenDeviceCount: session.deviceLineCount,
        seenSeq: session.seq,
      });
      return {
        targetKey: key,
        pinned: true,
        attached: true,
        snapshot: {
          ...session.getSnapshot(0),
          unreadCount,
          unreadStartSeq,
        },
      };
    }

    await this._settleInitialTailReplay(session, !reusingLiveSession && brokerLines > 0);
    if (!reusingLiveSession) {
      const ent = session.clients.get(cid);
      if (ent) {
        ent.seenDeviceCount = Math.max(0, session.deviceLineCount - brkUnread);
      }
      const firstUnreadSeq =
        brkUnread > 0 ? this._findUnreadStartSeq(session.lines, brkUnread, null) : null;
      const preservedSeenSeq =
        brkUnread === 0 ? session.seq : firstUnreadSeq !== null ? firstUnreadSeq - 1 : session.seq;
      this._setReadCursor(cid, key, {
        brokerPid: broker.pid ?? null,
        seenLinesLogged: Math.max(0, brokerLines - brkUnread),
        seenSessionId: session.sessionId,
        seenDeviceCount: ent ? ent.seenDeviceCount : session.deviceLineCount,
        seenSeq: preservedSeenSeq,
      });
    }

    return {
      targetKey: key,
      pinned: true,
      attached: true,
      snapshot: null,
    };
  }

  async poll({ targetKey, clientId, sinceSeq = 0, sinceStateSeq = 0, waitMs = 10_000 }) {
    const key = canonicalTargetKey(targetKey);
    const cid = clientId || 'default';
    this.touchClientPresence(cid);
    const session = this.sessions.get(key);
    if (!session || session._closed) {
      const liveBroker = await findActiveBroker(key);
      return {
        sessionId: null,
        targetKey: key,
        streamState: 'detached',
        stateSeq: 0,
        seq: 0,
        truncated: false,
        lastError: null,
        broker: liveBroker,
        lines: [],
      };
    }

    session.touchClient(cid, { activeView: true, markRead: true });
    return session.waitForUpdate({
      sinceSeq: Number(sinceSeq) || 0,
      sinceStateSeq: Number(sinceStateSeq) || 0,
      waitMs: Number(waitMs) || 10_000,
    });
  }

  async executeAction(targetKey, action, params = {}) {
    const key = canonicalTargetKey(targetKey);
    const broker = await findActiveBroker(key);
    if (!broker) {
      if (action === 'stop') {
        const sess = this.sessions.get(key);
        if (sess) {
          sess.destroy();
          this.sessions.delete(key);
        }
        return { ok: true, state: 'stopped' };
      }
      throw new Error(`No active serial monitor broker running for ${key}`);
    }

    const ctrlHost = broker.ctrl_host;
    const ctrlPort = Number(broker.ctrl_port);
    const session = this.sessions.get(key);

    if (action === 'stop') {
      if (session) {
        session.markIntentionalStop();
      }
      let resp = null;
      const isUnresponsive = Boolean(broker.unresponsive || broker.state === 'unresponsive');
      if (!isUnresponsive) {
        try {
          resp = await sendCtrlRequest(ctrlHost, ctrlPort, { cmd: 'stop' }, 1500);
        } catch {
          resp = null;
        }
      }
      if (!resp?.ok) {
        const { pythonExe, scriptPath } = resolveBrokerPaths({ probePython: true });
        try {
          await new Promise((resolveStop, rejectStop) => {
            execFile(
              pythonExe,
              [scriptPath, 'stop', '--port', key],
              { windowsHide: true, timeout: 10_000, env: buildCliChildEnv() },
              (err, stdout, stderr) => {
                if (err) {
                  const detail = (stderr || stdout || err.message || '').toString().trim();
                  rejectStop(new Error(`Failed to stop unresponsive serial broker: ${detail}`));
                  return;
                }
                resolveStop();
              }
            );
          });
          resp = { ok: true, state: 'stopped', fallback: true };
        } catch (err) {
          const stillActive = await findActiveBroker(key);
          if (!stillActive) {
            resp = { ok: true, state: 'stopped', fallback: true };
          } else {
            throw err;
          }
        }
      }
      if (session) {
        session.destroy();
        this.sessions.delete(key);
      }
      return resp;
    }

    if (broker.unresponsive || broker.state === 'unresponsive') {
      throw new Error(`Broker for '${key}' is unresponsive; click Stop to terminate and clean up`);
    }

    if (action === 'reboot') {
      const resp = await sendCtrlRequest(ctrlHost, ctrlPort, { cmd: 'reboot', capture: 0 }, 8000);
      if (!resp?.ok) {
        throw new Error(resp?.error || 'Hardware RTS reboot failed');
      }
      session?.scheduleStatusRefresh(50);
      return resp;
    }

    if (action === 'mark') {
      const label = String(params.label || 'checkpoint').trim().slice(0, 80) || 'checkpoint';
      const resp = await sendCtrlRequest(ctrlHost, ctrlPort, { cmd: 'mark', label }, 5000);
      if (!resp?.ok) {
        throw new Error(resp?.error || 'Failed to insert log mark');
      }
      session?.scheduleStatusRefresh(50);
      return resp;
    }

    if (action === 'pause') {
      const timeout = Number(params.timeout) > 0 ? Number(params.timeout) : 300;
      const resp = await sendCtrlRequest(
        ctrlHost,
        ctrlPort,
        { cmd: 'pause', timeout, reason: 'serial-ui' },
        5000
      );
      if (!resp?.ok) {
        throw new Error(resp?.error || 'Failed to pause serial monitor');
      }
      session?.scheduleStatusRefresh(50);
      return resp;
    }

    if (action === 'resume') {
      const resp = await sendCtrlRequest(
        ctrlHost,
        ctrlPort,
        { cmd: 'resume', reason: 'serial-ui', reset: Boolean(params.reset) },
        5000
      );
      if (!resp?.ok) {
        throw new Error(resp?.error || 'Failed to resume serial monitor');
      }
      session?.scheduleStatusRefresh(50);
      return resp;
    }

    throw new Error(`Unsupported broker action '${action}'`);
  }

  closeAll() {
    clearInterval(this._sweepTimer);
    for (const session of this.sessions.values()) {
      session.destroy();
    }
    this.sessions.clear();
  }
}
