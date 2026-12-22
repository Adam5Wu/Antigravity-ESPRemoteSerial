/**
 * Path resolution and asynchronous Python/pyserial discovery for the Serial Monitor sidecar.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const BUNDLED_SCRIPT_PATH = join(__dirname, '..', '..', 'tools', 'serial_monitor.py');

let cachedPythonExe = null;
let inFlightProbe = null;

function hasPyserialAsync(pythonCandidate) {
  return new Promise((resolvePromise) => {
    execFile(
      pythonCandidate,
      ['-c', 'import serial'],
      { windowsHide: true, timeout: 3500 },
      (err) => {
        resolvePromise(!err);
      }
    );
  });
}

/**
 * Asynchronously locate a Python executable with `pyserial` installed.
 * Always honors `process.env.SERIAL_MONITOR_PYTHON` before returning any cached
 * or in-flight probe result, and deduplicates concurrent cold-start probes.
 */
export function discoverPythonExecutable() {
  const override = (process.env.SERIAL_MONITOR_PYTHON || '').trim();
  if (override) {
    return Promise.resolve(override);
  }
  if (cachedPythonExe) {
    return Promise.resolve(cachedPythonExe);
  }
  if (!inFlightProbe) {
    inFlightProbe = (async () => {
      try {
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

        for (const candidate of pathCandidates) {
          if (existsSync(candidate) && (await hasPyserialAsync(candidate))) {
            cachedPythonExe = candidate;
            return candidate;
          }
        }

        for (const cmd of ['python', 'py']) {
          if (await hasPyserialAsync(cmd)) {
            cachedPythonExe = cmd;
            return cmd;
          }
        }

        return 'python';
      } finally {
        inFlightProbe = null;
      }
    })();
  }
  return inFlightProbe;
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

/**
 * Synchronously resolve script, Python, data, and runtime paths without spawning subprocesses.
 */
export function resolveBrokerPaths() {
  const scriptPath = process.env.SERIAL_MONITOR_SCRIPT || BUNDLED_SCRIPT_PATH;
  const dataDir = resolveDataDir();
  const runtimeDir = join(dataDir, 'runtime');
  const pythonExe = (process.env.SERIAL_MONITOR_PYTHON || '').trim() || cachedPythonExe || 'python';

  return {
    pythonExe,
    scriptPath,
    bundledScriptPath: BUNDLED_SCRIPT_PATH,
    dataDir,
    runtimeDir,
  };
}
