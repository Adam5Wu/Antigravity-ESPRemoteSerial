import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  BrokerStreamManager,
  StreamSession,
  buildCliChildEnv,
  canonicalTargetKey,
  findActiveBroker,
  listActiveBrokers,
  normalizeTargetInput,
  resolveAppDataDir,
  resolveBrokerPaths,
  resolveDataDir,
  resolveRuntimeDir,
} from '../sidecars/monitor/broker_client.mjs';
import {
  buildMergedTargets,
  compareEndpoints,
  normalizeSortConfig,
  renderIndexHtml,
  sortTargets,
  startSidecar,
  streamManager as mainStreamManager,
} from '../sidecars/monitor/main.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');
const TOOLS_DIR = join(REPO_ROOT, 'tools');
const SERIAL_MONITOR_PY = join(TOOLS_DIR, 'serial_monitor.py');

function findPython() {
  const { pythonExe } = resolveBrokerPaths({ probePython: true });
  return pythonExe;
}

function createTempEnv() {
  const root = mkdtempSync(join(tmpdir(), 'smon_node_test_'));
  const appData = join(root, 'app_data');
  mkdirSync(appData, { recursive: true });
  return { root, appData };
}

test('resolveAppDataDir / resolveDataDir / resolveRuntimeDir / buildCliChildEnv isolate plugins cleanly', () => {
  const { root, appData } = createTempEnv();
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

    assert.equal(resolveAppDataDir(), appData);
    const expectedData = join(appData, 'sidecar_data', 'serial-monitor', 'monitor', 'data');
    assert.equal(resolveDataDir(), expectedData);
    assert.equal(resolveRuntimeDir(), join(expectedData, 'runtime'));
    assert.equal(resolveBrokerPaths().runtimeDir, join(expectedData, 'runtime'));

    const otherExecDir = join(root, 'other_plugin', 'data');
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = otherExecDir;
    assert.equal(resolveDataDir(), otherExecDir);

    const childEnv = buildCliChildEnv();
    assert.equal(childEnv.ANTIGRAVITY_EXECUTABLE_DATA_DIR, undefined);
    assert.equal(childEnv.ANTIGRAVITY_APP_DATA_DIR, appData);

    // When ANTIGRAVITY_APP_DATA_DIR is unset but ANTIGRAVITY_EXECUTABLE_DATA_DIR points to serial-monitor's data dir
    delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = expectedData;
    const derivedEnv = buildCliChildEnv();
    assert.equal(derivedEnv.ANTIGRAVITY_EXECUTABLE_DATA_DIR, undefined);
    assert.equal(derivedEnv.ANTIGRAVITY_APP_DATA_DIR, appData);

    // When ANTIGRAVITY_APP_DATA_DIR is whitespace-only, trim and derive properly
    process.env.ANTIGRAVITY_APP_DATA_DIR = '   ';
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = expectedData;
    const wsDerivedEnv = buildCliChildEnv();
    assert.equal(wsDerivedEnv.ANTIGRAVITY_EXECUTABLE_DATA_DIR, undefined);
    assert.equal(wsDerivedEnv.ANTIGRAVITY_APP_DATA_DIR, appData);

    // Whitespace-only ANTIGRAVITY_APP_DATA_DIR with unset ANTIGRAVITY_EXECUTABLE_DATA_DIR must not leak whitespace
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    process.env.ANTIGRAVITY_APP_DATA_DIR = '  \t  ';
    const wsDefaultEnv = buildCliChildEnv();
    assert.equal(wsDefaultEnv.ANTIGRAVITY_APP_DATA_DIR, resolveAppDataDir());
  } finally {
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    if (prevExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
    rmSync(root, { recursive: true, force: true });
  }
});

test('listActiveBrokers, findActiveBroker, and buildMergedTargets discover Python broker across differing TEMP dirs', async () => {
  const { root, appData } = createTempEnv();
  const tempA = join(root, 'tempA');
  const tempB = join(root, 'tempB');
  mkdirSync(tempA, { recursive: true });
  mkdirSync(tempB, { recursive: true });

  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevTemp = process.env.TEMP;
  const prevTmp = process.env.TMP;
  const py = findPython();

  const mockSrv = net.createServer((sock) => {
    sock.on('error', () => {});
  });
  await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
  const { port } = mockSrv.address();
  const portUrl = `rfc2217://127.0.0.1:${port}?ign_set_control`;
  const key = canonicalTargetKey(portUrl);
  const mgr = new BrokerStreamManager();

  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

    // Spawn broker under TEMP=tempA
    execFileSync(py, [SERIAL_MONITOR_PY, 'ensure', '--port', portUrl, '--idle-timeout', '30'], {
      env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData, TEMP: tempA, TMP: tempA },
      windowsHide: true,
      timeout: 15_000,
    });

    // Switch Node process TEMP to tempB (simulating mismatch)
    process.env.TEMP = tempB;
    process.env.TMP = tempB;

    const brokers = await listActiveBrokers();
    assert.equal(brokers.length, 1);
    assert.equal(brokers[0].target_key, key);
    assert.equal(brokers[0].log_storage, 'disk');
    assert.equal(brokers[0].unresponsive, false);

    const found = await findActiveBroker(portUrl);
    assert.ok(found);
    assert.equal(found.pid, brokers[0].pid);

    const targets = await buildMergedTargets();
    const t = targets.find((item) => item.targetKey === key);
    assert.ok(t);
    assert.equal(t.active, true);
    assert.equal(t.broker.logStorage, 'disk');
    assert.equal(t.broker.unresponsive, false);
    assert.ok(t.broker.logFile);

    const stopRes = await mgr.executeAction(key, 'stop');
    assert.equal(stopRes.ok, true);
  } finally {
    mgr.closeAll();
    mainStreamManager.closeAll();
    try {
      execFileSync(py, [SERIAL_MONITOR_PY, 'stop', '--port', portUrl], {
        env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData },
        windowsHide: true,
        timeout: 5_000,
      });
    } catch {
      // already stopped
    }
    await new Promise((r) => mockSrv.close(r));
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    if (prevExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
    if (prevTemp === undefined) delete process.env.TEMP;
    else process.env.TEMP = prevTemp;
    if (prevTmp === undefined) delete process.env.TMP;
    else process.env.TMP = prevTmp;
    rmSync(root, { recursive: true, force: true });
  }
});

test('StreamSession wakes waitForUpdate immediately on log_storage/log_file failover', async () => {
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
  const baseStateSeq = sess.stateSeq;

  const waiter = sess.waitForUpdate({ sinceSeq: 0, sinceStateSeq: baseStateSeq, waitMs: 5000 });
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
  assert.equal(snap.broker.log_storage, 'disk');
  assert.equal(snap.broker.log_file, 'C:\\data\\logs\\a.log');
  sess.destroy();
});

test('listActiveBrokers surfaces live unresponsive broker and stop falls back to serial_monitor.py stop', async () => {
  const { root, appData } = createTempEnv();
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const py = findPython();

  const portUrl = 'rfc2217://127.0.0.1:54321?ign_set_control';
  const key = canonicalTargetKey(portUrl);
  const runtimeDir = join(appData, 'sidecar_data', 'serial-monitor', 'monitor', 'data', 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  const statePath = join(runtimeDir, 'mon_deadbeef00000001.json');

  const helperScript = `
import json, os, socket, sys, time
sys.path.insert(0, sys.argv[1])
import serial_monitor as sm
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.bind(("127.0.0.1", 0))
s.listen(4)
h, p = s.getsockname()
ft = sm.get_process_start_filetime_utc(None)
data = {
    "pid": os.getpid(),
    "startFileTimeUtc": ft,
    "target_key": sys.argv[2],
    "port_url": sys.argv[3],
    "baud": 74880,
    "ctrl_host": h,
    "ctrl_port": p,
    "log_file": sys.argv[4],
    "log_storage": "disk",
}
with open(sys.argv[5], "w", encoding="utf-8") as fh:
    json.dump(data, fh)
print("READY", flush=True)
while True:
    c, _ = s.accept()
    time.sleep(20)
`;

  const child = spawn(
    py,
    ['-c', helperScript, TOOLS_DIR, key, portUrl, join(root, 'helper.log'), statePath],
    {
      env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  const mgr = new BrokerStreamManager();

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

    const brokers = await listActiveBrokers();
    assert.equal(brokers.length, 1);
    assert.equal(brokers[0].state, 'unresponsive');
    assert.equal(brokers[0].unresponsive, true);

    const targets = await buildMergedTargets();
    const t = targets.find((item) => item.targetKey === key);
    assert.ok(t);
    assert.equal(t.broker.state, 'unresponsive');
    assert.equal(t.broker.unresponsive, true);

    const res = await mgr.executeAction(key, 'stop');
    assert.equal(res.ok, true);
    assert.equal(res.fallback, true);
    assert.equal(existsSync(statePath), false);
  } finally {
    mgr.closeAll();
    mainStreamManager.closeAll();
    if (child.exitCode === null) {
      child.kill();
    }
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    if (prevExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
    rmSync(root, { recursive: true, force: true });
  }
});

test('UI app.js and styles.css contain storage tier telemetry, meta-warn failover, and unresponsive controls', () => {
  const appJs = readFileSync(join(REPO_ROOT, 'sidecars', 'monitor', 'app.js'), 'utf-8');
  const stylesCss = readFileSync(join(REPO_ROOT, 'sidecars', 'monitor', 'styles.css'), 'utf-8');

  assert.match(appJs, /failed over\|unavailable/);
  assert.match(appJs, /logStorage:\s*state\.liveBroker\.log_storage/);
  assert.match(appJs, /' · RAM'/);
  assert.match(appJs, /' · Disk'/);
  assert.equal(appJs.includes("' · SSD'"), false);
  assert.equal(appJs.includes("' · FILE'"), false);
  assert.match(appJs, /state-unresponsive/);
  assert.match(appJs, /'Unresponsive'/);
  assert.match(stylesCss, /\.chip-dot\.unresponsive\b/);
  assert.match(stylesCss, /\.status-pill\.state-unresponsive\b/);
});

test('listActiveBrokers rejects mismatched or missing startFileTimeUtc even when SERIAL_MONITOR_PYTHON fails', async () => {
  const { root, appData } = createTempEnv();
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevPy = process.env.SERIAL_MONITOR_PYTHON;

  const runtimeDir = join(appData, 'sidecar_data', 'serial-monitor', 'monitor', 'data', 'runtime');
  mkdirSync(runtimeDir, { recursive: true });

  // Unused closed port so TCP ping fails cleanly
  const deadSrv = net.createServer();
  await new Promise((r) => deadSrv.listen(0, '127.0.0.1', r));
  const deadPort = deadSrv.address().port;
  await new Promise((r) => deadSrv.close(r));

  // Unrelated live child process
  const victim = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    windowsHide: true,
    stdio: 'ignore',
  });

  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    // Simulate broken/non-pyserial python binary (node.exe cannot run `python -c ...`)
    process.env.SERIAL_MONITOR_PYTHON = process.execPath;

    const monPath = join(runtimeDir, 'mon_deadbeef00000002.json');

    // 1. Mismatched startFileTimeUtc with broken Python probe -> must return [] (NOT unresponsive)
    writeFileSync(
      monPath,
      JSON.stringify({
        pid: victim.pid,
        startFileTimeUtc: '123456789012345678',
        target_key: 'rfc2217://127.0.0.1:54322',
        port_url: 'rfc2217://127.0.0.1:54322?ign_set_control',
        ctrl_host: '127.0.0.1',
        ctrl_port: deadPort,
      }),
      'utf-8'
    );
    assert.deepEqual(await listActiveBrokers(), []);
    assert.equal(victim.exitCode, null);

    // 2. Missing or empty startFileTimeUtc on unrelated live PID -> must return [] (NOT unresponsive)
    for (const emptyFt of [undefined, '', '   ']) {
      const payload = {
        pid: victim.pid,
        target_key: 'rfc2217://127.0.0.1:54323',
        port_url: 'rfc2217://127.0.0.1:54323?ign_set_control',
        ctrl_host: '127.0.0.1',
        ctrl_port: deadPort,
      };
      if (emptyFt !== undefined) payload.startFileTimeUtc = emptyFt;
      writeFileSync(monPath, JSON.stringify(payload), 'utf-8');
      assert.deepEqual(await listActiveBrokers(), []);
      assert.equal(victim.exitCode, null);
    }
  } finally {
    if (victim.exitCode === null) victim.kill();
    if (prevPy === undefined) delete process.env.SERIAL_MONITOR_PYTHON;
    else process.env.SERIAL_MONITOR_PYTHON = prevPy;
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    if (prevExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
    rmSync(root, { recursive: true, force: true });
  }
});

test('executeAction stop fallback treats already-exited broker idempotently', async () => {
  const { root, appData } = createTempEnv();
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevScript = process.env.SERIAL_MONITOR_SCRIPT;
  const py = findPython();

  const portUrl = 'rfc2217://127.0.0.1:54324?ign_set_control';
  const key = canonicalTargetKey(portUrl);
  const runtimeDir = join(appData, 'sidecar_data', 'serial-monitor', 'monitor', 'data', 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  const statePath = join(runtimeDir, 'mon_deadbeef00000004.json');

  const helperScript = `
import json, os, socket, sys, time
sys.path.insert(0, sys.argv[1])
import serial_monitor as sm
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.bind(("127.0.0.1", 0))
s.listen(4)
h, p = s.getsockname()
ft = sm.get_process_start_filetime_utc(None)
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
  const mgr = new BrokerStreamManager();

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

    // 1. Failing stop script while broker is STILL alive -> must throw
    const failStillAliveScript = join(root, 'stop_fail_alive.py');
    writeFileSync(failStillAliveScript, 'import sys\nsys.stderr.write("still alive error\\n")\nsys.exit(1)\n', 'utf-8');
    process.env.SERIAL_MONITOR_SCRIPT = failStillAliveScript;
    await assert.rejects(() => mgr.executeAction(key, 'stop'), /Failed to stop unresponsive serial broker/);

    // 2. Failing stop script simulating broker having just exited before CLI stop ran -> idempotent success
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
    if (prevScript === undefined) delete process.env.SERIAL_MONITOR_SCRIPT;
    else process.env.SERIAL_MONITOR_SCRIPT = prevScript;
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    if (prevExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
    rmSync(root, { recursive: true, force: true });
  }
});

test('app.js recovers from stopped state on refreshTargets when external streaming or unresponsive broker starts', async () => {
  const appJsCode = readFileSync(join(REPO_ROOT, 'sidecars', 'monitor', 'app.js'), 'utf-8');
  const key = 'rfc2217://127.0.0.1:3030';

  function makeClassList(initial = []) {
    const set = new Set(initial);
    return {
      add: (...cls) => cls.forEach((c) => set.add(c)),
      remove: (...cls) => cls.forEach((c) => set.delete(c)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (set.has(c)) set.delete(c);
          else set.add(c);
        } else if (force) set.add(c);
        else set.delete(c);
      },
      contains: (c) => set.has(c),
      toString: () => Array.from(set).join(' '),
    };
  }

  function makeElement(tag = 'div', id = '') {
    const listeners = new Map();
    const children = [];
    let _className = '';
    let _classList = makeClassList();
    const el = {
      tagName: tag.toUpperCase(),
      id,
      textContent: '',
      title: '',
      value: '',
      disabled: false,
      style: {},
      dataset: {},
      clientWidth: 800,
      clientHeight: 600,
      scrollTop: 0,
      scrollHeight: 0,
      children,
      get childElementCount() {
        return children.length;
      },
      get firstElementChild() {
        return children[0] || null;
      },
      get className() {
        return _className;
      },
      set className(val) {
        _className = String(val || '');
        _classList = makeClassList(_className.split(/\s+/).filter(Boolean));
      },
      get classList() {
        return {
          add: (...cls) => {
            _classList.add(...cls);
            _className = _classList.toString();
          },
          remove: (...cls) => {
            _classList.remove(...cls);
            _className = _classList.toString();
          },
          toggle: (c, f) => {
            _classList.toggle(c, f);
            _className = _classList.toString();
          },
          contains: (c) => _classList.contains(c),
        };
      },
      setAttribute: () => {},
      appendChild: (node) => {
        if (node && node._isFragment) {
          children.push(...node.children);
        } else {
          children.push(node);
        }
        return node;
      },
      remove: () => {},
      querySelector: () => null,
      focus: () => {},
      select: () => {},
      addEventListener: (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch: async (type, ev = {}) => {
        for (const fn of listeners.get(type) || []) {
          await fn({ preventDefault: () => {}, ...ev });
        }
      },
    };
    return el;
  }

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement('div', id));
    return elements.get(id);
  };
  for (const id of [
    'header-badge', 'target-strip', 'empty-state', 'monitor-section', 'status-pill', 'status-text',
    'endpoint-summary', 'telemetry-label', 'btn-attach', 'btn-reboot', 'btn-pause', 'btn-mark',
    'btn-stop', 'mark-form', 'mark-input', 'mark-cancel', 'target-drawer', 'toggle-drawer-btn',
    'edit-target-btn', 'edit-prev-key', 'cfg-host', 'cfg-port', 'cfg-port-sep', 'cfg-baud-select',
    'cfg-baud-custom', 'cfg-nickname', 'cfg-delete-btn', 'cfg-cancel-btn', 'cfg-save-btn',
    'cfg-connect-btn', 'filter-input', 'filter-count', 'filter-clear', 'toggle-filter',
    'toggle-ts', 'toggle-wrap', 'btn-clear', 'log-viewport', 'follow-pill', 'toast', 'refresh-btn',
  ]) {
    getEl(id);
  }

  let currentTargets = [
    {
      targetKey: key,
      portUrl: `${key}?ign_set_control`,
      displayEndpoint: '127.0.0.1:3030',
      configuredBaud: 74880,
      saved: true,
      active: true,
      broker: { pid: 1001, state: 'streaming', baud: 74880, watcherCount: 1, watchers: [], bytesRx: 128, linesLogged: 1, logStorage: 'disk', logFile: 'C:\\disk.log' },
    },
  ];

  let streamWaitResolve = null;
  const mockFetch = async (path, options = {}) => {
    const urlPath = String(path).split('?')[0];
    if (urlPath === '/api/targets') {
      return { ok: true, status: 200, json: async () => ({ ok: true, targets: currentTargets, lastSelectedTargetKey: key }) };
    }
    if (urlPath === '/api/connect') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          targets: currentTargets,
          snapshot: {
            targetKey: key,
            sessionId: 'sess-1',
            streamState: 'attached',
            stateSeq: 1,
            seq: 1,
            lines: [],
            broker: currentTargets[0].broker,
          },
        }),
      };
    }
    if (urlPath === '/api/stream') {
      return await new Promise((resolve) => {
        streamWaitResolve = resolve;
        if (options.signal) {
          options.signal.addEventListener('abort', () => {
            resolve({ ok: true, status: 200, json: async () => ({ ok: true, streamState: 'detached', stateSeq: 2, seq: 1, lines: [] }) });
          });
        }
      });
    }
    if (urlPath === '/api/action') {
      const body = JSON.parse(options.body || '{}');
      if (body.action === 'stop') {
        currentTargets = [{ ...currentTargets[0], active: false, broker: null }];
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { ok: true, state: 'stopped' }, targets: currentTargets }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, targets: currentTargets }) };
  };

  const timers = [];
  const docEl = makeElement('html', 'html');
  const sandbox = {
    document: {
      documentElement: docEl,
      visibilityState: 'visible',
      activeElement: null,
      getElementById: getEl,
      createElement: (tag) => makeElement(tag),
      createDocumentFragment: () => ({ _isFragment: true, children: [], appendChild(n) { this.children.push(n); return n; } }),
      createTextNode: (t) => ({ textContent: t }),
      addEventListener: () => {},
    },
    window: {
      sidecar: { fetch: mockFetch },
      addEventListener: () => {},
    },
    getComputedStyle: () => ({ color: 'rgb(255, 255, 255)' }),
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    setTimeout: (fn, ms) => {
      const t = setTimeout(fn, ms);
      timers.push(t);
      return t;
    },
    clearTimeout,
    setInterval: () => 0,
    URLSearchParams,
    AbortController,
    Headers,
    Number,
    String,
    Boolean,
    Array,
    Math,
    Date,
    RegExp,
    JSON,
    Promise,
    Set,
    Error,
    Intl,
  };

  try {
    vm.runInNewContext(appJsCode, sandbox, { filename: 'app.js' });
    await new Promise((r) => setTimeout(r, 20));

    // Attach to initial broker, then click Stop -> Idle / Start / Saved / Stop disabled
    await getEl('btn-attach').dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getEl('status-text').textContent, 'Streaming');

    await getEl('btn-stop').dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getEl('status-text').textContent, 'Idle');
    assert.equal(getEl('btn-attach').textContent, 'Start');
    assert.equal(getEl('btn-stop').disabled, true);
    assert.equal(getEl('telemetry-label').textContent, 'Saved');

    // 1. New external streaming RAMDisk broker appears -> refreshTargets() must unstick from Idle
    currentTargets = [
      {
        targetKey: key,
        portUrl: `${key}?ign_set_control`,
        displayEndpoint: '127.0.0.1:3030',
        configuredBaud: 74880,
        saved: true,
        active: true,
        broker: {
          pid: 5678,
          state: 'streaming',
          baud: 74880,
          watcherCount: 2,
          watchers: [],
          bytesRx: 2048,
          linesLogged: 5,
          logStorage: 'ramdisk',
          logFile: 'R:\\plugins\\serial-monitor\\logs\\a.log',
        },
      },
    ];
    await getEl('refresh-btn').dispatch('click');
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(getEl('status-text').textContent, 'Running (Detached)');
    assert.equal(getEl('btn-attach').textContent, 'Attach');
    assert.equal(getEl('btn-attach').disabled, false);
    assert.equal(getEl('btn-stop').disabled, false);
    assert.equal(getEl('telemetry-label').textContent, '2w · 2.0 KB · RAM');

    // 2. Attach again, let /api/stream report 'stopped', then new unresponsive Disk broker appears
    await getEl('btn-attach').dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(streamWaitResolve);
    currentTargets = [
      {
        targetKey: key,
        portUrl: `${key}?ign_set_control`,
        displayEndpoint: '127.0.0.1:3030',
        configuredBaud: 74880,
        saved: true,
        active: true,
        broker: {
          pid: 9999,
          state: 'unresponsive',
          unresponsive: true,
          baud: 74880,
          watcherCount: 0,
          watchers: [],
          bytesRx: 0,
          linesLogged: 0,
          logStorage: 'disk',
          logFile: 'C:\\disk.log',
        },
      },
    ];
    streamWaitResolve({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, streamState: 'stopped', stateSeq: 3, seq: 1, lines: [] }),
    });
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(getEl('status-text').textContent, 'Unresponsive');
    assert.match(getEl('status-pill').className, /state-unresponsive/);
    assert.equal(getEl('btn-attach').textContent, 'Attach');
    assert.equal(getEl('btn-attach').disabled, true);
    assert.equal(getEl('btn-stop').disabled, false);
    assert.equal(getEl('telemetry-label').textContent, '0w · 0 B · Disk');
  } finally {
    for (const t of timers) clearTimeout(t);
  }
});

test('startSidecar serves /, /styles.css, /app.js with Cache-Control: no-store and ?v= cache-busting', async () => {
  const { root, appData } = createTempEnv();
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  let handle = null;

  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

    handle = await startSidecar({ webPort: 0, uiToken: 'test-tok' });
    assert.ok(Number.isInteger(handle.webPort) && handle.webPort > 0);

    const baseUrl = `http://127.0.0.1:${handle.webPort}`;
    const resRoot = await fetch(`${baseUrl}/`);
    assert.equal(resRoot.status, 200);
    assert.equal(resRoot.headers.get('cache-control'), 'no-store');
    assert.match(resRoot.headers.get('content-type') || '', /^text\/html\b/i);

    const html = await resRoot.text();
    const cssMatch = /href="(\/styles\.css\?v=([a-z0-9]+))"/i.exec(html);
    const jsMatch = /src="(\/app\.js\?v=([a-z0-9]+))"/i.exec(html);
    assert.ok(cssMatch, 'index HTML must inject ?v= query string on /styles.css');
    assert.ok(jsMatch, 'index HTML must inject ?v= query string on /app.js');
    assert.equal(renderIndexHtml(), html);

    for (const [assetPath, expectedCt] of [
      ['/styles.css', /^text\/css\b/i],
      [cssMatch[1], /^text\/css\b/i],
      ['/app.js', /^application\/javascript\b/i],
      [jsMatch[1], /^application\/javascript\b/i],
    ]) {
      const resAsset = await fetch(`${baseUrl}${assetPath}`);
      assert.equal(resAsset.status, 200, `${assetPath} should return 200`);
      assert.equal(resAsset.headers.get('cache-control'), 'no-store', `${assetPath} must have Cache-Control: no-store`);
      assert.match(resAsset.headers.get('content-type') || '', expectedCt);
      const body = await resAsset.text();
      assert.ok(body.length > 0);
    }
  } finally {
    if (handle) {
      await handle.close();
    }
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    if (prevExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
    rmSync(root, { recursive: true, force: true });
  }
});

test('listActiveBrokers safely cleans up stale mon_*.json while preserving malformed, replaced, and unprobed files', async () => {
  const { root, appData } = createTempEnv();
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevPy = process.env.SERIAL_MONITOR_PYTHON;
  const prevPath = process.env.PATH;

  const runtimeDir = join(appData, 'sidecar_data', 'serial-monitor', 'monitor', 'data', 'runtime');
  const locksDir = join(root, 'fake_ram', 'plugins', 'serial-monitor', '.locks');
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(locksDir, { recursive: true });

  const deadSrv = net.createServer();
  await new Promise((r) => deadSrv.listen(0, '127.0.0.1', r));
  const deadPort = deadSrv.address().port;
  await new Promise((r) => deadSrv.close(r));

  const victim = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    windowsHide: true,
    stdio: 'ignore',
  });

  // TCP server that replaces mon_replaced.json mid-probe before dropping the socket
  let replacedPath = '';
  const raceSrv = net.createServer((sock) => {
    if (replacedPath) {
      writeFileSync(
        replacedPath,
        JSON.stringify({
          pid: victim.pid,
          startFileTimeUtc: '999888777666555444',
          target_key: 'rfc2217://127.0.0.1:54334',
          port_url: 'rfc2217://127.0.0.1:54334?ign_set_control',
          ctrl_host: '127.0.0.1',
          ctrl_port: deadPort,
        }),
        'utf-8'
      );
    }
    sock.destroy();
  });
  await new Promise((r) => raceSrv.listen(0, '127.0.0.1', r));
  const racePort = raceSrv.address().port;

  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

    // 1. Dead PID -> mon_*.json and matching ram_lock_file are unlinked
    const deadMon = join(runtimeDir, 'mon_dead0001.json');
    const deadRamLock = join(locksDir, '999999-111111.json');
    writeFileSync(deadRamLock, JSON.stringify({ pid: 999999, startFileTimeUtc: '111111' }), 'utf-8');
    writeFileSync(
      deadMon,
      JSON.stringify({
        pid: 999999,
        startFileTimeUtc: '111111',
        target_key: 'rfc2217://127.0.0.1:54330',
        ctrl_host: '127.0.0.1',
        ctrl_port: deadPort,
        ram_lock_file: deadRamLock,
      }),
      'utf-8'
    );

    // 2. Mismatched startFileTimeUtc on live PID -> unlinked
    const mismatchMon = join(runtimeDir, 'mon_mismatch0002.json');
    writeFileSync(
      mismatchMon,
      JSON.stringify({
        pid: victim.pid,
        startFileTimeUtc: '123456789012345678',
        target_key: 'rfc2217://127.0.0.1:54331',
        ctrl_host: '127.0.0.1',
        ctrl_port: deadPort,
      }),
      'utf-8'
    );

    // 3. Missing startFileTimeUtc on live PID -> unlinked
    const missingFtMon = join(runtimeDir, 'mon_missingft0003.json');
    writeFileSync(
      missingFtMon,
      JSON.stringify({
        pid: victim.pid,
        target_key: 'rfc2217://127.0.0.1:54332',
        ctrl_host: '127.0.0.1',
        ctrl_port: deadPort,
      }),
      'utf-8'
    );

    // 4. Malformed JSON -> preserved
    const malformedMon = join(runtimeDir, 'mon_malformed0004.json');
    writeFileSync(malformedMon, '{not valid json', 'utf-8');

    // 5. Mid-probe replacement -> compare-before-unlink preserves replaced file
    replacedPath = join(runtimeDir, 'mon_replaced0005.json');
    writeFileSync(
      replacedPath,
      JSON.stringify({
        pid: 999998,
        startFileTimeUtc: '111111',
        target_key: 'rfc2217://127.0.0.1:54334',
        ctrl_host: '127.0.0.1',
        ctrl_port: racePort,
      }),
      'utf-8'
    );

    assert.deepEqual(await listActiveBrokers(), []);
    assert.equal(existsSync(deadMon), false, 'dead PID mon_*.json should be unlinked');
    assert.equal(existsSync(deadRamLock), false, 'matching dead ram_lock_file should be unlinked');
    assert.equal(existsSync(mismatchMon), false, 'mismatched startFileTimeUtc mon_*.json should be unlinked');
    assert.equal(existsSync(missingFtMon), false, 'missing startFileTimeUtc mon_*.json should be unlinked');
    assert.equal(existsSync(malformedMon), true, 'malformed mon_*.json must be preserved');
    assert.equal(existsSync(replacedPath), true, 'mid-probe replaced mon_*.json must be preserved');

    // 6. Both Python and PowerShell probes fail on live PID (!probe.ok) -> mon_*.json must be preserved
    const unprobedMon = join(runtimeDir, 'mon_unprobed0006.json');
    writeFileSync(
      unprobedMon,
      JSON.stringify({
        pid: victim.pid,
        startFileTimeUtc: '123456789012345678',
        target_key: 'rfc2217://127.0.0.1:54335',
        ctrl_host: '127.0.0.1',
        ctrl_port: deadPort,
      }),
      'utf-8'
    );
    process.env.SERIAL_MONITOR_PYTHON = process.execPath;
    process.env.PATH = root; // empty temp dir: powershell.exe cannot spawn -> probe.ok === false
    assert.deepEqual(await listActiveBrokers(), []);
    assert.equal(existsSync(unprobedMon), true, 'mon_*.json must be preserved when !probe.ok');
    assert.equal(existsSync(malformedMon), true);
  } finally {
    await new Promise((r) => raceSrv.close(r));
    if (victim.exitCode === null) victim.kill();
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevPy === undefined) delete process.env.SERIAL_MONITOR_PYTHON;
    else process.env.SERIAL_MONITOR_PYTHON = prevPy;
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    if (prevExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
    rmSync(root, { recursive: true, force: true });
  }
});

test('normalizeTargetInput validates/normalizes targets and POST /api/detach detaches cleanly', async () => {
  const n1 = normalizeTargetInput({ host: '192.168.1.50:3030', baud: 115200, nickname: 'Board 1' });
  assert.equal(n1.portUrl, 'rfc2217://192.168.1.50:3030?ign_set_control');
  assert.equal(n1.targetKey, 'rfc2217://192.168.1.50:3030');
  assert.equal(n1.baud, 115200);
  assert.equal(n1.nickname, 'Board 1');

  const n2 = normalizeTargetInput({ host: 'com4' });
  assert.equal(n2.portUrl, 'COM4');
  assert.equal(n2.targetKey, 'com4');
  assert.equal(n2.isRemote, false);

  const n3 = normalizeTargetInput({ host: 'rfc2217://esp1.local:4000' });
  assert.equal(n3.portUrl, 'rfc2217://esp1.local:4000?ign_set_control');

  assert.throws(() => normalizeTargetInput({ host: '' }), /Host\/IP \(or COM port\) is required/);
  assert.throws(() => normalizeTargetInput({ host: 'bad host/name' }), /Invalid host/);
  assert.throws(() => normalizeTargetInput({ host: '192.168.1.50', port: '70000' }), /TCP port must be between 1 and 65535/);
  assert.throws(() => normalizeTargetInput({ host: '192.168.1.50', baud: 100 }), /Baud rate must be an integer/);

  const { root, appData } = createTempEnv();
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  let handle = null;
  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    handle = await startSidecar({ webPort: 0, uiToken: 'detach-tok' });
    const baseUrl = `http://127.0.0.1:${handle.webPort}`;

    const det1 = await fetch(`${baseUrl}/api/detach`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sidecar-token': 'detach-tok' },
      body: JSON.stringify({ targetKey: 'rfc2217://127.0.0.1:3030', clientId: 'c1' }),
    });
    assert.equal(det1.status, 200);
    const j1 = await det1.json();
    assert.equal(j1.ok, true);
    assert.ok(Array.isArray(j1.targets));

    const det2 = await fetch(`${baseUrl}/api/detach`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sidecar-token': 'detach-tok' },
      body: JSON.stringify({ clientId: 'c1' }),
    });
    assert.equal(det2.status, 200);
    const j2 = await det2.json();
    assert.equal(j2.ok, true);
  } finally {
    if (handle) await handle.close();
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    if (prevExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
    rmSync(root, { recursive: true, force: true });
  }
});

test('sortTargets / normalizeSortConfig / compareEndpoints maintain deterministic order ignoring active/uiAttached', () => {
  assert.deepEqual(normalizeSortConfig(), { sortBy: 'endpoint', sortDir: 'asc' });
  assert.deepEqual(normalizeSortConfig({ sortBy: 'NICKNAME', sortDir: 'DESC' }), { sortBy: 'nickname', sortDir: 'desc' });
  assert.deepEqual(normalizeSortConfig({ sortBy: 'bogus', sortDir: 'sideways' }), { sortBy: 'endpoint', sortDir: 'asc' });

  const sample = [
    { targetKey: 'com12', isRemote: false, host: 'COM12', port: null, displayEndpoint: 'COM12', nickname: 'Board 2', active: true, uiAttached: true },
    { targetKey: 'com4', isRemote: false, host: 'COM4', port: null, displayEndpoint: 'COM4', nickname: 'Board 10', active: false, uiAttached: false },
    { targetKey: 'rfc2217://bench-10.local:3030', isRemote: true, host: 'bench-10.local', port: 3030, displayEndpoint: 'bench-10.local:3030', nickname: '', active: true, uiAttached: false },
    { targetKey: 'rfc2217://bench-2.local:3030', isRemote: true, host: 'bench-2.local', port: 3030, displayEndpoint: 'bench-2.local:3030', nickname: 'alpha', active: false, uiAttached: false },
    { targetKey: 'rfc2217://192.168.1.10:3030', isRemote: true, host: '192.168.1.10', port: 3030, displayEndpoint: '192.168.1.10:3030', nickname: 'Alpha', active: false, uiAttached: false },
    { targetKey: 'rfc2217://192.168.1.2:10000', isRemote: true, host: '192.168.1.2', port: 10000, displayEndpoint: '192.168.1.2:10000', nickname: '', active: true, uiAttached: true },
    { targetKey: 'rfc2217://192.168.1.2:3040', isRemote: true, host: '192.168.1.2', port: 3040, displayEndpoint: '192.168.1.2:3040', nickname: 'Board 1', active: false, uiAttached: false },
    { targetKey: 'rfc2217://192.168.1.2:3030', isRemote: true, host: '192.168.1.2', port: 3030, displayEndpoint: '192.168.1.2:3030', nickname: 'Board 1', active: true, uiAttached: false },
    { targetKey: 'rfc2217://10.0.0.2:3030', isRemote: true, host: '10.0.0.2', port: 3030, displayEndpoint: '10.0.0.2:3030', nickname: 'Zeta', active: false, uiAttached: false },
  ];

  // Endpoint ascending: IPv4 numeric (host then port) -> hostname natural -> COM natural
  const epAsc = sortTargets(sample, { sortBy: 'endpoint', sortDir: 'asc' }).map((t) => t.targetKey);
  assert.deepEqual(epAsc, [
    'rfc2217://10.0.0.2:3030',
    'rfc2217://192.168.1.2:3030',
    'rfc2217://192.168.1.2:3040',
    'rfc2217://192.168.1.2:10000',
    'rfc2217://192.168.1.10:3030',
    'rfc2217://bench-2.local:3030',
    'rfc2217://bench-10.local:3030',
    'com4',
    'com12',
  ]);

  // Endpoint descending: exact reverse
  const epDesc = sortTargets(sample, { sortBy: 'endpoint', sortDir: 'desc' }).map((t) => t.targetKey);
  assert.deepEqual(epDesc, [...epAsc].reverse());

  // Nickname ascending: natural case-insensitive, equal nicknames tie-break by endpoint asc, unnamed last by endpoint asc
  const nickAsc = sortTargets(sample, { sortBy: 'nickname', sortDir: 'asc' }).map((t) => t.targetKey);
  assert.deepEqual(nickAsc, [
    'rfc2217://192.168.1.10:3030', // Alpha
    'rfc2217://bench-2.local:3030', // alpha (tie-break endpoint asc)
    'rfc2217://192.168.1.2:3030', // Board 1
    'rfc2217://192.168.1.2:3040', // Board 1
    'com12', // Board 2
    'com4', // Board 10
    'rfc2217://10.0.0.2:3030', // Zeta
    'rfc2217://192.168.1.2:10000', // unnamed
    'rfc2217://bench-10.local:3030', // unnamed
  ]);

  // Nickname descending: named reversed (ties still tie-break by endpoint asc), unnamed STILL last by endpoint asc
  const nickDesc = sortTargets(sample, { sortBy: 'nickname', sortDir: 'desc' }).map((t) => t.targetKey);
  assert.deepEqual(nickDesc, [
    'rfc2217://10.0.0.2:3030', // Zeta
    'com4', // Board 10
    'com12', // Board 2
    'rfc2217://192.168.1.2:3030', // Board 1
    'rfc2217://192.168.1.2:3040', // Board 1
    'rfc2217://192.168.1.10:3030', // Alpha
    'rfc2217://bench-2.local:3030', // alpha
    'rfc2217://192.168.1.2:10000', // unnamed
    'rfc2217://bench-10.local:3030', // unnamed
  ]);

  // Antisymmetry check across all pairs
  for (let i = 0; i < sample.length; i++) {
    for (let j = 0; j < sample.length; j++) {
      const cij = Math.sign(compareEndpoints(sample[i], sample[j]));
      const cji = Math.sign(compareEndpoints(sample[j], sample[i]));
      assert.equal(cij + cji, 0, 'compareEndpoints must be antisymmetric');
    }
  }
});

test('GET /api/targets and POST /api/targets/sort persist sort order and reject invalid inputs', async () => {
  const { root, appData } = createTempEnv();
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  let handle = null;

  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    handle = await startSidecar({ webPort: 0, uiToken: 'sort-tok' });
    const baseUrl = `http://127.0.0.1:${handle.webPort}`;
    const headers = { 'Content-Type': 'application/json', 'x-sidecar-token': 'sort-tok' };

    // Default sort config
    const initialRes = await fetch(`${baseUrl}/api/targets`, { headers: { 'x-sidecar-token': 'sort-tok' } });
    assert.equal(initialRes.status, 200);
    const initialJson = await initialRes.json();
    assert.equal(initialJson.sortBy, 'endpoint');
    assert.equal(initialJson.sortDir, 'asc');

    // Seed targets
    await fetch(`${baseUrl}/api/targets/save`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ host: '192.168.56.40', port: 3040, baud: 74880, nickname: 'Alpha' }),
    });
    await fetch(`${baseUrl}/api/targets/save`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ host: '192.168.56.40', port: 3030, baud: 74880, nickname: 'Zulu' }),
    });

    // Default endpoint asc: 3030 before 3040
    const epRes = await fetch(`${baseUrl}/api/targets`, { headers: { 'x-sidecar-token': 'sort-tok' } });
    const epJson = await epRes.json();
    assert.deepEqual(
      epJson.targets.map((t) => t.displayEndpoint),
      ['192.168.56.40:3030', '192.168.56.40:3040']
    );

    // Invalid sortBy / sortDir -> 400
    const badBy = await fetch(`${baseUrl}/api/targets/sort`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sortBy: 'active' }),
    });
    assert.equal(badBy.status, 400);

    const badDir = await fetch(`${baseUrl}/api/targets/sort`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sortDir: 'random' }),
    });
    assert.equal(badDir.status, 400);

    // Sort by nickname asc -> Alpha (3040) before Zulu (3030)
    const nickRes = await fetch(`${baseUrl}/api/targets/sort`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sortBy: 'nickname', sortDir: 'asc' }),
    });
    assert.equal(nickRes.status, 200);
    const nickJson = await nickRes.json();
    assert.equal(nickJson.sortBy, 'nickname');
    assert.equal(nickJson.sortDir, 'asc');
    assert.deepEqual(
      nickJson.targets.map((t) => t.displayEndpoint),
      ['192.168.56.40:3040', '192.168.56.40:3030']
    );

    // Verify persisted to state.json
    const stateFile = join(appData, 'sidecar_data', 'serial-monitor', 'monitor', 'data', 'state.json');
    const savedState = JSON.parse(readFileSync(stateFile, 'utf-8'));
    assert.equal(savedState.sortBy, 'nickname');
    assert.equal(savedState.sortDir, 'asc');

    // Flip to desc
    const descRes = await fetch(`${baseUrl}/api/targets/sort`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sortDir: 'desc' }),
    });
    const descJson = await descRes.json();
    assert.equal(descJson.sortBy, 'nickname');
    assert.equal(descJson.sortDir, 'desc');
    assert.deepEqual(
      descJson.targets.map((t) => t.displayEndpoint),
      ['192.168.56.40:3030', '192.168.56.40:3040']
    );
  } finally {
    if (handle) await handle.close();
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    if (prevExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
    rmSync(root, { recursive: true, force: true });
  }
});

test('app.js preserves target chip order when attaching/switching and persists sort control changes', async () => {
  const appJsCode = readFileSync(join(REPO_ROOT, 'sidecars', 'monitor', 'app.js'), 'utf-8');
  const key1 = 'rfc2217://192.168.56.40:3030';
  const key2 = 'rfc2217://192.168.56.40:3040';

  function makeClassList(initial = []) {
    const set = new Set(initial);
    return {
      add: (...cls) => cls.forEach((c) => set.add(c)),
      remove: (...cls) => cls.forEach((c) => set.delete(c)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (set.has(c)) set.delete(c);
          else set.add(c);
        } else if (force) set.add(c);
        else set.delete(c);
      },
      contains: (c) => set.has(c),
      toString: () => Array.from(set).join(' '),
    };
  }

  function makeElement(tag = 'div', id = '') {
    const listeners = new Map();
    const children = [];
    let _text = '';
    let _className = '';
    let _classList = makeClassList();
    const el = {
      tagName: tag.toUpperCase(),
      id,
      title: '',
      value: '',
      disabled: false,
      style: {},
      dataset: {},
      clientWidth: 800,
      clientHeight: 600,
      scrollTop: 0,
      scrollHeight: 0,
      children,
      get textContent() {
        return _text;
      },
      set textContent(val) {
        _text = String(val ?? '');
        if (_text === '') children.length = 0;
      },
      get childElementCount() {
        return children.length;
      },
      get firstElementChild() {
        return children[0] || null;
      },
      get className() {
        return _className;
      },
      set className(val) {
        _className = String(val || '');
        _classList = makeClassList(_className.split(/\s+/).filter(Boolean));
      },
      get classList() {
        return {
          add: (...cls) => {
            _classList.add(...cls);
            _className = _classList.toString();
          },
          remove: (...cls) => {
            _classList.remove(...cls);
            _className = _classList.toString();
          },
          toggle: (c, f) => {
            _classList.toggle(c, f);
            _className = _classList.toString();
          },
          contains: (c) => _classList.contains(c),
        };
      },
      setAttribute: () => {},
      appendChild: (node) => {
        if (node && node._isFragment) {
          children.push(...node.children);
        } else {
          children.push(node);
        }
        return node;
      },
      remove: () => {},
      querySelector: () => null,
      focus: () => {},
      select: () => {},
      addEventListener: (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch: async (type, ev = {}) => {
        for (const fn of listeners.get(type) || []) {
          await fn({ preventDefault: () => {}, ...ev });
        }
      },
    };
    return el;
  }

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement('div', id));
    return elements.get(id);
  };
  for (const id of [
    'header-badge', 'target-row', 'target-strip', 'target-sort', 'sort-key-label', 'sort-key-select', 'sort-dir-btn',
    'empty-state', 'monitor-section', 'status-pill', 'status-text', 'endpoint-summary', 'telemetry-label',
    'btn-attach', 'btn-reboot', 'btn-pause', 'btn-mark', 'btn-stop', 'mark-form', 'mark-input', 'mark-cancel',
    'target-drawer', 'toggle-drawer-btn', 'edit-target-btn', 'edit-prev-key', 'cfg-host', 'cfg-port',
    'cfg-port-sep', 'cfg-baud-select', 'cfg-baud-custom', 'cfg-nickname', 'cfg-delete-btn', 'cfg-cancel-btn',
    'cfg-save-btn', 'cfg-connect-btn', 'filter-input', 'filter-count', 'filter-clear', 'toggle-filter',
    'toggle-ts', 'toggle-wrap', 'btn-clear', 'log-viewport', 'follow-pill', 'toast', 'refresh-btn',
  ]) {
    getEl(id);
  }

  const targets = [
    {
      targetKey: key1,
      portUrl: `${key1}?ign_set_control`,
      isRemote: true,
      host: '192.168.56.40',
      port: 3030,
      displayEndpoint: '192.168.56.40:3030',
      configuredBaud: 74880,
      nickname: 'Zulu Board',
      saved: true,
      active: false,
      uiAttached: false,
      broker: null,
    },
    {
      targetKey: key2,
      portUrl: `${key2}?ign_set_control`,
      isRemote: true,
      host: '192.168.56.40',
      port: 3040,
      displayEndpoint: '192.168.56.40:3040',
      configuredBaud: 74880,
      nickname: 'Alpha Board',
      saved: true,
      active: true,
      uiAttached: true,
      broker: { pid: 2002, state: 'streaming', baud: 74880, watcherCount: 1, watchers: [], bytesRx: 64, linesLogged: 1 },
    },
  ];

  const sortPosts = [];
  let serverSortBy = 'endpoint';
  let serverSortDir = 'asc';

  const mockFetch = async (path, options = {}) => {
    const urlPath = String(path).split('?')[0];
    if (urlPath === '/api/targets') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          targets,
          lastSelectedTargetKey: key1,
          sortBy: serverSortBy,
          sortDir: serverSortDir,
        }),
      };
    }
    if (urlPath === '/api/targets/sort') {
      const body = JSON.parse(options.body || '{}');
      sortPosts.push(body);
      serverSortBy = body.sortBy;
      serverSortDir = body.sortDir;
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, sortBy: serverSortBy, sortDir: serverSortDir, targets }),
      };
    }
    if (urlPath === '/api/stream') {
      return await new Promise((resolve) => {
        if (options.signal) {
          options.signal.addEventListener('abort', () => {
            resolve({ ok: true, status: 200, json: async () => ({ ok: true, streamState: 'detached', stateSeq: 2, seq: 1, lines: [] }) });
          });
        }
      });
    }
    if (urlPath === '/api/connect') {
      const body = JSON.parse(options.body || '{}');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          targets,
          snapshot: { targetKey: body.targetKey, sessionId: 's1', streamState: 'attached', stateSeq: 1, seq: 1, lines: [], broker: targets[1].broker },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, targets }) };
  };

  const chipTitles = () =>
    getEl('target-strip').children.map((chip) => chip.children.find((c) => c.className === 'chip-title')?.textContent);

  const timers = [];
  const sandbox = {
    document: {
      documentElement: makeElement('html', 'html'),
      visibilityState: 'visible',
      activeElement: null,
      getElementById: getEl,
      createElement: (tag) => makeElement(tag),
      createDocumentFragment: () => ({ _isFragment: true, children: [], appendChild(n) { this.children.push(n); return n; } }),
      createTextNode: (t) => ({ textContent: t }),
      addEventListener: () => {},
    },
    window: { sidecar: { fetch: mockFetch }, addEventListener: () => {} },
    getComputedStyle: () => ({ color: 'rgb(255, 255, 255)' }),
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    setTimeout: (fn, ms) => {
      const t = setTimeout(fn, ms);
      timers.push(t);
      return t;
    },
    clearTimeout,
    setInterval: () => 0,
    URLSearchParams,
    AbortController,
    Headers,
    Number,
    String,
    Boolean,
    Array,
    Math,
    Date,
    RegExp,
    JSON,
    Promise,
    Set,
    Error,
    Intl,
  };

  try {
    vm.runInNewContext(appJsCode, sandbox, { filename: 'app.js' });
    await new Promise((r) => setTimeout(r, 20));

    // Endpoint asc keeps Zulu (3030) before Alpha (3040) even though Alpha is active & uiAttached
    assert.deepEqual(chipTitles(), ['Zulu Board', 'Alpha Board']);
    assert.equal(getEl('sort-key-label').textContent, 'IP / Host');
    assert.equal(getEl('sort-dir-btn').textContent, '↑');

    // Click Alpha chip (attaches) -> order stays fixed!
    await getEl('target-strip').children[1].dispatch('click');
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(chipTitles(), ['Zulu Board', 'Alpha Board']);

    // Switch sort key to nickname -> Alpha Board first, POST /api/targets/sort sent
    getEl('sort-key-select').value = 'nickname';
    await getEl('sort-key-select').dispatch('change');
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(chipTitles(), ['Alpha Board', 'Zulu Board']);
    assert.equal(getEl('sort-key-label').textContent, 'Nickname');
    assert.deepEqual(sortPosts[0], { sortBy: 'nickname', sortDir: 'asc' });

    // Toggle sort direction -> descending, Zulu Board first
    await getEl('sort-dir-btn').dispatch('click');
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(chipTitles(), ['Zulu Board', 'Alpha Board']);
    assert.equal(getEl('sort-dir-btn').textContent, '↓');
    assert.deepEqual(sortPosts[1], { sortBy: 'nickname', sortDir: 'desc' });
  } finally {
    for (const t of timers) clearTimeout(t);
  }
});
