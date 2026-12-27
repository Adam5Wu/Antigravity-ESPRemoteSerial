import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { registerOrderedTests } from '../shared/test/orderGuard.mjs';
import { ensureBroker, findActiveBroker } from '../sidecars/monitor/brokerIpc.mjs';
import { startSidecar } from '../sidecars/monitor/main.mjs';
import { getCiSidecarOverrides } from './helpers/mock_sidecar.mjs';
import { discoverPythonExecutable } from '../sidecars/monitor/paths.mjs';
import {
  BROKER_REPLAY_END_SENTINEL,
  BROKER_STATE_PREFIX,
  StreamSession,
} from '../sidecars/monitor/session.mjs';
import { BrokerStreamManager } from '../sidecars/monitor/streamManager.mjs';
import { canonicalTargetKey } from '../sidecars/monitor/targets.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');
const TOOLS_DIR = join(REPO_ROOT, 'tools');
const SERIAL_MONITOR_PY = join(TOOLS_DIR, 'serial_monitor.py');

const PY_FILETIME_SNIPPET = `
try:
    from _serial_monitor.win32_proc import get_process_start_filetime_utc
except ImportError:
    from serial_monitor import get_process_start_filetime_utc
`.trim();

function queryPidFiletime(py, pid) {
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

function createTempEnv() {
  const root = mkdtempSync(join(tmpdir(), 'smon_mgr_test_'));
  const appData = join(root, 'app_data');
  mkdirSync(appData, { recursive: true });
  return { root, appData };
}

registerOrderedTests(
  test,
  [
    {
      name: 'StreamSession wakes waitForUpdate immediately on log_storage/log_file failover and returns shallow copy in getSnapshot',
      fn: async () => {
  const sess = new StreamSession({
    targetKey: 'rfc2217://127.0.0.1:3030',
    portUrl: 'rfc2217://127.0.0.1:3030?ign_set_control',
    baud: 74880,
  });
  sess.state = 'attached';
  sess.applyBrokerInfo({
    pid: 1001,
    state: 'streaming',
    baud: 74880,
    watcher_count: 1,
    log_storage: 'ramdisk',
    log_file: 'R:\\plugins\\serial-monitor\\logs\\a.log',
  });
  sess._pushLine({ seq: ++sess.seq, fullTs: '', ts: '00:00:00.000', kind: 'device', text: 'boot' });
  const snap0 = sess.getSnapshot(0);
  assert.notEqual(snap0.lines, sess.lines, 'getSnapshot(0) must return a shallow copy');
  assert.equal(snap0.lines.length, 1);

  const baseStateSeq = sess.stateSeq;
  const waiter = sess.waitForUpdate({ sinceSeq: sess.seq, sinceStateSeq: baseStateSeq, waitMs: 5000 });
  setTimeout(() => {
    sess.applyBrokerInfo({
      pid: 1001,
      state: 'streaming',
      baud: 74880,
      watcher_count: 1,
      log_storage: 'disk',
      log_file: 'C:\\data\\logs\\a.log',
    });
  }, 40);

  const snap = await waiter;
  assert.ok(snap.stateSeq > baseStateSeq);
  assert.equal(snap.broker.logStorage, 'disk');
  assert.equal(snap.broker.logFile, 'C:\\data\\logs\\a.log');
  sess.destroy();
      },
    },
    {
      name: 'BrokerStreamManager executeAction: table-driven actions (reboot/mark/pause/resume/unsupported), unresponsive rejection, and stop fallback',
      fn: async () => {
  const { root, appData } = createTempEnv();
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevScript = process.env.SERIAL_MONITOR_SCRIPT;
  const py = await discoverPythonExecutable();

  const portUrl = 'rfc2217://127.0.0.1:54324?ign_set_control';
  const key = canonicalTargetKey(portUrl);
  const runtimeDir = join(appData, 'sidecar_data', 'serial-monitor', 'monitor', 'data', 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  const statePath = join(runtimeDir, 'mon_deadbeef00000004.json');

  const helperScript = `
import json, os, socket, sys, time
sys.path.insert(0, sys.argv[1])
${PY_FILETIME_SNIPPET}
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.bind(("127.0.0.1", 0))
s.listen(4)
h, p = s.getsockname()
ft = get_process_start_filetime_utc(None)
with open(sys.argv[4], "w", encoding="utf-8") as fh:
    json.dump({
        "pid": os.getpid(),
        "startFileTimeUtc": ft,
        "target_key": sys.argv[2],
        "port_url": sys.argv[3],
        "baud": 74880,
        "ctrl_host": h,
        "ctrl_port": p,
        "log_storage": "disk",
    }, fh)
print("READY", flush=True)
while True:
    c, _ = s.accept()
    time.sleep(20)
`;

  const child = spawn(py, ['-c', helperScript, TOOLS_DIR, key, portUrl, statePath], {
    env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // Responsive mock control server for table-driven actions
  const receivedCmds = [];
  const ctrlSockets = new Set();
  const ctrlSrv = net.createServer((sock) => {
    ctrlSockets.add(sock);
    sock.on('close', () => ctrlSockets.delete(sock));
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf-8');
      const idx = buf.indexOf('\n');
      if (idx !== -1) {
        const req = JSON.parse(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
        receivedCmds.push(req);
        if (req.cmd === 'ping') {
          sock.end(JSON.stringify({ ok: true, state: 'streaming', lines_logged: 0, bytes_rx: 0, watcher_count: 0, watchers: [] }) + '\n');
        } else {
          sock.end(JSON.stringify({ ok: true, echoed: req.cmd }) + '\n');
        }
      }
    });
    sock.on('error', () => {});
  });
  await new Promise((r) => ctrlSrv.listen(0, '127.0.0.1', r));
  const ctrlPort = ctrlSrv.address().port;

  const mgr = new BrokerStreamManager();

  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

    // 1. Table-driven actions on a responsive broker
    const liveKey = 'rfc2217://127.0.0.1:54325';
    const liveMon = join(runtimeDir, 'mon_ctrl_table.json');
    const myFt = queryPidFiletime(py, process.pid);
    writeFileSync(
      liveMon,
      JSON.stringify({
        pid: process.pid,
        startFileTimeUtc: myFt,
        target_key: liveKey,
        port_url: `${liveKey}?ign_set_control`,
        baud: 74880,
        ctrl_host: '127.0.0.1',
        ctrl_port: ctrlPort,
        log_storage: 'disk',
      }),
      'utf-8'
    );

    assert.equal((await mgr.executeAction(liveKey, 'reboot')).echoed, 'reboot');
    assert.equal((await mgr.executeAction(liveKey, 'mark', { label: 'cp1' })).echoed, 'mark');
    assert.equal((await mgr.executeAction(liveKey, 'pause', { timeout: 60 })).echoed, 'pause');
    assert.equal((await mgr.executeAction(liveKey, 'resume', { reset: true })).echoed, 'resume');
    await assert.rejects(() => mgr.executeAction(liveKey, 'bogus'), /Unsupported broker action/);
    const nonPing = receivedCmds.filter((c) => c.cmd !== 'ping');
    assert.deepEqual(nonPing.map((c) => c.cmd), ['reboot', 'mark', 'pause', 'resume']);
    assert.equal(nonPing[1].label, 'cp1');
    assert.equal(nonPing[2].timeout, 60);
    assert.equal(nonPing[3].reset, true);

    // 2. Unresponsive broker rejects non-stop actions and tests stop fallback
    await new Promise((resolveReady, rejectReady) => {
      let buf = '';
      child.stdout.on('data', (d) => {
        buf += d.toString('utf-8');
        if (buf.includes('READY')) resolveReady();
      });
      child.on('exit', (code) => rejectReady(new Error(`Helper exited prematurely (${code})`)));
      setTimeout(() => rejectReady(new Error('Helper start timeout')), 5000);
    });

    await assert.rejects(() => mgr.executeAction(key, 'reboot'), /unresponsive/i);

    const failStillAliveScript = join(root, 'stop_fail_alive.py');
    writeFileSync(failStillAliveScript, 'import sys\nsys.stderr.write("still alive error\\n")\nsys.exit(1)\n', 'utf-8');
    process.env.SERIAL_MONITOR_SCRIPT = failStillAliveScript;
    await assert.rejects(() => mgr.executeAction(key, 'stop'), /Failed to stop unresponsive serial broker/);

    const raceExitedScript = join(root, 'stop_race_exited.py');
    writeFileSync(
      raceExitedScript,
      `import os, sys\ntry:\n    os.remove(${JSON.stringify(statePath)})\nexcept OSError:\n    pass\nsys.stderr.write("No active serial monitor broker found\\n")\nsys.exit(1)\n`,
      'utf-8'
    );
    process.env.SERIAL_MONITOR_SCRIPT = raceExitedScript;
    const res = await mgr.executeAction(key, 'stop');
    assert.equal(res.ok, true);
    assert.equal(res.state, 'stopped');
    assert.equal(res.fallback, true);
  } finally {
    mgr.closeAll();
    if (child.exitCode === null) child.kill();
    for (const s of ctrlSockets) s.destroy();
    await new Promise((r) => ctrlSrv.close(r));
    if (prevScript === undefined) delete process.env.SERIAL_MONITOR_SCRIPT;
    else process.env.SERIAL_MONITOR_SCRIPT = prevScript;
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    if (prevExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
    rmSync(root, { recursive: true, force: true });
  }
      },
    },
    {
      name: 'BrokerStreamManager preserves pinned sessions across tab switches, tracks unread device lines, and detaches on hide',
      fn: async () => {
  const mgr = new BrokerStreamManager();
  const keyA = 'rfc2217://127.0.0.1:4101';
  const keyB = 'rfc2217://127.0.0.1:4102';
  const keyC = 'rfc2217://127.0.0.1:4103';
  const cid = 'ui_pin_test';

  function makeLiveSession(key) {
    const s = new StreamSession({ targetKey: key, portUrl: `${key}?ign_set_control`, baud: 74880 });
    s.state = 'attached';
    s.brokerInfo = { pid: 100, state: 'streaming', baud: 74880, watcher_count: 1 };
    mgr.sessions.set(key, s);
    return s;
  }

  try {
    const sA = makeLiveSession(keyA);
    const sB = makeLiveSession(keyB);
    const sC = makeLiveSession(keyC);

    sA.touchClient(cid, { pinned: true, activeView: true, markRead: true });
    sC.touchClient(cid, { pinned: false, activeView: true, markRead: true });

    mgr.detachClientEverywhere(cid, keyB, { keepPinned: true });
    sB.touchClient(cid, { activeView: true, markRead: true });

    assert.equal(mgr.sessions.has(keyA), true);
    assert.equal(mgr.sessions.has(keyC), false);
    assert.deepEqual(mgr.getClientTargetStatus(keyA, cid), {
      attached: true,
      pinned: true,
      activeView: false,
      unreadCount: 0,
    });

    mgr.syncClientReadBaselines(cid, [
      { target_key: keyC, pid: 300, lines_logged: 5 },
      { target_key: keyB, pid: 200, lines_logged: 1 },
    ]);
    assert.equal(
      mgr.getClientTargetStatus(keyC, cid, { target_key: keyC, pid: 300, lines_logged: 5 }).unreadCount,
      0
    );
    assert.equal(
      mgr.getClientTargetStatus(keyC, cid, { target_key: keyC, pid: 300, lines_logged: 12 }).unreadCount,
      7
    );
    mgr.syncClientReadBaselines(cid, [{ target_key: keyC, pid: 301, lines_logged: 4 }]);
    assert.equal(
      mgr.getClientTargetStatus(keyC, cid, { target_key: keyC, pid: 301, lines_logged: 4 }).unreadCount,
      4
    );

    sA._pushLine({ seq: ++sA.seq, fullTs: '', ts: '00:00:01.000', kind: 'meta', text: 'notice' });
    sA._pushLine({ seq: ++sA.seq, fullTs: '', ts: '00:00:01.100', kind: 'mark', text: 'checkpoint' });
    sA._pushLine({ seq: ++sA.seq, fullTs: '', ts: '00:00:01.200', kind: 'device', text: 'hello 1' });
    sA._pushLine({ seq: ++sA.seq, fullTs: '', ts: '00:00:01.300', kind: 'device', text: 'hello 2' });
    assert.equal(mgr.getClientTargetStatus(keyA, cid).unreadCount, 2);

    sA.brokerInfo = { pid: 100, state: 'streaming', baud: 74880, watcher_count: 1, lines_logged: 10 };
    const unpinHandoff = await mgr.setPin({ targetKey: keyA, clientId: cid, pinned: false, activeView: false });
    assert.equal(unpinHandoff.pinned, false);
    assert.equal(unpinHandoff.attached, false);
    assert.equal(
      mgr.getClientTargetStatus(keyA, cid, { target_key: keyA, pid: 100, lines_logged: 10 }).unreadCount,
      2
    );
    assert.equal(
      mgr.getClientTargetStatus(keyA, cid, { target_key: keyA, pid: 100, lines_logged: 13 }).unreadCount,
      5
    );

    const sampleLines = [
      { seq: 1, kind: 'device', text: 'old' },
      { seq: 2, kind: 'meta', text: 'meta' },
      { seq: 3, kind: 'device', text: 'new 1' },
      { seq: 4, kind: 'device', text: 'new 2' },
    ];
    assert.equal(mgr._findUnreadStartSeq(sampleLines, 2, null), 3);
    assert.equal(mgr._findUnreadStartSeq(sampleLines, 2, 1), 3);

    const sA3 = makeLiveSession(keyA);
    sA3.touchClient(cid, { pinned: true, activeView: false, markRead: true });

    sB._pushLine({ seq: ++sB.seq, fullTs: '', ts: '00:00:01.400', kind: 'device', text: 'active line' });
    assert.equal(mgr.getClientTargetStatus(keyB, cid).unreadCount, 0);

    sA3.clients.get(cid).lastSeenMs = Date.now() - 20_000;
    mgr.touchClientPresence(cid);
    mgr._sweepIdleSessions();
    assert.equal(mgr.sessions.has(keyA), true);

    sA3.clients.get(cid).lastSeenMs = Date.now() - 20_000;
    mgr._sweepIdleSessions();
    assert.equal(mgr.sessions.has(keyA), false);

    const sA2 = makeLiveSession(keyA);
    sA2.touchClient(cid, { pinned: true, activeView: false, markRead: true });
    sA2._pushLine({ seq: ++sA2.seq, fullTs: '', ts: '00:00:02.000', kind: 'device', text: 'bg line' });
    assert.equal(mgr.getClientTargetStatus(keyA, cid).unreadCount, 1);

    mgr.detachClientEverywhere(cid, keyA, { keepPinned: true });
    sA2.touchClient(cid, { activeView: true, markRead: true });
    assert.deepEqual(mgr.getClientTargetStatus(keyA, cid), {
      attached: true,
      pinned: true,
      activeView: true,
      unreadCount: 0,
    });

    const unpinActive = await mgr.setPin({ targetKey: keyA, clientId: cid, pinned: false, activeView: true });
    assert.equal(unpinActive.pinned, false);
    assert.equal(unpinActive.attached, true);
    assert.equal(mgr.sessions.has(keyA), true);

    sA2.touchClient(cid, { pinned: true, activeView: false, markRead: true });
    const unpinBg = await mgr.setPin({ targetKey: keyA, clientId: cid, pinned: false, activeView: false });
    assert.equal(unpinBg.pinned, false);
    assert.equal(unpinBg.attached, false);
    assert.equal(mgr.sessions.has(keyA), false);

    const sB2 = makeLiveSession(keyB);
    sB2.touchClient(cid, { pinned: true, activeView: false, markRead: true });
    mgr.detachClientEverywhere(cid, null, { keepPinned: false });
    assert.equal(mgr.sessions.has(keyB), false);
  } finally {
    mgr.closeAll();
  }
      },
    },
    {
      name: 'POST /api/pin validates input, preserves pin across /api/connect, and surfaces pinned/unreadCount on POST /api/targets',
      fn: async () => {
  const { root, appData } = createTempEnv();
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const py = await discoverPythonExecutable();

  const mockSockets = new Set();
  const trackMockSrv = (srv) =>
    srv.on('connection', (sock) => {
      mockSockets.add(sock);
      sock.on('close', () => mockSockets.delete(sock));
      sock.on('error', () => {});
    });
  const mockSrvA = net.createServer();
  const mockSrvB = net.createServer();
  trackMockSrv(mockSrvA);
  trackMockSrv(mockSrvB);
  await new Promise((r) => mockSrvA.listen(0, '127.0.0.1', r));
  await new Promise((r) => mockSrvB.listen(0, '127.0.0.1', r));
  const portUrlA = `rfc2217://127.0.0.1:${mockSrvA.address().port}?ign_set_control`;
  const portUrlB = `rfc2217://127.0.0.1:${mockSrvB.address().port}?ign_set_control`;
  const keyA = canonicalTargetKey(portUrlA);
  const keyB = canonicalTargetKey(portUrlB);
  const clientId = 'ui_http_pin_test';
  let handle = null;

  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

    execFileSync(py, [SERIAL_MONITOR_PY, 'ensure', '--port', portUrlA, '--idle-timeout', '30'], {
      env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData },
      windowsHide: true,
      timeout: 15_000,
    });
    execFileSync(py, [SERIAL_MONITOR_PY, 'ensure', '--port', portUrlB, '--idle-timeout', '30'], {
      env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData },
      windowsHide: true,
      timeout: 15_000,
    });

    handle = await startSidecar({ ...getCiSidecarOverrides(), webPort: 0, uiToken: 'pin-tok' });
    const baseUrl = `http://127.0.0.1:${handle.webPort}`;
    const headers = { 'Content-Type': 'application/json', 'x-sidecar-token': 'pin-tok' };

    const badRes = await fetch(`${baseUrl}/api/pin`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ clientId, pinned: true }),
    });
    assert.equal(badRes.status, 400);

    const pinRes = await fetch(`${baseUrl}/api/pin`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ targetKey: keyA, clientId, pinned: true, activeView: true, spawnIfMissing: false }),
    });
    assert.equal(pinRes.status, 200);
    const pinJson = await pinRes.json();
    assert.equal(pinJson.ok, true);
    assert.equal(pinJson.pinned, true);
    assert.equal(pinJson.attached, true);
    assert.ok(pinJson.snapshot);

    const connB = await fetch(`${baseUrl}/api/connect`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ targetKey: keyB, clientId, spawnIfMissing: false }),
    });
    assert.equal(connB.status, 200);
    const connBJson = await connB.json();
    const tgtAAfterSwitch = connBJson.targets.find((t) => t.targetKey === keyA);
    const tgtBAfterSwitch = connBJson.targets.find((t) => t.targetKey === keyB);
    assert.equal(tgtAAfterSwitch.pinned, true);
    assert.equal(tgtAAfterSwitch.uiAttached, true);
    assert.equal(tgtBAfterSwitch.pinned, false);
    assert.equal(tgtBAfterSwitch.uiAttached, true);

    const sessA = handle.streamManager.sessions.get(keyA);
    assert.ok(sessA);
    sessA._pushLine({ seq: ++sessA.seq, fullTs: '', ts: '00:00:01.000', kind: 'device', text: 'line 1' });
    sessA._pushLine({ seq: ++sessA.seq, fullTs: '', ts: '00:00:01.100', kind: 'device', text: 'line 2' });

    const tgtsRes = await fetch(`${baseUrl}/api/targets`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ clientId }),
    });
    assert.equal(tgtsRes.status, 200);
    const tgtsJson = await tgtsRes.json();
    const tgtACheck = tgtsJson.targets.find((t) => t.targetKey === keyA);
    assert.equal(tgtACheck.pinned, true);
    assert.equal(tgtACheck.unreadCount, 2);

    const unpinRes = await fetch(`${baseUrl}/api/pin`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ targetKey: keyA, clientId, pinned: false, activeView: false }),
    });
    assert.equal(unpinRes.status, 200);
    const unpinJson = await unpinRes.json();
    assert.equal(unpinJson.pinned, false);
    assert.equal(unpinJson.attached, false);
    const tgtAUnpinned = unpinJson.targets.find((t) => t.targetKey === keyA);
    assert.equal(tgtAUnpinned.pinned, false);
    assert.equal(tgtAUnpinned.uiAttached, false);
    assert.equal(tgtAUnpinned.unreadCount, 0);
  } finally {
    if (handle) await handle.close();
    for (const url of [portUrlA, portUrlB]) {
      try {
        execFileSync(py, [SERIAL_MONITOR_PY, 'stop', '--port', url], {
          env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData },
          windowsHide: true,
          timeout: 5_000,
        });
      } catch {
        // already stopped
      }
    }
    for (const sock of mockSockets) sock.destroy();
    mockSockets.clear();
    await new Promise((r) => mockSrvA.close(r));
    await new Promise((r) => mockSrvB.close(r));
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    if (prevExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
    rmSync(root, { recursive: true, force: true });
  }
      },
    },
    {
      name: 'unread regression: switching B->C preserves background pinned A unread count, and _findUnreadStartSeq returns null when no newer lines exist',
      fn: async () => {
  const mgr = new BrokerStreamManager();
  const keyA = 'rfc2217://127.0.0.1:4201';
  const keyB = 'rfc2217://127.0.0.1:4202';
  const keyC = 'rfc2217://127.0.0.1:4203';
  const cid = 'ui_regress';

  function makeLive(key, pid, linesLogged = 0) {
    const s = new StreamSession({ targetKey: key, portUrl: `${key}?ign_set_control`, baud: 74880 });
    s.state = 'attached';
    s.brokerInfo = { pid, state: 'streaming', baud: 74880, watcher_count: 1, lines_logged: linesLogged };
    mgr.sessions.set(key, s);
    return s;
  }

  try {
    const sA = makeLive(keyA, 100, 10);
    const sB = makeLive(keyB, 200, 5);
    const sC = makeLive(keyC, 300, 2);

    sA.touchClient(cid, { pinned: true, activeView: false, markRead: true });
    sA._pushLine({ seq: ++sA.seq, fullTs: '', ts: '00:00:01.000', kind: 'device', text: 'a1' });
    sA._pushLine({ seq: ++sA.seq, fullTs: '', ts: '00:00:01.100', kind: 'device', text: 'a2' });
    assert.equal(mgr.getClientTargetStatus(keyA, cid).unreadCount, 2);

    sB.touchClient(cid, { pinned: true, activeView: true, markRead: true });
    mgr.detachClientEverywhere(cid, keyC, { keepPinned: true });
    sC.touchClient(cid, { activeView: true, markRead: true });

    assert.equal(
      mgr.getClientTargetStatus(keyA, cid, { target_key: keyA, pid: 100, lines_logged: 999 }).unreadCount,
      2
    );

    const lines = [
      { seq: 1, kind: 'device', text: 'old 1' },
      { seq: 2, kind: 'device', text: 'old 2' },
    ];
    assert.equal(mgr._findUnreadStartSeq(lines, 1, 2), null);
    const rolledLines = [
      { seq: 10, kind: 'device', text: 'new 10' },
      { seq: 11, kind: 'device', text: 'new 11' },
    ];
    assert.equal(mgr._findUnreadStartSeq(rolledLines, 1, 2), 10);
  } finally {
    mgr.closeAll();
  }
      },
    },
    {
      name: 'real-broker end-to-end: background pin ignores replayed history, counts exact new UART lines, and places unreadStartSeq accurately for pinned & unpinned boards',
      fn: async () => {
  const { root, appData } = createTempEnv();
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const py = await discoverPythonExecutable();

  const socketsA = new Set();
  const socketsB = new Set();
  const makeEmitterSrv = (sockSet) =>
    net.createServer((sock) => {
      sockSet.add(sock);
      sock.on('data', (chunk) => {
        const replies = [];
        for (let i = 0; i + 2 < chunk.length; i++) {
          if (chunk[i] === 0xff && (chunk[i + 1] === 0xfd || chunk[i + 1] === 0xfb)) {
            replies.push(0xff, chunk[i + 1] === 0xfd ? 0xfb : 0xfd, chunk[i + 2]);
            i += 2;
          }
        }
        if (replies.length > 0 && !sock.destroyed) {
          sock.write(Buffer.from(replies));
        }
      });
      sock.on('close', () => sockSet.delete(sock));
      sock.on('error', () => {});
    });
  const srvA = makeEmitterSrv(socketsA);
  const srvB = makeEmitterSrv(socketsB);
  await new Promise((r) => srvA.listen(0, '127.0.0.1', r));
  await new Promise((r) => srvB.listen(0, '127.0.0.1', r));

  const portUrlA = `socket://127.0.0.1:${srvA.address().port}`;
  const portUrlB = `socket://127.0.0.1:${srvB.address().port}`;
  const keyA = canonicalTargetKey(portUrlA);
  const keyB = canonicalTargetKey(portUrlB);
  const clientId = 'ui_e2e_marker';
  let handle = null;

  const emitLines = async (sockSet, lines) => {
    for (const ln of lines) {
      for (const s of sockSet) {
        if (!s.destroyed) s.write(`${ln}\r\n`);
      }
    }
    await new Promise((r) => setTimeout(r, 120));
  };

  const waitForBrokerLines = async (key, expected, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const b = await findActiveBroker(key);
      if (b && Number(b.lines_logged ?? 0) >= expected) return b;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`Timed out waiting for ${key} to reach ${expected} lines_logged`);
  };

  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

    execFileSync(py, [SERIAL_MONITOR_PY, 'ensure', '--port', portUrlA, '--idle-timeout', '30'], {
      env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData },
      windowsHide: true,
      timeout: 15_000,
    });
    execFileSync(py, [SERIAL_MONITOR_PY, 'ensure', '--port', portUrlB, '--idle-timeout', '30'], {
      env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData },
      windowsHide: true,
      timeout: 15_000,
    });

    const waitConn = async (sockSet) => {
      const deadline = Date.now() + 4000;
      while (sockSet.size === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(sockSet.size > 0);
    };
    await waitConn(socketsA);
    await waitConn(socketsB);
    await emitLines(socketsA, ['hist-1', 'hist-2', 'hist-3', 'hist-4', 'hist-5']);
    await waitForBrokerLines(keyA, 5);

    handle = await startSidecar({ ...getCiSidecarOverrides(), webPort: 0, uiToken: 'e2e-tok' });
    const baseUrl = `http://127.0.0.1:${handle.webPort}`;
    const headers = { 'Content-Type': 'application/json', 'x-sidecar-token': 'e2e-tok' };

    const initRes = await fetch(`${baseUrl}/api/targets`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ clientId }),
    });
    const initJson = await initRes.json();
    assert.equal(initJson.targets.find((t) => t.targetKey === keyA).unreadCount, 0);

    await fetch(`${baseUrl}/api/connect`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ targetKey: keyB, clientId, spawnIfMissing: false }),
    });
    const pinARes = await fetch(`${baseUrl}/api/pin`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ targetKey: keyA, clientId, pinned: true, activeView: false, spawnIfMissing: false }),
    });
    const pinAJson = await pinARes.json();
    assert.equal(pinAJson.targets.find((t) => t.targetKey === keyA).unreadCount, 0);

    await emitLines(socketsA, ['pinned-new-1', 'pinned-new-2', 'pinned-new-3']);
    await waitForBrokerLines(keyA, 8);
    await new Promise((r) => setTimeout(r, 80));

    const tgts1 = await (
      await fetch(`${baseUrl}/api/targets`, { method: 'POST', headers, body: JSON.stringify({ clientId }) })
    ).json();
    assert.equal(tgts1.targets.find((t) => t.targetKey === keyA).unreadCount, 3);

    const connA = await (
      await fetch(`${baseUrl}/api/connect`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ targetKey: keyA, clientId, spawnIfMissing: false }),
      })
    ).json();
    assert.equal(connA.snapshot.unreadCount, 3);
    const startLinePinned = connA.snapshot.lines.find((l) => l.seq === connA.snapshot.unreadStartSeq);
    assert.ok(startLinePinned);
    assert.equal(startLinePinned.text, 'pinned-new-1');

    await fetch(`${baseUrl}/api/pin`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ targetKey: keyA, clientId, pinned: false, activeView: true }),
    });
    await fetch(`${baseUrl}/api/connect`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ targetKey: keyB, clientId, spawnIfMissing: false }),
    });
    await emitLines(socketsA, ['unpinned-new-1', 'unpinned-new-2']);
    await waitForBrokerLines(keyA, 10);

    const tgts2 = await (
      await fetch(`${baseUrl}/api/targets`, { method: 'POST', headers, body: JSON.stringify({ clientId }) })
    ).json();
    assert.equal(tgts2.targets.find((t) => t.targetKey === keyA).unreadCount, 2);

    const connA2 = await (
      await fetch(`${baseUrl}/api/connect`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ targetKey: keyA, clientId, spawnIfMissing: false }),
      })
    ).json();
    assert.equal(connA2.snapshot.unreadCount, 2);
    const startLineUnpinned = connA2.snapshot.lines.find((l) => l.seq === connA2.snapshot.unreadStartSeq);
    assert.ok(startLineUnpinned);
    assert.equal(startLineUnpinned.text, 'unpinned-new-1');
  } finally {
    if (handle) await handle.close();
    for (const url of [portUrlA, portUrlB]) {
      try {
        execFileSync(py, [SERIAL_MONITOR_PY, 'stop', '--port', url], {
          env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData },
          windowsHide: true,
          timeout: 5_000,
        });
      } catch {
        // already stopped
      }
    }
    for (const s of [...socketsA, ...socketsB]) s.destroy();
    await new Promise((r) => srvA.close(r));
    await new Promise((r) => srvB.close(r));
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    if (prevExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
    rmSync(root, { recursive: true, force: true });
  }
      },
    },
    {
      name: 'unresponsive guards in connect, ensureBroker, _connectLoop, ackTimeoutMs, pinned switch-back, and second-client setPin unread preservation',
      fn: async () => {
  const { root, appData } = createTempEnv();
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const py = await discoverPythonExecutable();

  const portUrl = 'rfc2217://127.0.0.1:54329?ign_set_control';
  const key = canonicalTargetKey(portUrl);
  const runtimeDir = join(appData, 'sidecar_data', 'serial-monitor', 'monitor', 'data', 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  const statePath = join(runtimeDir, 'mon_unresp_guard.json');

  const helperScript = `
import json, os, socket, sys, time
sys.path.insert(0, sys.argv[1])
${PY_FILETIME_SNIPPET}
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.bind(("127.0.0.1", 0))
s.listen(4)
h, p = s.getsockname()
ft = get_process_start_filetime_utc(None)
with open(sys.argv[4], "w", encoding="utf-8") as fh:
    json.dump({
        "pid": os.getpid(),
        "startFileTimeUtc": ft,
        "target_key": sys.argv[2],
        "port_url": sys.argv[3],
        "baud": 74880,
        "ctrl_host": h,
        "ctrl_port": p,
        "log_storage": "disk",
    }, fh)
print("READY", flush=True)
while True:
    c, _ = s.accept()
    time.sleep(20)
`;

  const child = spawn(py, ['-c', helperScript, TOOLS_DIR, key, portUrl, statePath], {
    env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const stallSockets = new Set();
  const stallSrv = net.createServer((sock) => {
    stallSockets.add(sock);
    sock.on('close', () => stallSockets.delete(sock));
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf-8');
      const idx = buf.indexOf('\n');
      if (idx !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        const req = JSON.parse(line);
        if (req.cmd === 'ping') {
          sock.end(JSON.stringify({ ok: true, state: 'streaming', lines_logged: 0, bytes_rx: 0, watcher_count: 0, watchers: [] }) + '\n');
        }
      }
    });
    sock.on('error', () => {});
  });
  await new Promise((r) => stallSrv.listen(0, '127.0.0.1', r));
  const stallPort = stallSrv.address().port;

  const liveSockets = new Set();
  let liveSrv = null;
  const mgr = new BrokerStreamManager({ ackTimeoutMs: 60 });

  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

    await new Promise((resolveReady, rejectReady) => {
      let buf = '';
      child.stdout.on('data', (d) => {
        buf += d.toString('utf-8');
        if (buf.includes('READY')) resolveReady();
      });
      child.on('exit', (code) => rejectReady(new Error(`Helper exited prematurely (${code})`)));
      setTimeout(() => rejectReady(new Error('Helper start timeout')), 5000);
    });

    await assert.rejects(() => ensureBroker({ portUrl }), /unresponsive/i);

    const otherKey = 'rfc2217://127.0.0.1:54399';
    const otherSess = new StreamSession({ targetKey: otherKey, portUrl: `${otherKey}?ign_set_control`, baud: 74880 });
    otherSess.state = 'attached';
    otherSess.brokerInfo = { pid: 888, state: 'streaming', baud: 74880, watcher_count: 1 };
    otherSess.touchClient('c1', { pinned: true, activeView: true, markRead: true });
    mgr.sessions.set(otherKey, otherSess);

    await assert.rejects(() => mgr.connect({ targetKey: key, clientId: 'c1', spawnIfMissing: false }), /unresponsive/i);
    assert.equal(otherSess.clients.get('c1')?.activeView, true);

    const sessUnresp = new StreamSession({ targetKey: key, portUrl, baud: 74880, ackTimeoutMs: 60 });
    await sessUnresp._connectLoop(false);
    assert.equal(sessUnresp.state, 'stopped');
    assert.ok(sessUnresp.brokerInfo);
    assert.equal(sessUnresp.brokerInfo.unresponsive, true);
    assert.match(sessUnresp.lastError || '', /unresponsive/i);
    assert.equal(sessUnresp._socket, null);
    assert.equal(sessUnresp.getSnapshot().broker.unresponsive, true);
    sessUnresp.destroy();

    const stallSess = new StreamSession({
      targetKey: 'rfc2217://127.0.0.1:54398',
      portUrl: 'rfc2217://127.0.0.1:54398?ign_set_control',
      baud: 74880,
      ackTimeoutMs: 60,
    });
    stallSess.touchClient('c1', { activeView: true, markRead: true });
    stallSess.brokerInfo = {
      pid: 777,
      state: 'streaming',
      unresponsive: false,
      baud: 74880,
      ctrl_host: '127.0.0.1',
      ctrl_port: stallPort,
    };
    await stallSess._connectLoop(false);
    await new Promise((r) => setTimeout(r, 140));
    assert.match(stallSess.lastError || '', /Timed out waiting for broker subscribe ack/i);
    assert.equal(stallSess.state, 'reconnecting');
    stallSess.destroy();

    const liveKey = 'rfc2217://127.0.0.1:54397';
    liveSrv = net.createServer((sock) => {
      liveSockets.add(sock);
      sock.on('close', () => liveSockets.delete(sock));
      let buf = '';
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf-8');
        const idx = buf.indexOf('\n');
        if (idx !== -1) {
          const req = JSON.parse(buf.slice(0, idx));
          buf = buf.slice(idx + 1);
          if (req.cmd === 'ping') {
            sock.end(JSON.stringify({ ok: true, state: 'streaming', lines_logged: 5, bytes_rx: 50, watcher_count: 1, watchers: [] }) + '\n');
          } else if (req.cmd === 'subscribe') {
            sock.write(JSON.stringify({ ok: true, state: 'streaming', log_storage: 'disk', log_file: 'C:\\live.log' }) + '\n');
            sock.write(`${BROKER_REPLAY_END_SENTINEL}\n`);
          }
        }
      });
      sock.on('error', () => {});
    });
    await new Promise((r) => liveSrv.listen(0, '127.0.0.1', r));
    const livePort = liveSrv.address().port;
    const liveMonPath = join(runtimeDir, 'mon_live_pin.json');
    const otherMonPath = join(runtimeDir, 'mon_other_pin.json');
    const myFtVal = queryPidFiletime(py, process.pid);
    writeFileSync(
      liveMonPath,
      JSON.stringify({
        pid: process.pid,
        startFileTimeUtc: myFtVal,
        target_key: liveKey,
        port_url: `${liveKey}?ign_set_control`,
        baud: 74880,
        ctrl_host: '127.0.0.1',
        ctrl_port: livePort,
        log_file: 'C:\\live.log',
        log_storage: 'disk',
      }),
      'utf-8'
    );
    writeFileSync(
      otherMonPath,
      JSON.stringify({
        pid: process.pid,
        startFileTimeUtc: myFtVal,
        target_key: otherKey,
        port_url: `${otherKey}?ign_set_control`,
        baud: 74880,
        ctrl_host: '127.0.0.1',
        ctrl_port: livePort,
        log_file: 'C:\\other.log',
        log_storage: 'disk',
      }),
      'utf-8'
    );

    await mgr.setPin({ targetKey: liveKey, clientId: 'c1', pinned: true, activeView: true, spawnIfMissing: false });
    await mgr.connect({ targetKey: otherKey, clientId: 'c1', spawnIfMissing: false });
    await mgr.connect({ targetKey: liveKey, clientId: 'c1', spawnIfMissing: false });
    assert.equal(mgr.getClientTargetStatus(liveKey, 'c1').pinned, true);

    const liveSess = mgr.sessions.get(liveKey);
    for (let i = 1; i <= 5; i++) {
      liveSess._pushLine({ seq: ++liveSess.seq, fullTs: '', ts: '00:00:01.000', kind: 'device', text: `d${i}` });
    }
    mgr._setReadCursor('c2', liveKey, {
      brokerPid: process.pid,
      seenLinesLogged: 3,
      seenSessionId: null,
      seenDeviceCount: null,
      seenSeq: null,
    });
    await mgr.setPin({ targetKey: liveKey, clientId: 'c2', pinned: true, activeView: false, spawnIfMissing: false });
    assert.equal(mgr.getClientTargetStatus(liveKey, 'c2').unreadCount, 2);
  } finally {
    mgr.closeAll();
    if (child.exitCode === null) child.kill();
    for (const s of [...stallSockets, ...liveSockets]) s.destroy();
    if (liveSrv) await new Promise((r) => liveSrv.close(r));
    await new Promise((r) => stallSrv.close(r));
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    if (prevExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
    rmSync(root, { recursive: true, force: true });
  }
      },
    },
    {
      name: 'TTL eviction (_markClientSeen, _sweepIdleSessions) & closeAll() on BrokerStreamManager',
      fn: () => {
  const key = 'rfc2217://127.0.0.1:54391';
  const portUrl = `${key}?ign_set_control`;
  const ttlMgr = new BrokerStreamManager({ knownClientTtlMs: 100, clientLeaseTtlMs: 50 });
  try {
    const t0 = Date.now();
    ttlMgr._markClientSeen('c_inactive', t0 - 500);
    ttlMgr._setReadCursor('c_inactive', key, { brokerPid: 1, seenLinesLogged: 0 });
    ttlMgr.syncClientReadBaselines('c_sync', [{ target_key: key, pid: 1, lines_logged: 1 }]);
    ttlMgr.clientLastSeen.set('c_sync', t0 - 500);
    ttlMgr.touchClientPresence('c_active');

    const liveS = new StreamSession({ targetKey: key, portUrl, baud: 74880 });
    liveS.clients.set('c_active', { lastSeenMs: t0, pinned: true, activeView: false, seenDeviceCount: 0 });
    ttlMgr.sessions.set(key, liveS);

    ttlMgr._sweepIdleSessions(t0);
    assert.equal(ttlMgr.knownClients.has('c_inactive'), false);
    assert.equal(ttlMgr.clientReadState.has('c_inactive'), false);
    assert.equal(ttlMgr.clientLastSeen.has('c_inactive'), false);
    assert.equal(ttlMgr.knownClients.has('c_sync'), false);
    assert.equal(ttlMgr.knownClients.has('c_active'), true);

    ttlMgr.closeAll();
    assert.equal(ttlMgr.knownClients.size, 0);
    assert.equal(ttlMgr.clientReadState.size, 0);
    assert.equal(ttlMgr.clientLastSeen.size, 0);
  } finally {
    ttlMgr.closeAll();
  }
      },
    },
    {
      name: 'v2.0.0 structured_events frames ([BROKER_REPLAY_END] & [BROKER_STATE]) update state out-of-band without historical line clobbering',
      fn: async () => {
  let receivedSubscribeReq = null;
  const mockSockets = new Set();
  const mockBrokerSrv = net.createServer((sock) => {
    mockSockets.add(sock);
    sock.on('close', () => mockSockets.delete(sock));
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf-8');
      const idx = buf.indexOf('\n');
      if (idx !== -1) {
        const req = JSON.parse(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
        if (req.cmd === 'subscribe') {
          receivedSubscribeReq = req;
          sock.write(JSON.stringify({ ok: true, state: 'paused', log_storage: 'ramdisk', log_file: 'R:\\a.log', lease_holder: null }) + '\n');
          sock.write('[2026-01-01 00:00:01.000] === [MONITOR] Connected to 127.0.0.1:3030 ===\n');
          sock.write('[2026-01-01 00:00:02.000] old device output\n');
          sock.write(`${BROKER_REPLAY_END_SENTINEL}\n`);
          setTimeout(() => {
            if (!sock.destroyed) {
              sock.write(
                `${BROKER_STATE_PREFIX}${JSON.stringify({
                  state: 'leased',
                  log_storage: 'disk',
                  log_file: 'C:\\failover.log',
                  lease_holder: { pid: 4242, reason: 'esptool' },
                })} ===\n`
              );
            }
          }, 40);
        }
      }
    });
    sock.on('error', () => {});
  });
  await new Promise((r) => mockBrokerSrv.listen(0, '127.0.0.1', r));
  const port = mockBrokerSrv.address().port;

  const sess = new StreamSession({
    targetKey: 'rfc2217://127.0.0.1:54390',
    portUrl: 'rfc2217://127.0.0.1:54390?ign_set_control',
    baud: 74880,
  });
  sess.touchClient('c1', { activeView: true, markRead: true });
  sess.brokerInfo = {
    pid: 555,
    state: 'paused',
    unresponsive: false,
    baud: 74880,
    ctrl_host: '127.0.0.1',
    ctrl_port: port,
    log_storage: 'ramdisk',
    log_file: 'R:\\a.log',
  };

  try {
    await sess._connectLoop(false);
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(receivedSubscribeReq?.structured_events, true);
    assert.equal(sess._inReplay, false);
    assert.equal(sess.brokerInfo.state, 'paused');
    assert.equal(sess.lines.length, 2);

    const baseStateSeq = sess.stateSeq;
    const snap = await sess.waitForUpdate({ sinceSeq: sess.seq, sinceStateSeq: baseStateSeq, waitMs: 1000 });
    assert.equal(snap.broker.state, 'leased');
    assert.equal(snap.broker.logStorage, 'disk');
    assert.equal(snap.broker.logFile, 'C:\\failover.log');
    assert.deepEqual(snap.broker.leaseHolder, { pid: 4242, reason: 'esptool' });
    assert.equal(sess.lines.length, 2);
  } finally {
    sess.destroy();
    for (const s of mockSockets) s.destroy();
    await new Promise((r) => mockBrokerSrv.close(r));
  }
      },
    },
  ],
  { salt: 'esp-stream-manager' }
);
