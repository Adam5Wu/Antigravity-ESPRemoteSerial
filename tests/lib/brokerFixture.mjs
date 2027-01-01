import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeTargetInput } from '../../sidecars/monitor/targets.mjs';

process.env.PYTHONDONTWRITEBYTECODE = '1';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(__dirname, '..', '..');
export const TOOLS_DIR = join(REPO_ROOT, 'tools');
export const SERIAL_MONITOR_PY = join(TOOLS_DIR, 'serial_monitor.py');

export const PY_FILETIME_SNIPPET =
  'from _serial_monitor.win32_proc import get_process_start_filetime_utc';

export function createTempEnv(prefix = 'smon_test_') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const appData = join(root, 'app_data');
  mkdirSync(appData, { recursive: true });
  return { root, appData };
}

export function queryPidFiletime(py, pid) {
  const code = [
    'import sys',
    'sys.path.insert(0, sys.argv[1])',
    PY_FILETIME_SNIPPET,
    'print(get_process_start_filetime_utc(int(sys.argv[2])))',
  ].join('\n');
  return execFileSync(py, ['-B', '-c', code, TOOLS_DIR, String(pid)], {
    windowsHide: true,
    encoding: 'utf-8',
  }).trim();
}

export function createFakeStreamManager({
  mockData = null,
  sessionIdPrefix = 'sess-browser-1',
  defaultLogFile = 'C:\\Temp\\esp-test.log',
  initialLogStorage = 'ramdisk',
  initialBaud = 74880,
  initialState = 'streaming',
  autoSeedBootLine = true,
  handleActions = true,
} = {}) {
  let seq = 0;
  let stateSeq = 1;
  let sessionId = sessionIdPrefix;
  let brokerState = initialState;
  let brokerBaud = initialBaud;
  let logStorage = initialLogStorage;
  let leaseHolder = null;
  let attachedKey = null;
  let lines = [];
  const pinnedKeys = new Set();
  const unreadCounts = new Map();
  const actions = [];
  const waiters = new Set();
  const brokerMap = new Map();
  let mockSelectedKey = null;
  let mockUnreadDivider = null;

  if (mockData) {
    lines = Array.isArray(mockData.lines) ? mockData.lines.map((l) => ({ ...l })) : [];
    seq = lines.length > 0 ? lines[lines.length - 1].seq : 0;
    mockSelectedKey = mockData.selectedTargetKey ? normalizeTargetInput({ portUrl: mockData.selectedTargetKey }).targetKey : null;
    if (mockData.unreadDivider && Number(mockData.unreadDivider.count) > 0) {
      mockUnreadDivider = {
        count: Math.floor(Number(mockData.unreadDivider.count)),
        startSeq: mockData.unreadDivider.startSeq != null ? Number(mockData.unreadDivider.startSeq) : null,
      };
    }
    for (const t of mockData.targets || []) {
      const norm = normalizeTargetInput(t);
      if (t.pinned) {
        pinnedKeys.add(norm.targetKey);
      }
      if (t.active && Number(t.unreadCount) > 0) {
        unreadCounts.set(norm.targetKey, Math.floor(Number(t.unreadCount)));
      }
      if (!t.active || !t.broker) continue;
      const b = t.broker;
      brokerMap.set(norm.targetKey, {
        pid: b.pid,
        state: b.state,
        unresponsive: b.state === 'unresponsive',
        baud: b.baud,
        watcherCount: b.watcherCount,
        watchers: Array.from({ length: b.watcherCount || 0 }, (_, idx) => ({
          pid: 20000 + idx,
          label: idx === 0 ? 'UI' : 'pio-agent',
        })),
        leaseHolder: null,
        linesLogged: lines.length,
        bytesRx: b.bytesRx,
        logFile: b.logFile,
        logStorage: b.logStorage,
      });
    }
  }

  const notify = () => {
    stateSeq += 1;
    for (const wake of [...waiters]) {
      waiters.delete(wake);
      wake();
    }
  };

  const makeBroker = () => ({
    pid: 4242,
    state: brokerState,
    unresponsive: brokerState === 'unresponsive',
    baud: brokerBaud,
    watcherCount: attachedKey ? 1 : 0,
    watchers: attachedKey ? [{ pid: process.pid, label: 'UI' }] : [],
    leaseHolder,
    linesLogged: lines.length,
    bytesRx: lines.reduce((sum, l) => sum + (l.text?.length || 0), 0),
    logFile: defaultLogFile,
    logStorage,
  });

  const makeSnapshot = (targetKey, sinceSeq = 0) => ({
    targetKey,
    sessionId: mockData ? `sess-screenshot-${targetKey}` : sessionId,
    streamState: mockData ? 'attached' : (brokerState === 'stopped' ? 'stopped' : 'attached'),
    seq,
    stateSeq,
    truncated: false,
    broker: mockData ? (brokerMap.get(targetKey) || null) : (brokerState === 'stopped' ? null : makeBroker()),
    lines: lines.filter((l) => l.seq > sinceSeq),
  });

  return {
    actions,
    pinnedKeys,
    unreadCounts,
    getBrokerSummary() {
      return {
        state: brokerState,
        baud: brokerBaud,
        watcher_count: attachedKey ? 1 : 0,
        lines_logged: lines.length,
        bytes_rx: lines.reduce((sum, l) => sum + (l.text?.length || 0), 0),
        log_file: defaultLogFile,
        log_storage: logStorage,
        lease_holder: leaseHolder,
      };
    },
    setUnreadCount(key, count) {
      unreadCounts.set(key, count);
      notify();
    },
    pushLine(text, kind = 'device') {
      seq += 1;
      lines.push({ seq, ts: '07:00:01.000', kind, text });
      notify();
    },
    setBrokerState(nextState, nextStorage = logStorage, nextLeaseHolder = null) {
      brokerState = nextState;
      logStorage = nextStorage;
      leaseHolder = nextLeaseHolder;
      notify();
    },
    touchClientPresence() {},
    syncActiveBrokers() {},
    syncClientReadBaselines() {},
    getAttachedTargetKeys() {
      return new Set(attachedKey ? [attachedKey] : []);
    },
    getClientTargetStatus(key) {
      return {
        attached: key === attachedKey,
        pinned: pinnedKeys.has(key),
        unreadCount: unreadCounts.get(key) || 0,
      };
    },
    async connect({ targetKey, baud }) {
      if (mockData) {
        attachedKey = targetKey;
        notify();
        const divider = targetKey === mockSelectedKey && mockUnreadDivider ? mockUnreadDivider : null;
        return {
          ...makeSnapshot(targetKey, 0),
          unreadCount: divider ? divider.count : 0,
          ...(divider && divider.startSeq != null ? { unreadStartSeq: divider.startSeq } : {}),
        };
      }
      const prevUnread = unreadCounts.get(targetKey) || 0;
      unreadCounts.set(targetKey, 0);
      attachedKey = targetKey;
      brokerState = 'streaming';
      if (baud) brokerBaud = Number(baud);
      sessionId = `sess-${targetKey}`;
      if (lines.length === 0 && autoSeedBootLine) {
        seq = 1;
        lines = [{ seq: 1, ts: '07:00:00.100', kind: 'device', text: 'I (100) boot: ESP8266 starting' }];
      }
      notify();
      return { ...makeSnapshot(targetKey, 0), unreadCount: prevUnread };
    },
    async setPin({ targetKey, pinned }) {
      if (!mockData) {
        if (pinned) pinnedKeys.add(targetKey);
        else pinnedKeys.delete(targetKey);
        notify();
      }
      return {
        pinned: Boolean(pinned),
        attached: targetKey === attachedKey,
        snapshot: targetKey === attachedKey ? makeSnapshot(targetKey, 0) : null,
      };
    },
    async detachClient(targetKey) {
      if (attachedKey === targetKey) attachedKey = null;
      notify();
    },
    markClientSeen() {},
    async snapshotActiveViewCursors() {},
    detachClientEverywhere() {
      attachedKey = null;
      notify();
    },
    async poll({ targetKey, sinceSeq = 0, sinceStateSeq = 0, waitMs = 1000 }) {
      if (sinceSeq >= seq && sinceStateSeq >= stateSeq && waitMs > 0) {
        await new Promise((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            waiters.delete(finish);
            resolve();
          }, Math.min(waitMs, 1500));
          waiters.add(finish);
        });
      }
      return makeSnapshot(targetKey, sinceSeq);
    },
    async executeAction(targetKey, action, data) {
      actions.push({ targetKey, action, label: data?.label || '' });
      if (handleActions && !mockData) {
        if (action === 'pause') brokerState = 'paused';
        else if (action === 'resume') brokerState = 'streaming';
        else if (action === 'stop') {
          brokerState = 'stopped';
          attachedKey = null;
        } else if (action === 'mark') {
          seq += 1;
          lines.push({ seq, ts: '07:00:02.000', kind: 'mark', text: `MARK: ${data?.label || 'checkpoint'}` });
        } else if (action === 'reboot') {
          seq += 1;
          lines.push({ seq, ts: '07:00:03.000', kind: 'device', text: 'I (12) boot: RTS reboot ready' });
        }
        notify();
      }
      return { ok: true, action };
    },
    closeAll() {
      for (const wake of [...waiters]) {
        waiters.delete(wake);
        wake();
      }
    },
  };
}

export async function startMockBrokerServers({
  runtimeDir,
  mockData = null,
  brokers = null,
  writeOnStart = true,
} = {}) {
  const specs = [];
  if (Array.isArray(brokers)) {
    specs.push(...brokers);
  } else if (mockData) {
    const lineCount = Array.isArray(mockData.lines) ? mockData.lines.length : 0;
    let idx = 0;
    for (const t of mockData.targets || []) {
      if (!t.active || !t.broker) continue;
      const norm = normalizeTargetInput(t);
      const b = t.broker;
      specs.push({
        stateFileName: `mon_mock_${idx}.json`,
        pid: b.pid,
        targetKey: norm.targetKey,
        portUrl: norm.portUrl,
        getPayload: () => ({
          ok: true,
          pid: b.pid,
          target_key: norm.targetKey,
          port_url: norm.portUrl,
          state: b.state,
          baud: b.baud,
          watcher_count: b.watcherCount,
          watchers: Array.from({ length: b.watcherCount || 0 }, (_, wi) => ({
            pid: 20000 + wi,
            label: wi === 0 ? 'UI' : 'pio-agent',
          })),
          lines_logged: lineCount,
          bytes_rx: b.bytesRx,
          log_file: b.logFile,
          log_storage: b.logStorage,
        }),
      });
      idx += 1;
    }
  }

  const servers = [];
  const sockets = new Set();
  const stateEntries = [];

  for (const spec of specs) {
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('\n')) {
          socket.end(`${JSON.stringify(spec.getPayload())}\n`);
        }
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const ctrlPort = server.address().port;
    servers.push(server);
    stateEntries.push({
      statePath: join(runtimeDir, spec.stateFileName),
      stateData: {
        pid: spec.pid,
        ctrl_host: '127.0.0.1',
        ctrl_port: ctrlPort,
        target_key: spec.targetKey,
        port_url: spec.portUrl,
      },
    });
  }

  const writeStateFiles = () => {
    for (const entry of stateEntries) {
      writeFileSync(entry.statePath, JSON.stringify(entry.stateData), 'utf8');
    }
  };

  if (writeOnStart) {
    writeStateFiles();
  }

  return {
    stateFiles: stateEntries.map((e) => e.statePath),
    writeStateFiles,
    async close() {
      for (const sock of sockets) {
        sock.destroy();
      }
      await Promise.all(servers.map((srv) => new Promise((resolve) => srv.close(() => resolve()))));
    },
  };
}

export async function spawnStallingBrokerHelper({
  py,
  appData,
  runtimeDir,
  stateFileName,
  targetKey,
  portUrl,
  baud = 74880,
  logFile = '',
  logStorage = 'disk',
  timeoutMs = 5000,
}) {
  const statePath = join(runtimeDir, stateFileName);
  const helperScript = `
import json, os, socket, sys, time
sys.path.insert(0, sys.argv[1])
${PY_FILETIME_SNIPPET}
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.bind(("127.0.0.1", 0))
s.listen(4)
h, p = s.getsockname()
ft = get_process_start_filetime_utc(None)
data = {
    "pid": os.getpid(),
    "startFileTimeUtc": ft,
    "target_key": sys.argv[2],
    "port_url": sys.argv[3],
    "baud": int(sys.argv[6]),
    "ctrl_host": h,
    "ctrl_port": p,
    "log_storage": sys.argv[7],
}
if sys.argv[5]:
    data["log_file"] = sys.argv[5]
with open(sys.argv[4], "w", encoding="utf-8") as fh:
    json.dump(data, fh)
print("READY", flush=True)
while True:
    c, _ = s.accept()
    time.sleep(20)
`;

  const child = spawn(
    py,
    ['-B', '-c', helperScript, TOOLS_DIR, targetKey, portUrl, statePath, logFile, String(baud), logStorage],
    {
      env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  try {
    await new Promise((resolveReady, rejectReady) => {
      let buf = '';
      const timer = setTimeout(() => rejectReady(new Error('Helper start timeout')), timeoutMs);
      const onData = (d) => {
        buf += d.toString('utf-8');
        if (buf.includes('READY')) {
          clearTimeout(timer);
          child.stdout.off('data', onData);
          resolveReady();
        }
      };
      child.stdout.on('data', onData);
      child.once('exit', (code) => {
        clearTimeout(timer);
        rejectReady(new Error(`Helper exited prematurely (${code})`));
      });
    });
  } catch (err) {
    if (child.exitCode === null) child.kill();
    throw err;
  }

  return {
    child,
    statePath,
    stop() {
      if (child.exitCode === null) child.kill();
    },
  };
}
