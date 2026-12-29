import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { registerOrderedTests } from '../shared/test/orderGuard.mjs';
import { getAntigravityAppDataDir } from '../shared/js/dataDir.mjs';
import { writeJsonAtomicSync } from '../shared/js/fsAtomic.mjs';
import {
  BUNDLED_SCRIPT_PATH,
  _resetPythonDiscoveryCacheForTest,
  buildCliChildEnv,
  discoverPythonExecutable,
  resolveBrokerPaths,
  resolveDataDir,
} from '../sidecars/monitor/paths.mjs';
import * as targetsMod from '../sidecars/monitor/targets.mjs';
import {
  DEFAULT_BAUD,
  HttpError,
  canonicalTargetKey,
  describeEndpoint,
  ensureIgnSetControl,
  normalizeSortConfig,
  normalizeTargetInput,
  parseValidBaud,
  parseValidTcpPort,
} from '../sidecars/monitor/targets.mjs';
import {
  ensureBroker,
  findActiveBroker,
  indexActiveBrokersByKey,
  listActiveBrokers,
} from '../sidecars/monitor/brokerIpc.mjs';
import { createStateStore } from '../sidecars/monitor/stateStore.mjs';
import { BrokerStreamManager } from '../sidecars/monitor/streamManager.mjs';
import * as uiApiMod from '../sidecars/monitor/uiApi.mjs';
import { buildMergedTargets, renderIndexHtml } from '../sidecars/monitor/uiApi.mjs';
import { createSidecarApp, startSidecar } from '../sidecars/monitor/main.mjs';
import { SidecarApp as MockSdkSidecarApp, Response as MockSdkResponse } from '../shared/test/mockSidecarSdk.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');
const TOOLS_DIR = join(REPO_ROOT, 'tools');
const SERIAL_MONITOR_PY = join(TOOLS_DIR, 'serial_monitor.py');

function createTempEnv() {
  const root = mkdtempSync(join(tmpdir(), 'smon_api_test_'));
  const appData = join(root, 'app_data');
  mkdirSync(appData, { recursive: true });
  return { root, appData };
}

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

registerOrderedTests(
  test,
  [
    {
      name: 'paths.mjs: getAntigravityAppDataDir / resolveDataDir / buildCliChildEnv / sync resolveBrokerPaths / async discoverPythonExecutable',
      fn: async () => {
  const { root, appData } = createTempEnv();
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevPy = process.env.SERIAL_MONITOR_PYTHON;
  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    delete process.env.SERIAL_MONITOR_PYTHON;

    assert.equal(getAntigravityAppDataDir(), appData);
    const expectedData = join(appData, 'sidecar_data', 'serial-monitor', 'monitor', 'data');
    assert.equal(resolveDataDir(), expectedData);

    const pathsInfo = resolveBrokerPaths();
    assert.equal(typeof pathsInfo, 'object');
    assert.equal(typeof pathsInfo.then, 'undefined', 'resolveBrokerPaths() must be strictly synchronous');
    assert.equal(pathsInfo.runtimeDir, join(expectedData, 'runtime'));
    assert.equal(pathsInfo.bundledScriptPath, BUNDLED_SCRIPT_PATH);

    const customExecDir = join(root, 'CustomMonitorExe');
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = customExecDir;
    assert.equal(resolveDataDir(), customExecDir);

    const childEnv = buildCliChildEnv();
    assert.equal(childEnv.ANTIGRAVITY_EXECUTABLE_DATA_DIR, customExecDir);
    assert.equal(childEnv.ANTIGRAVITY_APP_DATA_DIR, appData);

    const foreignExecDir = join(root, 'sidecar_data', 'cached-ram-build', 'manager', 'data');
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = foreignExecDir;
    const foreignChildEnv = buildCliChildEnv();
    assert.equal(foreignChildEnv.ANTIGRAVITY_EXECUTABLE_DATA_DIR, undefined);
    assert.equal(foreignChildEnv.ANTIGRAVITY_APP_DATA_DIR, appData);

    // When ANTIGRAVITY_APP_DATA_DIR is unset but ANTIGRAVITY_EXECUTABLE_DATA_DIR points to serial-monitor's data dir
    delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = expectedData;
    const derivedEnv = buildCliChildEnv();
    assert.equal(derivedEnv.ANTIGRAVITY_EXECUTABLE_DATA_DIR, expectedData);
    assert.equal(derivedEnv.ANTIGRAVITY_APP_DATA_DIR, appData);

    // When ANTIGRAVITY_APP_DATA_DIR is whitespace-only, trim and derive properly
    process.env.ANTIGRAVITY_APP_DATA_DIR = '   ';
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = expectedData;
    const wsDerivedEnv = buildCliChildEnv();
    assert.equal(wsDerivedEnv.ANTIGRAVITY_EXECUTABLE_DATA_DIR, expectedData);
    assert.equal(wsDerivedEnv.ANTIGRAVITY_APP_DATA_DIR, appData);

    // Whitespace-only ANTIGRAVITY_APP_DATA_DIR with unset ANTIGRAVITY_EXECUTABLE_DATA_DIR must not leak whitespace
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    process.env.ANTIGRAVITY_APP_DATA_DIR = '  \t  ';
    const wsDefaultEnv = buildCliChildEnv();
    assert.equal(wsDefaultEnv.ANTIGRAVITY_APP_DATA_DIR, getAntigravityAppDataDir());

    // Async discoverPythonExecutable deduplicates concurrent cold-start probes and honors SERIAL_MONITOR_PYTHON override
    _resetPythonDiscoveryCacheForTest();
    const p1 = discoverPythonExecutable();
    const p2 = discoverPythonExecutable();
    assert.equal(p1, p2, 'concurrent cold-start discoverPythonExecutable() calls must share one in-flight probe');
    const [py1, py2] = await Promise.all([p1, p2]);
    assert.equal(py1, py2);
    assert.ok(py1);

    process.env.SERIAL_MONITOR_PYTHON = process.execPath;
    assert.equal(
      await discoverPythonExecutable(),
      process.execPath,
      'SERIAL_MONITOR_PYTHON must override cached Python executable immediately'
    );
    assert.equal(resolveBrokerPaths().pythonExe, process.execPath);
  } finally {
    if (prevPy === undefined) delete process.env.SERIAL_MONITOR_PYTHON;
    else process.env.SERIAL_MONITOR_PYTHON = prevPy;
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    if (prevExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
    rmSync(root, { recursive: true, force: true });
  }
      },
    },
    {
      name: 'brokerIpc.mjs & uiApi.mjs: listActiveBrokers, findActiveBroker, indexActiveBrokersByKey, and buildMergedTargets discover Python broker across differing TEMP dirs',
      fn: async () => {
  const { root, appData } = createTempEnv();
  const tempA = join(root, 'tempA');
  const tempB = join(root, 'tempB');
  mkdirSync(tempA, { recursive: true });
  mkdirSync(tempB, { recursive: true });

  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevTemp = process.env.TEMP;
  const prevTmp = process.env.TMP;
  const py = await discoverPythonExecutable();

  const mockSockets = new Set();
  const mockSrv = net.createServer((sock) => {
    mockSockets.add(sock);
    sock.on('close', () => mockSockets.delete(sock));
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
    const stateStore = createStateStore(join(appData, 'sidecar_data', 'serial-monitor', 'monitor', 'data', 'state.json'));

    execFileSync(py, [SERIAL_MONITOR_PY, 'ensure', '--port', portUrl, '--idle-timeout', '30'], {
      env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData, TEMP: tempA, TMP: tempA },
      windowsHide: true,
      timeout: 15_000,
    });

    process.env.TEMP = tempB;
    process.env.TMP = tempB;

    const brokers = await listActiveBrokers();
    assert.equal(brokers.length, 1);
    assert.equal(brokers[0].target_key, key);
    assert.equal(brokers[0].log_storage, 'disk');
    assert.equal(brokers[0].unresponsive, false);

    const indexed = indexActiveBrokersByKey(brokers);
    assert.equal(indexed.get(key)?.pid, brokers[0].pid);

    const found = await findActiveBroker(portUrl);
    assert.ok(found);
    assert.equal(found.pid, brokers[0].pid);

    const targets = await buildMergedTargets({ stateStore, streamManager: mgr, activeBrokers: brokers });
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
    try {
      execFileSync(py, [SERIAL_MONITOR_PY, 'stop', '--port', portUrl], {
        env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData },
        windowsHide: true,
        timeout: 5_000,
      });
    } catch {
      // already stopped
    }
    for (const s of mockSockets) s.destroy();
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
      },
    },
    {
      name: 'brokerIpc.mjs: listActiveBrokers surfaces live unresponsive broker and stop falls back to serial_monitor.py stop',
      fn: async () => {
  const { root, appData } = createTempEnv();
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const py = await discoverPythonExecutable();

  const portUrl = 'rfc2217://127.0.0.1:54321?ign_set_control';
  const key = canonicalTargetKey(portUrl);
  const runtimeDir = join(appData, 'sidecar_data', 'serial-monitor', 'monitor', 'data', 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  const statePath = join(runtimeDir, 'mon_deadbeef00000001.json');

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
    const stateStore = createStateStore(join(appData, 'sidecar_data', 'serial-monitor', 'monitor', 'data', 'state.json'));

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

    const targets = await buildMergedTargets({ stateStore, streamManager: mgr, activeBrokers: brokers });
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
    if (child.exitCode === null) child.kill();
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    if (prevExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
    rmSync(root, { recursive: true, force: true });
  }
      },
    },
    {
      name: 'brokerIpc.mjs: _probe-pid invokes BUNDLED_SCRIPT_PATH even when SERIAL_MONITOR_SCRIPT points to a dummy script',
      fn: async () => {
  const { root, appData } = createTempEnv();
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevScript = process.env.SERIAL_MONITOR_SCRIPT;
  const prevPath = process.env.PATH;

  const runtimeDir = join(appData, 'sidecar_data', 'serial-monitor', 'monitor', 'data', 'runtime');
  mkdirSync(runtimeDir, { recursive: true });

  const deadSrv = net.createServer();
  await new Promise((r) => deadSrv.listen(0, '127.0.0.1', r));
  const deadPort = deadSrv.address().port;
  await new Promise((r) => deadSrv.close(r));

  const victim = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    windowsHide: true,
    stdio: 'ignore',
  });

  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

    const py = await discoverPythonExecutable();
    const victimFt = queryPidFiletime(py, victim.pid);
    assert.ok(/^\d+$/.test(victimFt));

    const dummyScript = join(root, 'dummy_serial_monitor.py');
    writeFileSync(dummyScript, 'import sys\nsys.stderr.write("dummy should not be used\\n")\nsys.exit(99)\n', 'utf-8');
    process.env.SERIAL_MONITOR_SCRIPT = dummyScript;
    // Strip PATH so powershell.exe fallback cannot spawn; only BUNDLED_SCRIPT_PATH _probe-pid can prove liveness
    process.env.PATH = root;

    const monPath = join(runtimeDir, 'mon_probepid0001.json');
    writeFileSync(
      monPath,
      JSON.stringify({
        pid: victim.pid,
        startFileTimeUtc: victimFt,
        target_key: 'rfc2217://127.0.0.1:54395',
        port_url: 'rfc2217://127.0.0.1:54395?ign_set_control',
        ctrl_host: '127.0.0.1',
        ctrl_port: deadPort,
      }),
      'utf-8'
    );

    const brokers = await listActiveBrokers({ cleanupStale: false });
    assert.equal(brokers.length, 1, '_probe-pid must use BUNDLED_SCRIPT_PATH even when SERIAL_MONITOR_SCRIPT is overridden');
    assert.equal(brokers[0].pid, victim.pid);
    assert.equal(brokers[0].unresponsive, true);
  } finally {
    if (victim.exitCode === null) victim.kill();
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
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
      name: 'brokerIpc.mjs: ensureBroker reuses valid broker JSON stdout directly and falls back when stdout is malformed',
      fn: async () => {
  const { root, appData } = createTempEnv();
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevScript = process.env.SERIAL_MONITOR_SCRIPT;
  const py = await discoverPythonExecutable();
  const runtimeDir = join(appData, 'sidecar_data', 'serial-monitor', 'monitor', 'data', 'runtime');
  mkdirSync(runtimeDir, { recursive: true });

  const pingSockets = new Set();
  const pingSrv = net.createServer((sock) => {
    pingSockets.add(sock);
    sock.on('close', () => pingSockets.delete(sock));
    sock.on('data', () => {
      sock.end(JSON.stringify({ ok: true, state: 'streaming', lines_logged: 0, bytes_rx: 0, watcher_count: 0, watchers: [] }) + '\n');
    });
    sock.on('error', () => {});
  });
  await new Promise((r) => pingSrv.listen(0, '127.0.0.1', r));
  const pingPort = pingSrv.address().port;

  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

    // 1. Valid JSON on stdout without writing mon_*.json -> reused directly!
    const directScript = join(root, 'direct_ensure.py');
    const portUrl1 = 'rfc2217://127.0.0.1:54381?ign_set_control';
    writeFileSync(
      directScript,
      `import json, sys\nprint(json.dumps({"target_key": "rfc2217://127.0.0.1:54381", "port_url": ${JSON.stringify(portUrl1)}, "ctrl_host": "127.0.0.1", "ctrl_port": 54381, "pid": 44444, "state": "streaming"}))\n`,
      'utf-8'
    );
    process.env.SERIAL_MONITOR_SCRIPT = directScript;
    const directRes = await ensureBroker({ portUrl: portUrl1, baud: 115200 });
    assert.equal(directRes.pid, 44444);
    assert.equal(directRes.ctrl_port, 54381);

    // 2. Malformed stdout while mon_*.json exists -> falls back to findActiveBroker()
    const portUrl2 = 'rfc2217://127.0.0.1:54382?ign_set_control';
    const key2 = canonicalTargetKey(portUrl2);
    const ft = queryPidFiletime(py, process.pid);
    const fallbackScript = join(root, 'fallback_ensure.py');
    const monPath = join(runtimeDir, 'mon_fallback_ensure.json');
    writeFileSync(
      fallbackScript,
      `import json, sys\nwith open(${JSON.stringify(monPath)}, "w", encoding="utf-8") as fh:\n    json.dump({"pid": ${process.pid}, "startFileTimeUtc": ${JSON.stringify(ft)}, "target_key": ${JSON.stringify(key2)}, "port_url": ${JSON.stringify(portUrl2)}, "ctrl_host": "127.0.0.1", "ctrl_port": ${pingPort}}, fh)\nprint("not-json-output")\n`,
      'utf-8'
    );
    process.env.SERIAL_MONITOR_SCRIPT = fallbackScript;
    const fallbackRes = await ensureBroker({ portUrl: portUrl2, baud: 74880 });
    assert.equal(fallbackRes.pid, process.pid);
    assert.equal(fallbackRes.ctrl_port, pingPort);
  } finally {
    for (const s of pingSockets) s.destroy();
    await new Promise((r) => pingSrv.close(r));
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
      name: 'brokerIpc.mjs: listActiveBrokers rejects mismatched or missing startFileTimeUtc even when SERIAL_MONITOR_PYTHON fails',
      fn: async () => {
  const { root, appData } = createTempEnv();
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevPy = process.env.SERIAL_MONITOR_PYTHON;

  const runtimeDir = join(appData, 'sidecar_data', 'serial-monitor', 'monitor', 'data', 'runtime');
  mkdirSync(runtimeDir, { recursive: true });

  const deadSrv = net.createServer();
  await new Promise((r) => deadSrv.listen(0, '127.0.0.1', r));
  const deadPort = deadSrv.address().port;
  await new Promise((r) => deadSrv.close(r));

  const victim = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    windowsHide: true,
    stdio: 'ignore',
  });

  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    process.env.SERIAL_MONITOR_PYTHON = process.execPath;

    const monPath = join(runtimeDir, 'mon_deadbeef00000002.json');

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
      },
    },
    {
      name: 'brokerIpc.mjs: listActiveBrokers safely cleans up stale mon_*.json while preserving malformed, replaced, and unprobed files',
      fn: async () => {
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

    const malformedMon = join(runtimeDir, 'mon_malformed0004.json');
    writeFileSync(malformedMon, '{not valid json', 'utf-8');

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
    assert.equal(existsSync(deadMon), false);
    assert.equal(existsSync(deadRamLock), false);
    assert.equal(existsSync(mismatchMon), false);
    assert.equal(existsSync(missingFtMon), false);
    assert.equal(existsSync(malformedMon), true);
    assert.equal(existsSync(replacedPath), true);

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
    process.env.PATH = root;
    assert.deepEqual(await listActiveBrokers(), []);
    assert.equal(existsSync(unprobedMon), true);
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
      },
    },
    {
      name: 'main.mjs & uiApi.mjs: startSidecar DI, /, /styles.css, /app.js Cache-Control: no-store and ?v= cache-busting',
      fn: async () => {
  const { root, appData } = createTempEnv();
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  let handle = null;

  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

    const customStateFile = join(root, 'di_state.json');
    const customStore = createStateStore(customStateFile);
    const customMgr = new BrokerStreamManager({ knownClientTtlMs: 500 });

    const app = await createSidecarApp({ webPort: 0, uiToken: 'test-create-app' });
    assert.ok(app && typeof app.api === 'function');

    handle = await startSidecar({
      webPort: 0,
      uiToken: 'test-tok',
      stateStore: customStore,
      streamManager: customMgr,
    });
    assert.ok(Number.isInteger(handle.webPort) && handle.webPort > 0);
    assert.equal(handle.stateStore, customStore);
    assert.equal(handle.streamManager, customMgr);

    const baseUrl = `http://127.0.0.1:${handle.webPort}`;
    const resRoot = await fetch(`${baseUrl}/`);
    assert.equal(resRoot.status, 200);
    assert.equal(resRoot.headers.get('cache-control'), 'no-store');
    assert.match(resRoot.headers.get('content-type') || '', /^text\/html\b/i);

    const html = await resRoot.text();
    assert.match(html, /<span\b[^>]*\bid="panel-version"[^>]*>v3\.0\.0<\/span>/, 'GET / must render #panel-version with v3.0.0');
    assert.equal(html.includes('<!--SIDECAR_VERSION-->'), false, 'GET / must replace SIDECAR_VERSION placeholder');
    const cssMatch = /href="(\/styles\.css\?v=([a-z0-9]+))"/i.exec(html);
    const jsMatch = /<script\b[^>]*\bsrc="(\/app\.js\?v=([a-z0-9]+))"[^>]*>/i.exec(html);
    assert.ok(cssMatch, 'index HTML must inject ?v= query string on /styles.css');
    assert.ok(jsMatch, 'index HTML must inject ?v= query string on classic <script src="/app.js">');
    assert.ok(!/\btype=["']?module\b/i.test(html), 'index HTML must not contain type="module"');
    assert.equal(renderIndexHtml(join(REPO_ROOT, 'sidecars', 'monitor')), html);

    for (const [assetPath, expectedCt, isJs] of [
      ['/styles.css', /^text\/css\b/i, false],
      [cssMatch[1], /^text\/css\b/i, false],
      ['/app.js', /^application\/javascript\b/i, true],
      [jsMatch[1], /^application\/javascript\b/i, true],
    ]) {
      const resAsset = await fetch(`${baseUrl}${assetPath}`);
      assert.equal(resAsset.status, 200);
      assert.equal(resAsset.headers.get('cache-control'), 'no-store');
      assert.match(resAsset.headers.get('content-type') || '', expectedCt);
      const body = await resAsset.text();
      assert.ok(body.length > 0);
      if (isJs) {
        new vm.Script(body, { filename: assetPath });
      }
    }

    for (const legacyModulePath of [
      '/ui/api.js',
      '/ui/armControls.js',
      '/shared/ui/sidecarClient.js',
      '/shared/ui/themeSync.js',
      '/shared/ui/twoClickArm.js',
    ]) {
      const resLegacy = await fetch(`${baseUrl}${legacyModulePath}`);
      assert.equal(resLegacy.status, 404, `Legacy ESM route ${legacyModulePath} must return 404`);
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
      },
    },
    {
      name: 'targets.mjs & POST /api/detach: validates/normalizes targets, omits backend sorter, and detaches cleanly',
      fn: async () => {
  assert.equal('sortTargets' in targetsMod, false);
  assert.equal('compareEndpoints' in targetsMod, false);
  assert.equal('parseIpv4SortableInt' in targetsMod, false);
  assert.equal('sortTargets' in uiApiMod, false);

  assert.equal(ensureIgnSetControl('rfc2217://192.168.1.50:3030'), 'rfc2217://192.168.1.50:3030?ign_set_control');
  assert.equal(ensureIgnSetControl('rfc2217://192.168.1.50:3030?custom=1'), 'rfc2217://192.168.1.50:3030?custom=1');
  assert.equal(ensureIgnSetControl('COM4'), 'COM4');

  assert.deepEqual(normalizeSortConfig(), { sortBy: 'endpoint', sortDir: 'asc' });
  assert.deepEqual(normalizeSortConfig({ sortBy: 'NICKNAME', sortDir: 'DESC' }), { sortBy: 'nickname', sortDir: 'desc' });
  assert.deepEqual(normalizeSortConfig({ sortBy: 'bogus', sortDir: 'sideways' }), { sortBy: 'endpoint', sortDir: 'asc' });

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
  assert.throws(() => normalizeTargetInput({ host: '192.168.1.50', port: '70000' }), /TCP port must be an integer between 1 and 65535/);
  assert.throws(() => normalizeTargetInput({ host: '192.168.1.50', baud: 100 }), /Baud rate must be an integer/);

  // Regression tests for TCP port validation bypasses (Bug A & Bug B)
  assert.equal(parseValidTcpPort(undefined, 3030), 3030);
  assert.equal(parseValidTcpPort('', 3030), 3030);
  assert.equal(parseValidTcpPort(' 3030 '), 3030);
  for (const badPort of ['3030abc', 3030.5, true, false, 0, -1, 65536, '65536', '-1']) {
    assert.throws(() => parseValidTcpPort(badPort), HttpError);
  }
  assert.equal(describeEndpoint('rfc2217://192.168.1.51:3030abc').port, null);
  assert.equal(describeEndpoint('rfc2217://192.168.1.51:-1').port, null);
  assert.equal(normalizeTargetInput({ host: '[::1]:3030' }).port, 3030);

  const invalidTargetInputs = [
    { portUrl: 'rfc2217://192.168.1.51:65536' },
    { portUrl: 'rfc2217://192.168.1.51:-1' },
    { portUrl: 'rfc2217://192.168.1.51:3030abc' },
    { portUrl: 'rfc2217://192.168.1.51:0' },
    { host: 'rfc2217://192.168.1.51:65536' },
    { host: 'rfc2217://192.168.1.51:-1' },
    { host: '192.168.1.51:65536' },
    { host: '192.168.1.51:-1' },
    { host: '192.168.1.51:3030abc' },
    { host: '192.168.1.51:' },
    { host: '[::1]:65536' },
    { host: '192.168.1.51', port: '3030abc' },
    { host: '192.168.1.51', port: 3030.5 },
    { host: '192.168.1.51', port: true },
    { host: '192.168.1.51', port: 0 },
    { host: '192.168.1.51', port: 65536 },
  ];
  for (const badInput of invalidTargetInputs) {
    assert.throws(
      () => normalizeTargetInput(badInput),
      (err) => err instanceof HttpError && err.status === 400,
      `Expected HttpError(400) for ${JSON.stringify(badInput)}`
    );
  }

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
      },
    },
    {
      name: 'POST /api/targets returns saved target set membership and POST /api/targets/sort persists sort config without sorting backend',
      fn: async () => {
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

    const initialRes = await fetch(`${baseUrl}/api/targets`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(initialRes.status, 200);
    const initialJson = await initialRes.json();
    assert.equal(initialJson.sortBy, 'endpoint');
    assert.equal(initialJson.sortDir, 'asc');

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

    const epJson = await (
      await fetch(`${baseUrl}/api/targets`, { method: 'POST', headers, body: JSON.stringify({}) })
    ).json();
    assert.deepEqual(
      new Set(epJson.targets.map((t) => t.displayEndpoint)),
      new Set(['192.168.56.40:3030', '192.168.56.40:3040'])
    );

    const badBy = await fetch(`${baseUrl}/api/targets/sort`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sortBy: 'active' }),
    });
    assert.equal(badBy.status, 400);
    const badByJson = await badBy.json();
    assert.equal(badByJson.ok, false);
    assert.equal(typeof badByJson.error, 'string');
    assert.equal(typeof badByJson.code, 'string');

    const badDir = await fetch(`${baseUrl}/api/targets/sort`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sortDir: 'random' }),
    });
    assert.equal(badDir.status, 400);

    const nickRes = await fetch(`${baseUrl}/api/targets/sort`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sortBy: 'nickname', sortDir: 'asc' }),
    });
    assert.equal(nickRes.status, 200);
    const nickJson = await nickRes.json();
    assert.equal(nickJson.sortBy, 'nickname');
    assert.equal(nickJson.sortDir, 'asc');
    assert.equal(nickJson.targets, undefined);

    const nickTargetsJson = await (
      await fetch(`${baseUrl}/api/targets`, { method: 'POST', headers, body: JSON.stringify({}) })
    ).json();
    assert.equal(nickTargetsJson.sortBy, 'nickname');
    assert.equal(nickTargetsJson.sortDir, 'asc');
    assert.deepEqual(
      new Set(nickTargetsJson.targets.map((t) => t.displayEndpoint)),
      new Set(['192.168.56.40:3030', '192.168.56.40:3040'])
    );

    const stateFile = join(appData, 'sidecar_data', 'serial-monitor', 'monitor', 'data', 'state.json');
    const savedState = JSON.parse(readFileSync(stateFile, 'utf-8'));
    assert.equal(savedState.sortBy, 'nickname');
    assert.equal(savedState.sortDir, 'asc');

    const descRes = await fetch(`${baseUrl}/api/targets/sort`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sortDir: 'desc' }),
    });
    const descJson = await descRes.json();
    assert.equal(descJson.sortBy, 'nickname');
    assert.equal(descJson.sortDir, 'desc');
    assert.equal(descJson.targets, undefined);
  } finally {
    if (handle) await handle.close();
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    if (prevExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
    rmSync(root, { recursive: true, force: true });
  }
      },
    },
    {
      name: 'uiApi & stateStore: unread preservation on sort/save/delete, rename createdAt & nickname clear, HTTP 400 baud validation, atomic JSON & camelCase wire schema',
      fn: async () => {
  const { root, appData } = createTempEnv();
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const py = await discoverPythonExecutable();

  const mockSockets = new Set();
  const mockSrv = net.createServer((sock) => {
    mockSockets.add(sock);
    sock.on('close', () => mockSockets.delete(sock));
    sock.on('error', () => {});
  });
  await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
  const portUrl = `rfc2217://127.0.0.1:${mockSrv.address().port}?ign_set_control`;
  const key = canonicalTargetKey(portUrl);
  const clientId = 'ui_phase1_api_test';
  let handle = null;

  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

    execFileSync(py, [SERIAL_MONITOR_PY, 'ensure', '--port', portUrl, '--idle-timeout', '30'], {
      env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData },
      windowsHide: true,
      timeout: 15_000,
    });

    handle = await startSidecar({ webPort: 0, uiToken: 'p1-tok' });
    const baseUrl = `http://127.0.0.1:${handle.webPort}`;
    const headers = { 'Content-Type': 'application/json', 'x-sidecar-token': 'p1-tok' };

    await fetch(`${baseUrl}/api/pin`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ targetKey: key, clientId, pinned: true, activeView: true, spawnIfMissing: false }),
    });
    const sess = handle.streamManager.sessions.get(key);
    assert.ok(sess);
    sess.clients.get(clientId).activeView = false;
    sess._pushLine({ seq: ++sess.seq, fullTs: '', ts: '00:00:01.000', kind: 'device', text: 'bg1' });
    sess._pushLine({ seq: ++sess.seq, fullTs: '', ts: '00:00:01.100', kind: 'device', text: 'bg2' });

    const sortRes = await (await fetch(`${baseUrl}/api/targets/sort`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sortBy: 'nickname', sortDir: 'asc' }),
    })).json();
    assert.equal(sortRes.ok, true);
    assert.equal(sortRes.targets, undefined);

    const saveRes = await (await fetch(`${baseUrl}/api/targets/save`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ host: '192.168.56.99', port: 3031, baud: 115200, nickname: 'Other', clientId }),
    })).json();
    assert.equal(saveRes.targets.find((t) => t.targetKey === key).unreadCount, 2);

    const delRes = await (await fetch(`${baseUrl}/api/targets/delete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ targetKey: 'rfc2217://192.168.56.99:3031', clientId }),
    })).json();
    assert.equal(delRes.targets.find((t) => t.targetKey === key).unreadCount, 2);

    const assertCamelBroker = (brokerObj, label) => {
      assert.ok(brokerObj, `${label} must include broker`);
      for (const snake of ['watcher_count', 'lease_holder', 'lines_logged', 'bytes_rx', 'idle_seconds_remaining', 'started_at', 'log_file', 'log_storage', 'ctrl_host', 'ctrl_port']) {
        assert.equal(snake in brokerObj, false, `${label} must not emit snake_case '${snake}'`);
      }
      for (const camel of ['pid', 'state', 'unresponsive', 'baud', 'watcherCount', 'watchers', 'leaseHolder', 'linesLogged', 'bytesRx', 'idleSecondsRemaining', 'startedAt', 'logFile', 'logStorage']) {
        assert.equal(camel in brokerObj, true, `${label} must emit camelCase '${camel}'`);
      }
    };
    assertCamelBroker(saveRes.targets.find((t) => t.targetKey === key).broker, '/api/targets/save');

    const connJson = await (await fetch(`${baseUrl}/api/connect`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ targetKey: key, clientId, spawnIfMissing: false }),
    })).json();
    assertCamelBroker(connJson.snapshot.broker, '/api/connect');

    await fetch(`${baseUrl}/api/detach`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ targetKey: key, clientId }),
    });
    const streamDetached = await (
      await fetch(`${baseUrl}/api/stream`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ targetKey: key, clientId: 'other', waitMs: 0 }),
      })
    ).json();
    assert.equal(streamDetached.streamState, 'detached');
    assert.ok(Array.isArray(streamDetached.targets), 'POST /api/stream must include live targets list');
    assertCamelBroker(streamDetached.broker, '/api/stream');

    // Per-instance createStateStore preserves createdAt on rename, clears explicit empty nickname, and has zero singleton bleed
    const storeA = createStateStore(join(root, 'storeA.json'));
    const storeB = createStateStore(join(root, 'storeB.json'));
    const { record: rec1 } = storeA.upsertSavedTarget(
      { host: '10.0.0.10', port: 3030, baud: 74880, nickname: 'OldNick' },
      { updateLastUsed: true, preserveNicknameWhenOmitted: true }
    );
    assert.equal(Object.keys(storeB.load().targets).length, 0, 'state stores must be isolated with zero module singleton state');

    const origCreatedAt = rec1.createdAt;
    const { record: rec2 } = storeA.upsertSavedTarget(
      { host: '10.0.0.11', port: 3030, baud: 115200 },
      { prevTargetKey: rec1.targetKey, updateLastUsed: true, preserveNicknameWhenOmitted: true }
    );
    assert.equal(rec2.createdAt, origCreatedAt);
    assert.equal(rec2.nickname, 'OldNick');
    assert.equal(storeA.load().targets[rec1.targetKey], undefined);

    const { record: rec3 } = storeA.upsertSavedTarget(
      { host: '10.0.0.11', port: 3030, baud: 115200, nickname: '' },
      { prevTargetKey: rec2.targetKey, updateLastUsed: true, preserveNicknameWhenOmitted: true }
    );
    assert.equal(rec3.nickname, '');

    assert.throws(() => parseValidBaud('not-a-number'), HttpError);
    assert.throws(() => parseValidBaud(100), HttpError);
    assert.equal(parseValidBaud('', 74880), 74880);
    assert.equal(DEFAULT_BAUD, 74880);

    const stateFile = join(appData, 'sidecar_data', 'serial-monitor', 'monitor', 'data', 'state.json');
    const stateBeforeBad = readFileSync(stateFile, 'utf-8');

    for (const badBody of [
      { host: 'bad host/name', baud: 74880 },
      { targetKey: key, baud: 'abc' },
      { targetKey: key, baud: 100 },
      { portUrl: 'rfc2217://192.168.1.51:65536' },
      { portUrl: 'rfc2217://192.168.1.51:-1' },
      { portUrl: 'rfc2217://192.168.1.51:3030abc' },
      { host: 'rfc2217://192.168.1.51:65536' },
      { host: '192.168.1.51:65536' },
      { host: '192.168.1.51:-1' },
      { host: '192.168.1.51', port: '3030abc' },
      { host: '192.168.1.51', port: 3030.5 },
      { host: '192.168.1.51', port: true },
      { host: '192.168.1.51', port: 0 },
      { host: '192.168.1.51', port: 65536 },
    ]) {
      const badConn = await fetch(`${baseUrl}/api/connect`, { method: 'POST', headers, body: JSON.stringify(badBody) });
      assert.equal(badConn.status, 400, `/api/connect must return 400 for ${JSON.stringify(badBody)}`);
      const badConnJson = await badConn.json();
      assert.equal(badConnJson.ok, false);
      assert.equal(typeof badConnJson.error, 'string');
      assert.equal(typeof badConnJson.code, 'string');
      const badSave = await fetch(`${baseUrl}/api/targets/save`, { method: 'POST', headers, body: JSON.stringify(badBody) });
      assert.equal(badSave.status, 400, `/api/targets/save must return 400 for ${JSON.stringify(badBody)}`);
    }
    const badPin = await fetch(`${baseUrl}/api/pin`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ targetKey: key, clientId, pinned: true, baud: 'NaN' }),
    });
    assert.equal(badPin.status, 400);
    assert.equal(readFileSync(stateFile, 'utf-8'), stateBeforeBad);

    const atomicDir = join(root, 'atomic_test');
    const blockingTarget = join(atomicDir, 'existing_dir');
    mkdirSync(blockingTarget, { recursive: true });
    assert.throws(() => writeJsonAtomicSync(blockingTarget, { ok: true }));
    const leftovers = readdirSync(atomicDir).filter((n) => n.includes('.tmp.')).length;
    assert.equal(leftovers, 0);
  } finally {
    if (handle) await handle.close();
    try {
      execFileSync(py, [SERIAL_MONITOR_PY, 'stop', '--port', portUrl], {
        env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData },
        windowsHide: true,
        timeout: 5_000,
      });
    } catch {
      // already stopped
    }
    for (const s of mockSockets) s.destroy();
    await new Promise((r) => mockSrv.close(r));
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    if (prevExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
    rmSync(root, { recursive: true, force: true });
  }
      },
    },
    {
      name: 'Zero JSON GET routes: /api/targets and /api/stream require POST + token; 405 on GET; 401 unauthenticated',
      fn: async () => {
  const { root, appData } = createTempEnv();
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  let handle = null;

  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    handle = await startSidecar({
      SidecarApp: MockSdkSidecarApp,
      Response: MockSdkResponse,
      webPort: 0,
      uiToken: 'sec-tok',
    });
    const baseUrl = `http://127.0.0.1:${handle.webPort}`;

    // Static assets remain accessible over GET; legacy /shared/ui/*.js routes are 404
    assert.equal((await fetch(`${baseUrl}/`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/styles.css`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/app.js`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/shared/ui/sidecarClient.js`)).status, 404);

    // Every /api/* route must reject GET with 405 (and/or 401 when unauthenticated)
    for (const apiPath of ['/api/targets', '/api/stream', '/api/connect', '/api/targets/save', '/api/targets/sort']) {
      const getUnauth = await fetch(`${baseUrl}${apiPath}`);
      assert.ok(getUnauth.status === 401 || getUnauth.status === 405, `GET ${apiPath} must be 401/405, got ${getUnauth.status}`);
      const getAuth = await fetch(`${baseUrl}${apiPath}`, { headers: { 'x-sidecar-token': 'sec-tok' } });
      assert.equal(getAuth.status, 405, `Authenticated GET ${apiPath} must return 405`);
      const errJson = await getAuth.json();
      assert.equal(typeof errJson.error, 'string');

      const postUnauth = await fetch(`${baseUrl}${apiPath}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(postUnauth.status, 401, `Unauthenticated POST ${apiPath} must return 401`);

      const postBadTok = await fetch(`${baseUrl}${apiPath}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-sidecar-token': 'wrong-tok' },
        body: '{}',
      });
      assert.equal(postBadTok.status, 401, `Invalid-token POST ${apiPath} must return 401`);
    }

    const targetsPost = await fetch(`${baseUrl}/api/targets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sidecar-token': 'sec-tok' },
      body: JSON.stringify({ clientId: 'c1' }),
    });
    assert.equal(targetsPost.status, 200);
    assert.equal((await targetsPost.json()).ok, true);

    const streamMissingKey = await fetch(`${baseUrl}/api/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sidecar-token': 'sec-tok' },
      body: JSON.stringify({ clientId: 'c1' }),
    });
    assert.equal(streamMissingKey.status, 400);
    const missingErr = await streamMissingKey.json();
    assert.equal(missingErr.ok, false);
    assert.equal(missingErr.code, 'MISSING_TARGET_KEY');
  } finally {
    if (handle) await handle.close();
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    if (prevExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
    rmSync(root, { recursive: true, force: true });
  }
      },
    },
    {
      name: 'paths.mjs and tools/_serial_monitor/paths.py resolve identical sidecar data directories',
      fn: async () => {
  const { root, appData } = createTempEnv();
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const py = await discoverPythonExecutable();

  try {
    const queryPy = (env) =>
      execFileSync(
        py,
        ['-B', '-c', 'import json, sys; sys.path.insert(0, sys.argv[1]); from _serial_monitor import paths; print(json.dumps({"app": paths.resolve_app_data_dir(), "data": paths.resolve_data_dir()}))', TOOLS_DIR],
        { env, windowsHide: true, encoding: 'utf-8' }
      ).trim();

    // Case 1: ANTIGRAVITY_APP_DATA_DIR set
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    const pyCase1 = JSON.parse(queryPy({ ...process.env }));
    assert.equal(getAntigravityAppDataDir().toLowerCase(), pyCase1.app.toLowerCase());
    assert.equal(resolveDataDir().toLowerCase(), pyCase1.data.toLowerCase());

    // Case 2: Own ANTIGRAVITY_EXECUTABLE_DATA_DIR set while ANTIGRAVITY_APP_DATA_DIR unset
    const ownApp = join(root, 'exec_derived_app');
    const ownExecData = join(ownApp, 'sidecar_data', 'serial-monitor', 'monitor', 'data');
    delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = ownExecData;
    const pyCase2 = JSON.parse(queryPy({ ...process.env }));
    assert.equal(resolveDataDir().toLowerCase(), pyCase2.data.toLowerCase());

    // Case 3: Custom non-foreign ANTIGRAVITY_EXECUTABLE_DATA_DIR (e.g. CustomMonitorExe)
    const customExecDir = join(root, 'CustomMonitorExe');
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = customExecDir;
    const pyCase3 = JSON.parse(queryPy({ ...process.env }));
    assert.equal(resolveDataDir().toLowerCase(), customExecDir.toLowerCase());
    assert.equal(resolveDataDir().toLowerCase(), pyCase3.data.toLowerCase());
  } finally {
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    if (prevExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
    rmSync(root, { recursive: true, force: true });
  }
      },
    },
  ],
  { salt: 'esp-sidecar-api' }
);
