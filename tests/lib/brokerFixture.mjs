import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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

export function readPluginPanelVersion() {
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'plugin.json'), 'utf-8'));
  return `v${String(manifest.version).trim().replace(/^[vV]/, '')}`;
}
