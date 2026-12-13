#!/usr/bin/env python3
"""
Cooperative multi-client ESP8266 serial monitor broker & watcher for RFC2217 (hub4com) and COM ports on Windows.

Architecture:
- Detached per-port Broker (`_broker` internal mode, auto-spawned on demand):
  - Owns the single exclusive `rfc2217://` (or `COMx`) serial connection at `74880` baud.
  - Persists invariant IPC metadata & locks (`mon_*.json`, `spawn_*.lock`, `upload_*.lock`) in
    `<DATA_DIR>\\runtime\\` and streams timestamped lines to a shared rolling log in `<DATA_DIR>\\logs\\`
    (or `<RamRoot>\\plugins\\serial-monitor\\logs\\` when `cached-ram-build` is active & idle),
    fanning them out in real time over `127.0.0.1` to any number of `watch` subscribers
    across multiple Antigravity conversations, subagents, or the Serial Monitor side panel.
  - Binds its lifetime to the parent Antigravity IDE process (`Antigravity.exe` / `language_server*.exe`)
    via a Win32 `SYNCHRONIZE` kernel handle so closing the IDE shuts down the broker immediately (<100ms).
  - Auto-exits after `--idle-timeout` (default 60s) once `0` `watch` subscribers and `0` upload leases remain.
  - Enables Windows TCP Keepalive on RFC2217 sockets to detect silent network drops and auto-reconnects.
  - Provides connection-tied `lease_port` handoff + OS file mutex so concurrent `esptool` uploads from
    different conversations queue safely, and an `esptool` crash releases the port in milliseconds.

CLI Subcommands:
  watch (or start)  Auto-start broker if needed and stream live output to stdout (use IsDaemon=true in Antigravity)
  ensure            Ensure the background broker is running for `--port` and return immediately
  status            Inspect active broker(s), connected watchers, lease state, and named marks
  mark [label]      Insert a named timestamped marker into the log (tracked per label)
  tail              Read recent `--lines N` or `--since-mark [label]`
  reboot            Pulse RTS (`DTR=False`) to boot cleanly into normal mode `(3,6)` and optionally capture output
  pause / resume    Manual port release / resume
  stop              Shut down active broker (`--port` or `--all`) and cleanly exit attached watchers
"""

from __future__ import annotations

import argparse
import ctypes
from ctypes import wintypes
import datetime as dt
import hashlib
import http.client
import json
import msvcrt
import os
import re
import socket
import subprocess
import sys
import threading
import time
from urllib.parse import urlsplit

import serial


DEFAULT_BAUD = 74880
DEFAULT_IDLE_TIMEOUT = 60.0
DEFAULT_PAUSE_TIMEOUT = 300.0
MAX_LOG_BYTES = 16 * 1024 * 1024  # 16 MB rolling cap
BROKER_STOP_SENTINEL = "=== [BROKER_STOPPED] ==="
_WIN_RESERVED_NAMES = {
    "CON",
    "PRN",
    "AUX",
    "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}


# ---------------------------------------------------------------------------
# Path, Lock, RAMDisk, and Win32 Process Helpers
# ---------------------------------------------------------------------------

def resolve_app_data_dir() -> str:
    env_val = (os.environ.get("ANTIGRAVITY_APP_DATA_DIR") or "").strip()
    if env_val:
        return os.path.abspath(env_val)
    return os.path.join(os.path.expanduser("~"), ".gemini", "antigravity")


def resolve_data_dir() -> str:
    # CLI strictly resolves from ANTIGRAVITY_APP_DATA_DIR -> ~/.gemini/antigravity;
    # NEVER read ANTIGRAVITY_EXECUTABLE_DATA_DIR (prevents cross-plugin env leakage).
    return os.path.join(resolve_app_data_dir(), "sidecar_data", "serial-monitor", "monitor", "data")


def resolve_runtime_dir() -> str:
    return os.path.join(resolve_data_dir(), "runtime")


def resolve_disk_log_dir() -> str:
    return os.path.join(resolve_data_dir(), "logs")


def canonical_target_key(port_spec: str) -> str:
    """Normalize a serial port or RFC2217 URL so query flags map to the same physical target."""
    spec = port_spec.strip()
    if "://" in spec:
        parts = urlsplit(spec)
        scheme = parts.scheme.lower()
        netloc = parts.netloc.lower()
        path = parts.path or ""
        return f"{scheme}://{netloc}{path}"
    return spec.lower()


def _key_digest(target_key: str) -> str:
    return hashlib.sha1(target_key.encode("utf-8")).hexdigest()[:16]


def state_file_for_key(target_key: str) -> str:
    rdir = resolve_runtime_dir()
    os.makedirs(rdir, exist_ok=True)
    return os.path.join(rdir, f"mon_{_key_digest(target_key)}.json")


def spawn_lock_file_for_key(target_key: str) -> str:
    rdir = resolve_runtime_dir()
    os.makedirs(rdir, exist_ok=True)
    return os.path.join(rdir, f"spawn_{_key_digest(target_key)}.lock")


def upload_lock_file_for_key(target_key: str) -> str:
    rdir = resolve_runtime_dir()
    os.makedirs(rdir, exist_ok=True)
    return os.path.join(rdir, f"upload_{_key_digest(target_key)}.lock")


def _log_filename_for_key(target_key: str) -> str:
    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", target_key).strip("_") or "target"
    return f"{safe}_{_key_digest(target_key)[:8]}.log"


def default_log_file_for_key(target_key: str) -> str:
    ldir = resolve_disk_log_dir()
    os.makedirs(ldir, exist_ok=True)
    return os.path.join(ldir, _log_filename_for_key(target_key))


def _parse_valid_root_subfolder(raw_sub: object) -> list[str] | None:
    if raw_sub is None or raw_sub == "":
        return []
    if not isinstance(raw_sub, str):
        return None
    norm = raw_sub.replace("/", "\\")
    segments: list[str] = []
    for seg in norm.split("\\"):
        if seg == "":
            continue
        if seg in (".", ".."):
            return None
        if any(ch.isspace() for ch in seg):
            return None
        if any(ord(ch) < 32 for ch in seg):
            return None
        if any(ch in '<>:"|?*' for ch in seg):
            return None
        if seg.endswith("."):
            return None
        base = seg.split(".", 1)[0].upper()
        if base in _WIN_RESERVED_NAMES:
            return None
        segments.append(seg)
    return segments


def _extract_valid_crb_plugin_root_parts(cfg: object) -> tuple[str, list[str]] | None:
    if not isinstance(cfg, dict):
        return None
    if cfg.get("state") != "active":
        return None
    if cfg.get("pendingJob") is not None:
        return None
    vol = cfg.get("volume")
    if not isinstance(vol, dict):
        return None
    drive_letter = vol.get("driveLetter")
    if not isinstance(drive_letter, str) or not re.fullmatch(r"[A-Za-z]", drive_letter):
        return None
    drive_upper = drive_letter.upper()
    if drive_upper == "C":
        return None
    build = cfg.get("build")
    if build is None:
        build = {}
    if not isinstance(build, dict):
        return None
    segments = _parse_valid_root_subfolder(build.get("rootSubfolder"))
    if segments is None:
        return None
    return drive_upper, segments


def resolve_ramdisk_plugin_root(drive_root_fn=None) -> str | None:
    if drive_root_fn is None:
        drive_root_fn = lambda letter: f"{letter.upper()}:\\"
    crb_config = os.path.join(
        resolve_app_data_dir(),
        "sidecar_data",
        "cached-ram-build",
        "manager",
        "data",
        "config.json",
    )
    if not os.path.isfile(crb_config):
        return None
    try:
        with open(crb_config, "r", encoding="utf-8-sig") as fh:
            cfg = json.load(fh)
    except Exception:
        return None

    parsed = _extract_valid_crb_plugin_root_parts(cfg)
    if parsed is None:
        return None
    drive_upper, segments = parsed

    try:
        drive_root = drive_root_fn(drive_upper)
    except Exception:
        return None
    if not drive_root or not os.path.isdir(drive_root):
        return None

    ram_root = os.path.join(drive_root, *segments) if segments else drive_root
    plugin_root = os.path.join(ram_root, "plugins", "serial-monitor")
    try:
        os.makedirs(os.path.join(plugin_root, "logs"), exist_ok=True)
        os.makedirs(os.path.join(plugin_root, ".locks"), exist_ok=True)
    except OSError:
        return None
    return plugin_root


def resolve_default_log_target(target_key: str) -> tuple[str, str, str | None]:
    filename = _log_filename_for_key(target_key)
    plugin_root = resolve_ramdisk_plugin_root()
    if plugin_root:
        return os.path.join(plugin_root, "logs", filename), "ramdisk", plugin_root
    return os.path.join(resolve_disk_log_dir(), filename), "disk", None


def _verify_ramdisk_still_eligible(ram_plugin_root: str, drive_root_fn=None) -> bool:
    if drive_root_fn is None:
        drive_root_fn = lambda letter: f"{letter.upper()}:\\"
    crb_config = os.path.join(
        resolve_app_data_dir(),
        "sidecar_data",
        "cached-ram-build",
        "manager",
        "data",
        "config.json",
    )
    if not os.path.isfile(crb_config):
        return False
    try:
        with open(crb_config, "r", encoding="utf-8-sig") as fh:
            cfg = json.load(fh)
    except Exception:
        return False
    parsed = _extract_valid_crb_plugin_root_parts(cfg)
    if parsed is None:
        return False
    drive_upper, segments = parsed
    try:
        drive_root = drive_root_fn(drive_upper)
    except Exception:
        return False
    if not drive_root or not os.path.isdir(drive_root):
        return False
    expected_root = os.path.join(drive_root, *segments) if segments else drive_root
    expected_plugin_root = os.path.join(expected_root, "plugins", "serial-monitor")
    if os.path.normcase(os.path.abspath(expected_plugin_root)) != os.path.normcase(
        os.path.abspath(ram_plugin_root)
    ):
        return False
    return True


def notify_cached_ram_build(async_fire: bool = True) -> None:
    runtime_path = os.path.join(
        resolve_app_data_dir(),
        "sidecar_data",
        "cached-ram-build",
        "manager",
        "data",
        "runtime.json",
    )

    def _send() -> None:
        try:
            if not os.path.isfile(runtime_path):
                return
            with open(runtime_path, "r", encoding="utf-8-sig") as fh:
                rt = json.load(fh)
            port = int(rt.get("port", 0))
            token = str(rt.get("token") or "").strip()
            if not (1 <= port <= 65535) or not token:
                return
            body = json.dumps({"event": "plugin-lock-change", "plugin": "serial-monitor"}).encode("utf-8")
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=0.2)
            try:
                conn.request(
                    "POST",
                    "/ipc/notify",
                    body=body,
                    headers={
                        "Content-Type": "application/json",
                        "Authorization": f"Bearer {token}",
                    },
                )
                resp = conn.getresponse()
                resp.read()
            finally:
                conn.close()
        except Exception:
            pass

    if async_fire:
        threading.Thread(target=_send, daemon=True).start()
    else:
        _send()


def now_ts() -> str:
    return dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]


class FileLock:
    """Cross-process OS file lock using Win32 `msvcrt.locking` (auto-released by OS on process crash)."""

    def __init__(self, path: str, timeout: float = 30.0, poll_interval: float = 0.05):
        self.path = path
        self.timeout = timeout
        self.poll_interval = poll_interval
        self._fd: int | None = None

    def acquire(self) -> None:
        os.makedirs(os.path.dirname(self.path) or ".", exist_ok=True)
        fd = os.open(self.path, os.O_RDWR | os.O_CREAT)
        try:
            if os.lseek(fd, 0, os.SEEK_END) == 0:
                os.write(fd, b"0")
            deadline = time.monotonic() + self.timeout
            while True:
                os.lseek(fd, 0, os.SEEK_SET)
                try:
                    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                    self._fd = fd
                    return
                except OSError:
                    if time.monotonic() >= deadline:
                        raise TimeoutError(f"Timed out waiting for lock '{self.path}'")
                    time.sleep(self.poll_interval)
        except Exception:
            os.close(fd)
            raise

    def release(self) -> None:
        if self._fd is not None:
            fd = self._fd
            self._fd = None
            try:
                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
            except OSError:
                pass
            try:
                os.close(fd)
            except OSError:
                pass

    def __enter__(self) -> "FileLock":
        self.acquire()
        return self

    def __exit__(self, exc_type, exc_val, exc_tb) -> None:
        self.release()


class _FILETIME(ctypes.Structure):
    _fields_ = [
        ("dwLowDateTime", wintypes.DWORD),
        ("dwHighDateTime", wintypes.DWORD),
    ]


def _kernel32():
    k32 = ctypes.windll.kernel32
    if not getattr(k32, "_agy_configured", False):
        k32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
        k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
        k32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.c_void_p]
        k32.Process32FirstW.restype = wintypes.BOOL
        k32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.c_void_p]
        k32.Process32NextW.restype = wintypes.BOOL
        k32.GetCurrentProcess.argtypes = []
        k32.GetCurrentProcess.restype = wintypes.HANDLE
        k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        k32.OpenProcess.restype = wintypes.HANDLE
        k32.GetProcessTimes.argtypes = [
            wintypes.HANDLE,
            ctypes.POINTER(_FILETIME),
            ctypes.POINTER(_FILETIME),
            ctypes.POINTER(_FILETIME),
            ctypes.POINTER(_FILETIME),
        ]
        k32.GetProcessTimes.restype = wintypes.BOOL
        k32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        k32.WaitForSingleObject.restype = wintypes.DWORD
        k32.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
        k32.TerminateProcess.restype = wintypes.BOOL
        k32.CloseHandle.argtypes = [wintypes.HANDLE]
        k32.CloseHandle.restype = wintypes.BOOL
        k32._agy_configured = True
    return k32


def _read_handle_start_filetime_utc(k32, handle: int) -> str | None:
    ct = _FILETIME()
    et = _FILETIME()
    kt = _FILETIME()
    ut = _FILETIME()
    if not k32.GetProcessTimes(handle, ctypes.byref(ct), ctypes.byref(et), ctypes.byref(kt), ctypes.byref(ut)):
        return None
    ticks = (int(ct.dwHighDateTime) << 32) | int(ct.dwLowDateTime)
    return str(ticks)


def get_process_start_filetime_utc(pid: int | None = None) -> str | None:
    """Return Win32 GetProcessTimes creation timestamp as an exact decimal-string FILETIME, or None if dead."""
    if os.name != "nt":
        return None
    k32 = _kernel32()
    if pid is None:
        return _read_handle_start_filetime_utc(k32, k32.GetCurrentProcess())
    if isinstance(pid, bool):
        return None
    try:
        pid_int = int(pid)
    except (TypeError, ValueError):
        return None
    if pid_int <= 0:
        return None
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    SYNCHRONIZE = 0x00100000
    handle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, False, pid_int)
    if not handle:
        return None
    try:
        if k32.WaitForSingleObject(handle, 0) == 0:
            return None
        return _read_handle_start_filetime_utc(k32, handle)
    finally:
        k32.CloseHandle(handle)


def is_verified_process_alive(pid: int, expected_start_ft: str | None) -> bool:
    """Return True iff `pid` is currently running and matches non-empty `expected_start_ft` on Windows."""
    if isinstance(pid, bool):
        return False
    try:
        pid_int = int(pid)
    except (TypeError, ValueError):
        return False
    if pid_int <= 0:
        return False
    if os.name != "nt":
        try:
            os.kill(pid_int, 0)
            return True
        except OSError:
            return False
    expected = str(expected_start_ft).strip() if expected_start_ft is not None else ""
    if not expected:
        return False
    actual = get_process_start_filetime_utc(pid_int)
    return actual is not None and actual == expected


def terminate_verified_process(pid: int, expected_start_ft: str | None, wait_sec: float = 2.0) -> bool:
    """
    Zero-TOCTOU termination: open ONE handle with QUERY | TERMINATE | SYNCHRONIZE,
    verify GetProcessTimes on that exact handle against non-empty `expected_start_ft`, then TerminateProcess.
    """
    if os.name != "nt" or isinstance(pid, bool):
        return False
    try:
        pid_int = int(pid)
    except (TypeError, ValueError):
        return False
    if pid_int <= 0:
        return False
    expected = str(expected_start_ft).strip() if expected_start_ft is not None else ""
    if not expected:
        return False
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    PROCESS_TERMINATE = 0x0001
    SYNCHRONIZE = 0x00100000
    k32 = _kernel32()
    handle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, False, pid_int)
    if not handle:
        return False
    try:
        if k32.WaitForSingleObject(handle, 0) == 0:
            return True
        actual = _read_handle_start_filetime_utc(k32, handle)
        if actual is None or actual != expected:
            return False
        k32.TerminateProcess(handle, 1)
        rc = k32.WaitForSingleObject(handle, max(0, int(wait_sec * 1000)))
        return rc == 0
    finally:
        k32.CloseHandle(handle)


def find_antigravity_host_process() -> tuple[int | None, str | None]:
    """
    Walk the Win32 ancestor chain of the current process to locate the owning Antigravity IDE/LS process.
    Prefers the outermost `antigravity.exe` ancestor, falling back to `language_server*.exe`.
    """
    if os.name != "nt":
        return None, None
    try:
        TH32CS_SNAPPROCESS = 0x00000002

        class PROCESSENTRY32W(ctypes.Structure):
            _fields_ = [
                ("dwSize", wintypes.DWORD),
                ("cntUsage", wintypes.DWORD),
                ("th32ProcessID", wintypes.DWORD),
                ("th32DefaultHeapID", ctypes.c_size_t),
                ("th32ModuleID", wintypes.DWORD),
                ("cntThreads", wintypes.DWORD),
                ("th32ParentProcessID", wintypes.DWORD),
                ("pcPriClassBase", ctypes.c_long),
                ("dwFlags", wintypes.DWORD),
                ("szExeFile", wintypes.WCHAR * 260),
            ]

        k32 = _kernel32()
        snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
        if not snap or snap == wintypes.HANDLE(-1).value:
            return None, None
        try:
            procs: dict[int, tuple[int, str]] = {}
            pe = PROCESSENTRY32W()
            pe.dwSize = ctypes.sizeof(PROCESSENTRY32W)
            if k32.Process32FirstW(snap, ctypes.byref(pe)):
                while True:
                    procs[int(pe.th32ProcessID)] = (int(pe.th32ParentProcessID), pe.szExeFile)
                    if not k32.Process32NextW(snap, ctypes.byref(pe)):
                        break
        finally:
            k32.CloseHandle(snap)

        cur = os.getpid()
        visited: set[int] = set()
        agy_match: tuple[int, str] | None = None
        ls_match: tuple[int, str] | None = None
        while cur and cur not in visited and cur in procs:
            visited.add(cur)
            ppid, exe = procs[cur]
            low = exe.lower()
            if low == "antigravity.exe":
                agy_match = (cur, exe)
            elif low.startswith("language_server") and ls_match is None:
                ls_match = (cur, exe)
            cur = ppid

        if agy_match:
            return agy_match
        if ls_match:
            return ls_match
    except Exception:
        pass
    return None, None


def open_process_synchronize_handle(pid: int) -> int | None:
    """Open a Win32 SYNCHRONIZE handle to `pid` (returns None if process already exited or inaccessible)."""
    if os.name != "nt" or pid <= 0:
        return None
    SYNCHRONIZE = 0x00100000
    k32 = _kernel32()
    handle = k32.OpenProcess(SYNCHRONIZE, False, int(pid))
    if not handle:
        return None
    # Check if already signaled (WAIT_OBJECT_0 == 0)
    if k32.WaitForSingleObject(handle, 0) == 0:
        k32.CloseHandle(handle)
        return None
    return int(handle)


# ---------------------------------------------------------------------------
# Socket & Serial Helpers
# ---------------------------------------------------------------------------

def enable_tcp_keepalive(sock: socket.socket, idle_ms: int = 10_000, interval_ms: int = 3_000) -> None:
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
        if hasattr(socket, "SIO_KEEPALIVE_VALS"):
            sock.ioctl(socket.SIO_KEEPALIVE_VALS, (1, idle_ms, interval_ms))
    except Exception:
        pass


def open_serial_passive(port_url: str, baud: int) -> serial.SerialBase:
    """Open serial/RFC2217 port passively without pulsing DTR/RTS, with TCP keepalive + fast close wakeup."""
    import serial.rfc2217 as r2217
    from serial.rfc2217 import BINARY, REQUESTED

    ser = serial.serial_for_url(port_url, do_not_open=True)
    ser.baudrate = baud
    ser.timeout = 0.1
    ser.dtr = False
    ser.rts = False
    ser.open()

    if isinstance(ser, r2217.Serial):
        if getattr(ser, "_socket", None) is not None:
            ser._socket.settimeout(0.2)
            enable_tcp_keepalive(ser._socket, idle_ms=10_000, interval_ms=3_000)
        for opt in ser._telnet_options:
            if opt.option == BINARY and opt.state != r2217.ACTIVE:
                opt.state = REQUESTED
                ser.telnet_send_option(opt.send_yes, opt.option)
    return ser


def send_ctrl_request(ctrl_host: str, ctrl_port: int, payload: dict, timeout: float = 5.0) -> dict:
    with socket.create_connection((ctrl_host, ctrl_port), timeout=timeout) as sock:
        sock.settimeout(timeout)
        sock.sendall((json.dumps(payload) + "\n").encode("utf-8"))
        buf = bytearray()
        while True:
            chunk = sock.recv(4096)
            if not chunk:
                break
            buf.extend(chunk)
            if b"\n" in chunk:
                break
    raw = bytes(buf).split(b"\n", 1)[0].decode("utf-8", errors="replace").strip()
    return json.loads(raw) if raw else {"ok": False, "error": "empty response"}


def _normalize_start_ft(val: object) -> str:
    return str(val).strip() if val is not None else ""


def _cleanup_stale_state_file(fpath: str, info: dict | None = None) -> None:
    if isinstance(info, dict) and "pid" in info:
        try:
            with open(fpath, "r", encoding="utf-8-sig") as fh:
                cur = json.load(fh)
            if isinstance(cur, dict) and (
                cur.get("pid") != info.get("pid")
                or _normalize_start_ft(cur.get("startFileTimeUtc"))
                != _normalize_start_ft(info.get("startFileTimeUtc"))
            ):
                return
        except FileNotFoundError:
            return
        except Exception:
            pass
    try:
        os.remove(fpath)
    except OSError:
        pass
    if isinstance(info, dict):
        ram_lock = info.get("ram_lock_file")
        if isinstance(ram_lock, str) and ram_lock:
            try:
                if os.path.isfile(ram_lock):
                    os.remove(ram_lock)
            except OSError:
                pass


def list_active_monitors(cleanup_stale: bool = True) -> list[dict]:
    runtime_dir = resolve_runtime_dir()
    if not os.path.isdir(runtime_dir):
        return []
    active = []
    for name in sorted(os.listdir(runtime_dir)):
        if not (name.startswith("mon_") and name.endswith(".json")):
            continue
        fpath = os.path.join(runtime_dir, name)
        info = None
        try:
            with open(fpath, "r", encoding="utf-8-sig") as fh:
                info = json.load(fh)
            if not isinstance(info, dict):
                if cleanup_stale:
                    _cleanup_stale_state_file(fpath)
                continue
        except Exception:
            if cleanup_stale:
                _cleanup_stale_state_file(fpath)
            continue

        try:
            resp = send_ctrl_request(info["ctrl_host"], int(info["ctrl_port"]), {"cmd": "ping"}, timeout=0.35)
            if resp.get("ok"):
                info.update(resp)
                info["state_file"] = fpath
                info["unresponsive"] = False
                active.append(info)
                continue
        except Exception:
            pass

        # Ping failed/timed out: preserve state if the verified (pid, startFileTimeUtc) process is still alive
        pid = info.get("pid")
        start_ft = info.get("startFileTimeUtc")
        if is_verified_process_alive(pid, start_ft):
            info["state_file"] = fpath
            info["state"] = "unresponsive"
            info["unresponsive"] = True
            active.append(info)
        elif cleanup_stale:
            _cleanup_stale_state_file(fpath, info)
    return active


def stop_monitor_entry(mon: dict) -> bool:
    """
    Stop a broker cleanly via TCP `stop`, falling back to zero-TOCTOU verified termination
    plus state/RAMDisk lock cleanup if the broker is unresponsive or refuses to exit.
    """
    pid = mon.get("pid")
    start_ft = mon.get("startFileTimeUtc")
    ctrl_host = mon.get("ctrl_host")
    ctrl_port = mon.get("ctrl_port")
    state_file = mon.get("state_file") or (state_file_for_key(mon["target_key"]) if mon.get("target_key") else None)
    ram_lock_file = mon.get("ram_lock_file")

    if not mon.get("unresponsive") and ctrl_host and ctrl_port:
        try:
            send_ctrl_request(ctrl_host, int(ctrl_port), {"cmd": "stop"}, timeout=1.5)
        except Exception:
            pass
        deadline = time.monotonic() + 1.5
        while time.monotonic() < deadline:
            if not is_verified_process_alive(pid, start_ft):
                break
            time.sleep(0.05)

    terminated = True
    if is_verified_process_alive(pid, start_ft):
        terminated = terminate_verified_process(pid, start_ft, wait_sec=2.0)

    if not is_verified_process_alive(pid, start_ft):
        if state_file and os.path.isfile(state_file):
            try:
                with open(state_file, "r", encoding="utf-8-sig") as fh:
                    cur = json.load(fh)
                if (
                    isinstance(cur, dict)
                    and cur.get("pid") == pid
                    and _normalize_start_ft(cur.get("startFileTimeUtc")) == _normalize_start_ft(start_ft)
                ):
                    os.remove(state_file)
            except Exception:
                try:
                    os.remove(state_file)
                except OSError:
                    pass
        if isinstance(ram_lock_file, str) and ram_lock_file:
            try:
                if os.path.isfile(ram_lock_file):
                    os.remove(ram_lock_file)
            except OSError:
                pass
        notify_cached_ram_build(async_fire=False)
        return True
    return terminated


def resolve_running_monitor(port_spec: str | None) -> dict:
    monitors = list_active_monitors(cleanup_stale=True)
    if port_spec:
        key = canonical_target_key(port_spec)
        for mon in monitors:
            if mon.get("target_key") == key:
                return mon
        raise RuntimeError(f"No active serial monitor broker found for target '{key}'.")
    if not monitors:
        raise RuntimeError("No active serial monitor brokers are currently running.")
    if len(monitors) > 1:
        targets = ", ".join(m.get("target_key", "?") for m in monitors)
        raise RuntimeError(f"Multiple monitor brokers running ({targets}); specify --port.")
    return monitors[0]


def ensure_broker(
    port_url: str,
    baud: int = DEFAULT_BAUD,
    idle_timeout: float = DEFAULT_IDLE_TIMEOUT,
    truncate: bool = False,
) -> dict:
    """
    Ensure a detached broker process is running for `port_url` (spawning one race-free if needed).
    Returns the active broker metadata dict.

    Note on Antigravity command reaping:
      Short-lived (`IsDaemon=false`) tool commands have their child process trees terminated on exit.
      Callers in Antigravity should launch a background `watch` (`IsDaemon=true`) FIRST so the broker
      is spawned under a long-lived daemon session rather than needing a failover respawn.
    """
    key = canonical_target_key(port_url)
    with FileLock(spawn_lock_file_for_key(key), timeout=15.0):
        for mon in list_active_monitors(cleanup_stale=True):
            if mon.get("target_key") == key:
                return mon

        host_pid, host_name = find_antigravity_host_process()
        resolved_log, log_storage, ram_plugin_root = resolve_default_log_target(key)

        cmd = [
            sys.executable,
            os.path.abspath(__file__),
            "_broker",
            "--port",
            port_url,
            "--baud",
            str(baud),
            "--idle-timeout",
            str(idle_timeout),
            "--log",
            resolved_log,
            "--log-storage",
            log_storage,
        ]
        if ram_plugin_root:
            cmd.extend(["--ram-plugin-root", ram_plugin_root])
        if truncate:
            cmd.append("--truncate")
        if host_pid:
            cmd.extend(["--host-pid", str(host_pid), "--host-name", host_name or "Antigravity"])

        CREATE_NEW_PROCESS_GROUP = 0x00000200
        CREATE_NO_WINDOW = 0x08000000
        creationflags = CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW

        subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            close_fds=True,
            creationflags=creationflags,
        )

        deadline = time.monotonic() + 8.0
        while time.monotonic() < deadline:
            for mon in list_active_monitors(cleanup_stale=False):
                if mon.get("target_key") == key:
                    return mon
            time.sleep(0.05)

        raise RuntimeError(f"Timed out waiting for detached serial broker to start for '{key}'.")


# ---------------------------------------------------------------------------
# Detached Per-Board Broker Implementation
# ---------------------------------------------------------------------------

class Subscriber:
    def __init__(self, conn: socket.socket, client_pid: int, label: str):
        self.conn = conn
        self.client_pid = client_pid
        self.label = label
        self.connected_at = now_ts()
        self.lock = threading.Lock()
        self.closed = False

    def send_line(self, line: str) -> bool:
        data = line.encode("utf-8", errors="replace")
        with self.lock:
            if self.closed:
                return False
            try:
                self.conn.sendall(data)
                return True
            except OSError:
                self.closed = True
                try:
                    self.conn.close()
                except OSError:
                    pass
                return False

    def close(self) -> None:
        with self.lock:
            self.closed = True
            try:
                self.conn.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                self.conn.close()
            except OSError:
                pass


class SerialBrokerDaemon:
    def __init__(
        self,
        port_url: str,
        baud: int,
        log_file: str,
        idle_timeout: float = DEFAULT_IDLE_TIMEOUT,
        truncate: bool = False,
        host_pid: int | None = None,
        host_name: str | None = None,
        log_storage: str = "disk",
        ram_plugin_root: str | None = None,
        drive_root_fn=None,
    ):
        self.port_url = port_url
        self.target_key = canonical_target_key(port_url)
        self.baud = baud
        self.log_file = os.path.abspath(log_file)
        self.log_storage = log_storage if log_storage in ("ramdisk", "disk") else "disk"
        self.ram_plugin_root = os.path.abspath(ram_plugin_root) if ram_plugin_root else None
        self._drive_root_fn = drive_root_fn
        self._truncate = bool(truncate)
        self.idle_timeout = idle_timeout
        self.host_pid = host_pid
        self.host_name = host_name
        self._start_ft = get_process_start_filetime_utc(None)
        self._ram_lock_file: str | None = None

        self._lock = threading.Lock()
        self._wake_evt = threading.Event()
        self._stop_evt = threading.Event()
        self._not_connecting_evt = threading.Event()
        self._not_connecting_evt.set()

        self._ser: serial.SerialBase | None = None
        self._state = "starting"
        self._paused_until: float = 0.0
        self._pause_reason: str = ""
        self._lease_holder: dict | None = None

        self._reboot_req_evt = threading.Event()
        self._reboot_done_evt = threading.Event()
        self._reboot_err: str | None = None

        self._subscribers: list[Subscriber] = []
        self._last_activity_mono = time.monotonic()

        self._lines_logged = 0
        self._bytes_rx = 0
        self._marks: dict[str, int] = {}
        self._last_mark_offset = 0
        self._last_mark_label = ""
        self._started_iso = dt.datetime.now().astimezone().isoformat(timespec="seconds")

        self._log_fh = None
        self._log_lock = threading.Lock()
        self._ctrl_sock: socket.socket | None = None
        self.ctrl_host = "127.0.0.1"
        self.ctrl_port = 0
        self.state_file = state_file_for_key(self.target_key)

    @staticmethod
    def _open_log_handle(path: str, truncate: bool):
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        if not truncate and os.path.isfile(path) and os.path.getsize(path) > MAX_LOG_BYTES:
            bak = path + ".1"
            try:
                os.replace(path, bak)
            except OSError:
                pass
        mode = "w" if truncate else "a"
        return open(path, mode, encoding="utf-8", buffering=1)

    @staticmethod
    def _sweep_dead_ram_locks(locks_dir: str) -> None:
        if not os.path.isdir(locks_dir):
            return
        for fname in sorted(os.listdir(locks_dir)):
            if not fname.endswith(".json"):
                continue
            fpath = os.path.join(locks_dir, fname)
            pid: int | None = None
            start_ft: str | None = None
            try:
                with open(fpath, "r", encoding="utf-8-sig") as fh:
                    obj = json.load(fh)
                if isinstance(obj, dict):
                    raw_pid = obj.get("pid")
                    raw_ft = obj.get("startFileTimeUtc")
                    if isinstance(raw_pid, int) and not isinstance(raw_pid, bool) and raw_pid > 0:
                        pid = raw_pid
                    if isinstance(raw_ft, str) and re.fullmatch(r"[0-9]+", raw_ft):
                        start_ft = raw_ft
            except Exception:
                pass
            if pid is None or start_ft is None:
                m = re.fullmatch(r"([0-9]+)-([0-9]+)\.json", fname)
                if m:
                    cand_pid = int(m.group(1))
                    if cand_pid > 0:
                        pid = cand_pid
                        start_ft = m.group(2)
            if pid is None or start_ft is None:
                continue
            if not is_verified_process_alive(pid, start_ft):
                try:
                    os.remove(fpath)
                except OSError:
                    pass

    def _open_initial_log_and_lock(self) -> None:
        if self.log_storage == "ramdisk":
            plugin_root = self.ram_plugin_root or os.path.dirname(os.path.dirname(self.log_file))
            self.ram_plugin_root = plugin_root
            locks_dir = os.path.join(plugin_root, ".locks")
            lock_path = None
            try:
                os.makedirs(locks_dir, exist_ok=True)
                self._sweep_dead_ram_locks(locks_dir)
                start_ft = self._start_ft or "0"
                lock_path = os.path.join(locks_dir, f"{os.getpid()}-{start_ft}.json")
                lock_data = {
                    "pid": os.getpid(),
                    "startFileTimeUtc": start_ft,
                    "plugin": "serial-monitor",
                    "kind": "serial-broker",
                    "reason": self.target_key,
                    "startedAt": self._started_iso,
                }
                tmp_lock = lock_path + f".tmp.{os.getpid()}.{threading.get_ident()}"
                with open(tmp_lock, "w", encoding="utf-8") as fh:
                    json.dump(lock_data, fh, indent=2)
                os.replace(tmp_lock, lock_path)

                if not _verify_ramdisk_still_eligible(plugin_root, drive_root_fn=self._drive_root_fn):
                    try:
                        os.remove(lock_path)
                    except OSError:
                        pass
                    self.log_file = default_log_file_for_key(self.target_key)
                    self.log_storage = "disk"
                    self.ram_plugin_root = None
                else:
                    self._log_fh = self._open_log_handle(self.log_file, self._truncate)
                    self._ram_lock_file = lock_path
                    notify_cached_ram_build(async_fire=True)
                    return
            except OSError:
                if lock_path and os.path.isfile(lock_path):
                    try:
                        os.remove(lock_path)
                    except OSError:
                        pass
                self.log_file = default_log_file_for_key(self.target_key)
                self.log_storage = "disk"
                self.ram_plugin_root = None

        try:
            self._log_fh = self._open_log_handle(self.log_file, self._truncate)
        except OSError:
            self._log_fh = None

    def _failover_to_disk_locked(self) -> tuple[str | None, bool]:
        """Must be called with `self._log_lock` held. Preserves `_log_lock -> _lock` hierarchy."""
        if self.log_storage != "ramdisk":
            return None, False
        if self._log_fh is not None:
            try:
                self._log_fh.close()
            except OSError:
                pass
            self._log_fh = None
        if self._ram_lock_file:
            try:
                if os.path.isfile(self._ram_lock_file):
                    os.remove(self._ram_lock_file)
            except OSError:
                pass
            self._ram_lock_file = None
        self.ram_plugin_root = None

        disk_path = default_log_file_for_key(self.target_key)
        try:
            self._log_fh = self._open_log_handle(disk_path, False)
        except OSError:
            self._log_fh = None

        self.log_file = disk_path
        self.log_storage = "disk"
        with self._lock:
            self._marks.clear()
            self._last_mark_offset = 0
            self._last_mark_label = ""
            try:
                self._write_state_file()
            except OSError:
                pass

        notice = f"[{now_ts()}] === [MONITOR] RAMDisk log unavailable; failed over to disk log ({disk_path}) ===\n"
        if self._log_fh is not None:
            try:
                self._log_fh.write(notice)
                self._log_fh.flush()
            except (OSError, ValueError):
                pass
        return notice, True

    def _touch_activity(self) -> None:
        with self._lock:
            self._last_activity_mono = time.monotonic()

    def _broadcast(self, line: str) -> None:
        with self._lock:
            subs = list(self._subscribers)
        dead: list[Subscriber] = []
        for sub in subs:
            if not sub.send_line(line):
                dead.append(sub)
        if dead:
            with self._lock:
                for sub in dead:
                    if sub in self._subscribers:
                        self._subscribers.remove(sub)
                self._last_activity_mono = time.monotonic()

    def _write_log_and_fanout(self, formatted_line: str, is_device_line: bool = False) -> int:
        failover_line: str | None = None
        did_failover = False
        offset = 0
        with self._log_lock:
            if self._log_fh is not None:
                try:
                    if self._log_fh.tell() > MAX_LOG_BYTES:
                        self._log_fh.close()
                        bak = self.log_file + ".1"
                        try:
                            os.replace(self.log_file, bak)
                        except OSError:
                            pass
                        self._log_fh = open(self.log_file, "w", encoding="utf-8", buffering=1)
                        with self._lock:
                            self._marks.clear()
                            self._last_mark_offset = 0
                            self._last_mark_label = ""
                    self._log_fh.write(formatted_line)
                    self._log_fh.flush()
                    offset = self._log_fh.tell()
                except (OSError, ValueError):
                    if self.log_storage == "ramdisk":
                        failover_line, did_failover = self._failover_to_disk_locked()
                        if self._log_fh is not None:
                            try:
                                self._log_fh.write(formatted_line)
                                self._log_fh.flush()
                                offset = self._log_fh.tell()
                            except (OSError, ValueError):
                                pass
            if is_device_line:
                self._lines_logged += 1
        if failover_line:
            self._broadcast(failover_line)
        self._broadcast(formatted_line)
        if did_failover:
            notify_cached_ram_build(async_fire=True)
        return offset

    def _emit_meta(self, message: str) -> int:
        return self._write_log_and_fanout(f"[{now_ts()}] === [MONITOR] {message} ===\n", is_device_line=False)

    def _emit_device_line(self, text: str) -> None:
        self._write_log_and_fanout(f"[{now_ts()}] {text}\n", is_device_line=True)

    def _close_serial_locked(self) -> None:
        if self._ser is not None:
            try:
                self._ser.close()
            except Exception:
                pass
            self._ser = None

    def _write_state_file(self) -> None:
        os.makedirs(os.path.dirname(self.state_file) or ".", exist_ok=True)
        data = {
            "pid": os.getpid(),
            "startFileTimeUtc": self._start_ft,
            "host_pid": self.host_pid,
            "host_name": self.host_name,
            "target_key": self.target_key,
            "port_url": self.port_url,
            "baud": self.baud,
            "ctrl_host": self.ctrl_host,
            "ctrl_port": self.ctrl_port,
            "log_file": self.log_file,
            "log_storage": self.log_storage,
            "ram_lock_file": self._ram_lock_file,
            "idle_timeout": self.idle_timeout,
            "started_at": self._started_iso,
        }
        tmp = self.state_file + f".tmp.{os.getpid()}.{threading.get_ident()}"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2)
        os.replace(tmp, self.state_file)

    def _remove_state_file(self) -> None:
        try:
            if os.path.isfile(self.state_file):
                with open(self.state_file, "r", encoding="utf-8-sig") as fh:
                    cur = json.load(fh)
                if (
                    isinstance(cur, dict)
                    and cur.get("pid") == os.getpid()
                    and _normalize_start_ft(cur.get("startFileTimeUtc")) == _normalize_start_ft(self._start_ft)
                ):
                    os.remove(self.state_file)
        except Exception:
            pass

    def _host_watchdog_loop(self, h_proc: int) -> None:
        k32 = _kernel32()
        try:
            while not self._stop_evt.is_set():
                rc = k32.WaitForSingleObject(wintypes.HANDLE(h_proc), 250)
                if rc == 0:  # WAIT_OBJECT_0 -> Antigravity host exited!
                    self._stop_evt.set()
                    self._wake_evt.set()
                    if self._ctrl_sock is not None:
                        try:
                            self._ctrl_sock.close()
                        except OSError:
                            pass
                    break
        finally:
            k32.CloseHandle(wintypes.HANDLE(h_proc))

    def _ctrl_loop(self) -> None:
        while not self._stop_evt.is_set():
            try:
                conn, _ = self._ctrl_sock.accept()
            except OSError:
                break
            threading.Thread(target=self._handle_client, args=(conn,), daemon=True).start()

    def _read_json_line(self, conn: socket.socket) -> dict | None:
        raw = bytearray()
        while b"\n" not in raw:
            chunk = conn.recv(4096)
            if not chunk:
                return None
            raw.extend(chunk)
        line = bytes(raw).split(b"\n", 1)[0].decode("utf-8", errors="replace").strip()
        return json.loads(line) if line else {}

    def _handle_client(self, conn: socket.socket) -> None:
        conn.settimeout(5.0)
        try:
            req = self._read_json_line(conn)
            if req is None:
                conn.close()
                return
            cmd = req.get("cmd", "")
            if cmd == "subscribe":
                self._handle_subscribe(conn, req)
                return
            if cmd == "lease_port":
                self._handle_lease_port(conn, req)
                return

            resp = self._dispatch_short_cmd(req)
            conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))
        except Exception as exc:
            try:
                conn.sendall((json.dumps({"ok": False, "error": str(exc)}) + "\n").encode("utf-8"))
            except Exception:
                pass
        finally:
            try:
                conn.close()
            except Exception:
                pass

    def _handle_subscribe(self, conn: socket.socket, req: dict) -> None:
        """Keep `conn` open as a live streaming watcher until client disconnects or broker stops."""
        enable_tcp_keepalive(conn, idle_ms=15_000, interval_ms=5_000)
        conn.settimeout(None)
        tail_lines = int(req.get("tail_lines", 20))
        client_pid = int(req.get("client_pid", 0))
        label = str(req.get("label", f"pid-{client_pid}"))

        sub = Subscriber(conn, client_pid=client_pid, label=label)
        with self._lock:
            cur_state = self._state
            cur_log_file = self.log_file
            cur_log_storage = self.log_storage
        ack = {
            "ok": True,
            "broker_pid": os.getpid(),
            "state": cur_state,
            "log_file": cur_log_file,
            "log_storage": cur_log_storage,
        }
        if not sub.send_line(json.dumps(ack) + "\n"):
            return

        if tail_lines > 0 and os.path.isfile(cur_log_file):
            try:
                with open(cur_log_file, "r", encoding="utf-8", errors="replace") as fh:
                    recent = fh.readlines()[-tail_lines:]
                for ln in recent:
                    if not sub.send_line(ln):
                        return
            except Exception:
                pass

        with self._lock:
            if self._stop_evt.is_set():
                sub.send_line(f"{BROKER_STOP_SENTINEL}\n")
                sub.close()
                return
            self._subscribers.append(sub)
            self._last_activity_mono = time.monotonic()

        # Block reading until the watcher disconnects (EOF) or socket closes on shutdown
        try:
            while not self._stop_evt.is_set():
                data = conn.recv(256)
                if not data:
                    break
        except OSError:
            pass
        finally:
            with self._lock:
                if sub in self._subscribers:
                    self._subscribers.remove(sub)
                self._last_activity_mono = time.monotonic()
            sub.close()
            self._wake_evt.set()

    def _handle_lease_port(self, conn: socket.socket, req: dict) -> None:
        """
        Connection-tied exclusive port lease for `esptool`.
        Releases the serial port immediately; if the client crashes (EOF), re-acquires automatically in ms.
        """
        reason = str(req.get("reason", "esptool"))
        holder_pid = int(req.get("pid", 0))
        timeout = float(req.get("timeout", DEFAULT_PAUSE_TIMEOUT))
        self._touch_activity()

        with self._lock:
            prev_lease_holder = self._lease_holder
            prev_paused_until = self._paused_until
            prev_pause_reason = self._pause_reason
            prev_state = self._state
            self._lease_holder = {"pid": holder_pid, "reason": reason, "since": now_ts()}
            self._paused_until = time.monotonic() + timeout
            self._pause_reason = f"{reason} (pid={holder_pid})"
            self._close_serial_locked()
            self._state = "leased"
        self._wake_evt.set()
        if not self._not_connecting_evt.wait(timeout=4.0):
            with self._lock:
                self._lease_holder = prev_lease_holder
                self._paused_until = prev_paused_until
                self._pause_reason = prev_pause_reason
                self._state = prev_state
            self._wake_evt.set()
            conn.sendall(
                (json.dumps({"ok": False, "error": "Broker busy establishing serial connection"}) + "\n").encode("utf-8")
            )
            return
        time.sleep(0.08)  # Allow remote hub4com to recycle single-client TCP state
        self._emit_meta(f"Paused for {reason} (pid={holder_pid})")

        conn.sendall((json.dumps({"ok": True, "state": "leased"}) + "\n").encode("utf-8"))

        do_reset = False
        released_cleanly = False
        conn.settimeout(timeout)
        try:
            rel = self._read_json_line(conn)
            if rel and rel.get("cmd") == "release_port":
                released_cleanly = True
                do_reset = bool(rel.get("reset", False))
                conn.sendall((json.dumps({"ok": True}) + "\n").encode("utf-8"))
        except Exception:
            pass
        finally:
            with self._lock:
                self._lease_holder = None
                self._paused_until = 0.0
                self._pause_reason = ""
                if self._state == "leased":
                    self._state = "resuming"
                if do_reset:
                    self._reboot_err = None
                    self._reboot_done_evt.clear()
                    self._reboot_req_evt.set()
                self._last_activity_mono = time.monotonic()
            if released_cleanly:
                suffix = ", reset queued" if do_reset else ""
                self._emit_meta(f"Resuming after {reason} (pid={holder_pid}{suffix})")
            else:
                self._emit_meta(f"Upload lease holder (pid={holder_pid}) disconnected unexpectedly; resuming immediately")
            self._wake_evt.set()

    def _dispatch_short_cmd(self, req: dict) -> dict:
        cmd = req.get("cmd", "")
        if cmd == "ping":
            with self._lock:
                idle_elapsed = time.monotonic() - self._last_activity_mono
                idle_rem = (
                    None
                    if (self._subscribers or self._lease_holder or self._paused_until > 0 or self.idle_timeout <= 0)
                    else max(0.0, round(self.idle_timeout - idle_elapsed, 1))
                )
                return {
                    "ok": True,
                    "state": self._state,
                    "watchers": [
                        {"pid": s.client_pid, "label": s.label, "connected_at": s.connected_at}
                        for s in self._subscribers
                    ],
                    "watcher_count": len(self._subscribers),
                    "lease_holder": self._lease_holder,
                    "lines_logged": self._lines_logged,
                    "bytes_rx": self._bytes_rx,
                    "marks": dict(self._marks),
                    "last_mark_label": self._last_mark_label,
                    "last_mark_offset": self._last_mark_offset,
                    "idle_seconds_remaining": idle_rem,
                    "log_file": self.log_file,
                    "log_storage": self.log_storage,
                }

        self._touch_activity()

        if cmd == "pause":
            timeout = float(req.get("timeout", DEFAULT_PAUSE_TIMEOUT))
            reason = str(req.get("reason", "cli"))
            with self._lock:
                self._paused_until = time.monotonic() + timeout
                self._pause_reason = reason
                self._close_serial_locked()
                self._state = "paused"
            self._wake_evt.set()
            time.sleep(0.08)
            self._emit_meta(f"Paused ({reason}; auto-resume in {int(timeout)}s)")
            return {"ok": True, "state": "paused"}

        if cmd == "resume":
            reason = str(req.get("reason", "cli"))
            do_reset = bool(req.get("reset", False))
            with self._lock:
                was_paused = self._paused_until > 0
                self._paused_until = 0.0
                self._pause_reason = ""
                if self._state in ("paused", "leased"):
                    self._state = "resuming"
                if do_reset:
                    self._reboot_err = None
                    self._reboot_done_evt.clear()
                    self._reboot_req_evt.set()
            if was_paused:
                suffix = ", reset queued" if do_reset else ""
                self._emit_meta(f"Resuming ({reason}{suffix})")
            self._wake_evt.set()
            return {"ok": True, "state": self._state}

        if cmd == "mark":
            label = str(req.get("label", "checkpoint")).strip() or "checkpoint"
            offset = self._write_log_and_fanout(f"[{now_ts()}] === [MARK] {label} ===\n", is_device_line=False)
            with self._lock:
                self._marks[label] = offset
                self._last_mark_label = label
                self._last_mark_offset = offset
            return {"ok": True, "label": label, "offset": offset, "log_file": self.log_file}

        if cmd == "reboot":
            capture_sec = float(req.get("capture", 0.0))
            failover_line: str | None = None
            did_failover = False
            with self._log_lock:
                pre_log_file = self.log_file
                start_offset = 0
                if self._log_fh is not None:
                    try:
                        self._log_fh.flush()
                        start_offset = self._log_fh.tell()
                    except (OSError, ValueError):
                        if self.log_storage == "ramdisk":
                            failover_line, did_failover = self._failover_to_disk_locked()
                            pre_log_file = self.log_file
                            if self._log_fh is not None:
                                try:
                                    self._log_fh.flush()
                                    start_offset = self._log_fh.tell()
                                except (OSError, ValueError):
                                    start_offset = 0
            if failover_line:
                self._broadcast(failover_line)
            if did_failover:
                notify_cached_ram_build(async_fire=True)

            with self._lock:
                if self._paused_until > 0 or self._lease_holder is not None:
                    return {"ok": False, "error": f"Monitor is currently busy ({self._state})"}
                self._reboot_err = None
                self._reboot_done_evt.clear()
                self._reboot_req_evt.set()
            self._wake_evt.set()
            if not self._reboot_done_evt.wait(timeout=5.0):
                return {"ok": False, "error": "Timed out waiting for broker to pulse RTS"}
            if self._reboot_err:
                return {"ok": False, "error": self._reboot_err}
            captured = ""
            if capture_sec > 0:
                time.sleep(capture_sec)
                cur_log = self.log_file
                if cur_log != pre_log_file:
                    start_offset = 0
                try:
                    if os.path.isfile(cur_log):
                        if os.path.getsize(cur_log) < start_offset:
                            start_offset = 0
                        with open(cur_log, "r", encoding="utf-8", errors="replace") as fh:
                            fh.seek(start_offset)
                            captured = fh.read()
                except OSError:
                    captured = ""
            return {"ok": True, "offset": start_offset, "captured": captured}

        if cmd == "stop":
            self._emit_meta("Stopping serial broker daemon")
            with self._lock:
                subs = list(self._subscribers)
                self._subscribers.clear()
            for sub in subs:
                sub.send_line(f"{BROKER_STOP_SENTINEL}\n")
                sub.close()
            self._stop_evt.set()
            self._wake_evt.set()
            try:
                self._ctrl_sock.close()
            except Exception:
                pass
            return {"ok": True, "state": "stopping"}

        return {"ok": False, "error": f"Unknown command '{cmd}'"}

    def run(self) -> int:
        if self.host_pid:
            h_proc = open_process_synchronize_handle(self.host_pid)
            if h_proc is None:
                # Host IDE already exited before broker finished initializing
                return 0
            threading.Thread(target=self._host_watchdog_loop, args=(h_proc,), daemon=True).start()

        partial = bytearray()
        last_rx_monotonic = 0.0
        backoff = 0.15
        ever_connected = False
        waited_for_upload_notice = False
        last_ram_probe = time.monotonic()

        try:
            self._ctrl_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            self._ctrl_sock.bind(("127.0.0.1", 0))
            self._ctrl_sock.listen(16)
            self.ctrl_host, self.ctrl_port = self._ctrl_sock.getsockname()

            self._open_initial_log_and_lock()
            self._write_state_file()
            threading.Thread(target=self._ctrl_loop, daemon=True).start()

            host_tag = f", host={self.host_name}:{self.host_pid}" if self.host_pid else ""
            self._emit_meta(
                f"Broker started on {self.port_url} @ {self.baud} baud (pid={os.getpid()}, ctrl=127.0.0.1:{self.ctrl_port}{host_tag})"
            )

            while not self._stop_evt.is_set():
                now_m = time.monotonic()

                # Lightweight ~2s idle probe if RAMDisk log vanished while idle
                if self.log_storage == "ramdisk" and (now_m - last_ram_probe) >= 2.0:
                    last_ram_probe = now_m
                    if not os.path.isfile(self.log_file):
                        failover_line = None
                        did_failover = False
                        with self._log_lock:
                            if self.log_storage == "ramdisk" and not os.path.isfile(self.log_file):
                                failover_line, did_failover = self._failover_to_disk_locked()
                        if failover_line:
                            self._broadcast(failover_line)
                        if did_failover:
                            notify_cached_ram_build(async_fire=True)

                # Check idle auto-shutdown when 0 watchers and 0 leases/pauses are active
                with self._lock:
                    has_watchers = len(self._subscribers) > 0
                    has_lease = self._lease_holder is not None
                    paused_until = self._paused_until
                    idle_elapsed = now_m - self._last_activity_mono

                if not has_watchers and not has_lease and paused_until == 0 and self.idle_timeout > 0:
                    if idle_elapsed >= self.idle_timeout:
                        self._emit_meta(f"Idle for {int(self.idle_timeout)}s with 0 watchers; shutting down broker")
                        break

                # Handle leased / paused state & safety timeout
                if paused_until > 0:
                    if now_m >= paused_until:
                        with self._lock:
                            self._paused_until = 0.0
                            self._pause_reason = ""
                            self._lease_holder = None
                        self._emit_meta("Pause/lease safety timeout elapsed; auto-resuming")
                    else:
                        self._wake_evt.wait(timeout=min(0.5, paused_until - now_m))
                        self._wake_evt.clear()
                        continue

                # Connect to physical/RFC2217 serial port if needed
                with self._lock:
                    ser = self._ser
                if ser is None:
                    # Probe upload_<hash>.lock before opening serial port so mid-upload spawn waits passively
                    upload_probe = FileLock(upload_lock_file_for_key(self.target_key), timeout=0.0, poll_interval=0.0)
                    upload_busy = False
                    try:
                        upload_probe.acquire()
                        upload_probe.release()
                    except (TimeoutError, OSError):
                        upload_busy = True

                    if upload_busy:
                        with self._lock:
                            self._state = "leased"
                            if self._lease_holder is None:
                                self._lease_holder = {"pid": 0, "reason": "esptool", "since": now_ts()}
                        if not waited_for_upload_notice:
                            waited_for_upload_notice = True
                            self._emit_meta(f"Waiting for active upload to finish before opening {self.port_url}")
                        self._wake_evt.wait(timeout=0.15)
                        self._wake_evt.clear()
                        continue

                    if waited_for_upload_notice:
                        waited_for_upload_notice = False
                        with self._lock:
                            if self._lease_holder and self._lease_holder.get("pid") == 0:
                                self._lease_holder = None
                            if self._state == "leased" and self._paused_until == 0:
                                self._state = "resuming"

                    self._not_connecting_evt.clear()
                    try:
                        new_ser = open_serial_passive(self.port_url, self.baud)
                        with self._lock:
                            if self._paused_until > 0 or self._stop_evt.is_set():
                                new_ser.close()
                                continue
                            prev_state = self._state
                            self._ser = new_ser
                            self._state = "streaming"
                            ser = new_ser
                        if not ever_connected:
                            ever_connected = True
                            self._emit_meta(f"Connected to {self.port_url} @ {self.baud} baud")
                        elif prev_state == "reconnecting":
                            self._emit_meta(f"Reconnected to {self.port_url} @ {self.baud} baud")
                        backoff = 0.15
                    except Exception as exc:
                        with self._lock:
                            self._state = "reconnecting"
                        if backoff >= 1.5:
                            self._emit_meta(f"Reconnect pending ({exc})")
                        self._wake_evt.wait(timeout=backoff)
                        self._wake_evt.clear()
                        backoff = min(backoff * 1.7, 3.0)
                        continue
                    finally:
                        self._not_connecting_evt.set()

                # Handle queued hardware reboot into normal mode (3,6)
                if self._reboot_req_evt.is_set():
                    self._reboot_req_evt.clear()
                    try:
                        self._emit_meta("Triggering hardware reset via RTS pulse")
                        ser.dtr = False
                        ser.rts = True
                        time.sleep(0.1)
                        ser.rts = False
                        self._reboot_err = None
                    except Exception as exc:
                        self._reboot_err = str(exc)
                    finally:
                        self._reboot_done_evt.set()

                # Read available UART data
                try:
                    chunk = ser.read(1024)
                except Exception as exc:
                    with self._lock:
                        if self._ser is ser:
                            self._close_serial_locked()
                            if self._paused_until == 0:
                                self._state = "reconnecting"
                    if self._paused_until == 0 and not self._stop_evt.is_set():
                        self._emit_meta(f"Serial link dropped ({exc}); reconnecting...")
                    continue

                if chunk:
                    with self._lock:
                        self._bytes_rx += len(chunk)
                    partial.extend(chunk)
                    last_rx_monotonic = time.monotonic()
                    while b"\n" in partial:
                        raw_line, _, rest = partial.partition(b"\n")
                        partial = bytearray(rest)
                        text = raw_line.rstrip(b"\r").decode("utf-8", errors="replace")
                        self._emit_device_line(text)
                elif partial and (time.monotonic() - last_rx_monotonic) >= 0.25:
                    text = bytes(partial).rstrip(b"\r").decode("utf-8", errors="replace")
                    partial.clear()
                    self._emit_device_line(text)
        except KeyboardInterrupt:
            pass
        finally:
            if partial:
                text = bytes(partial).rstrip(b"\r").decode("utf-8", errors="replace")
                self._emit_device_line(text)
            with self._lock:
                subs = list(self._subscribers)
                self._subscribers.clear()
                self._close_serial_locked()
            for sub in subs:
                sub.close()
            if self._ctrl_sock is not None:
                try:
                    self._ctrl_sock.close()
                except Exception:
                    pass
            self._remove_state_file()
            with self._log_lock:
                if self._log_fh is not None:
                    try:
                        self._log_fh.close()
                    except Exception:
                        pass
                    self._log_fh = None
            if self._ram_lock_file:
                try:
                    if os.path.isfile(self._ram_lock_file):
                        os.remove(self._ram_lock_file)
                except OSError:
                    pass
                self._ram_lock_file = None
                notify_cached_ram_build(async_fire=False)
        return 0


# ---------------------------------------------------------------------------
# Public Upload Lease Helper (used by pio_hub4com_rfc2217.py)
# ---------------------------------------------------------------------------

class UploadPortLease:
    """
    Serializes concurrent `esptool` uploads across conversations via an OS file mutex
    AND holds a live connection-tied `lease_port` socket on any running `serial_monitor.py` broker.
    """

    def __init__(self, port_spec: str | None, reason: str = "esptool", timeout: float = DEFAULT_PAUSE_TIMEOUT):
        self.port_spec = port_spec
        self.reason = reason
        self.timeout = timeout
        self._file_lock: FileLock | None = None
        self._lease_sock: socket.socket | None = None
        self.broker_active = False

    def acquire(self) -> "UploadPortLease":
        if not self.port_spec:
            return self
        key = canonical_target_key(self.port_spec)
        # 1. Serialize against concurrent esptool processes from other conversations/projects
        flock = FileLock(upload_lock_file_for_key(key), timeout=self.timeout, poll_interval=0.1)
        flock.acquire()
        self._file_lock = flock

        # 2. Coordinate with spawn_<hash>.lock before inspecting mon_<hash>.json and leasing
        try:
            with FileLock(spawn_lock_file_for_key(key), timeout=15.0):
                sf = state_file_for_key(key)
                if not os.path.isfile(sf):
                    return self
                info = None
                try:
                    with open(sf, "r", encoding="utf-8-sig") as fh:
                        info = json.load(fh)
                except Exception:
                    info = None
                if not isinstance(info, dict) or not info.get("ctrl_host") or not info.get("ctrl_port"):
                    _cleanup_stale_state_file(sf, info if isinstance(info, dict) else None)
                    return self

                pid = info.get("pid")
                start_ft = info.get("startFileTimeUtc")
                if not is_verified_process_alive(pid, start_ft):
                    _cleanup_stale_state_file(sf, info)
                    return self

                sock = None
                try:
                    sock = socket.create_connection((info["ctrl_host"], int(info["ctrl_port"])), timeout=6.0)
                    sock.settimeout(6.0)
                    req = {
                        "cmd": "lease_port",
                        "reason": self.reason,
                        "pid": os.getpid(),
                        "timeout": self.timeout,
                    }
                    sock.sendall((json.dumps(req) + "\n").encode("utf-8"))
                    buf = bytearray()
                    while b"\n" not in buf:
                        chunk = sock.recv(4096)
                        if not chunk:
                            break
                        buf.extend(chunk)
                    raw_line = bytes(buf).split(b"\n", 1)[0].decode("utf-8", errors="replace").strip()
                    resp = json.loads(raw_line) if raw_line else {}
                except Exception as exc:
                    if sock is not None:
                        try:
                            sock.close()
                        except Exception:
                            pass
                    raise RuntimeError(
                        f"Active serial monitor broker (pid={pid}) holds {key}, but lease_port failed: {exc}"
                    ) from exc

                if not resp.get("ok"):
                    try:
                        sock.close()
                    except Exception:
                        pass
                    detail = resp.get("error") or resp
                    raise RuntimeError(
                        f"Active serial monitor broker (pid={pid}) holds {key}, but lease_port failed: {detail}"
                    )
                self._lease_sock = sock
                self.broker_active = True
        except BaseException:
            self.release()
            raise
        return self

    def release(self, reset: bool = False) -> None:
        if self._lease_sock is not None:
            sock = self._lease_sock
            self._lease_sock = None
            try:
                sock.settimeout(3.0)
                sock.sendall((json.dumps({"cmd": "release_port", "reset": reset}) + "\n").encode("utf-8"))
                sock.recv(1024)
            except Exception:
                pass
            finally:
                try:
                    sock.close()
                except Exception:
                    pass
        if self._file_lock is not None:
            self._file_lock.release()
            self._file_lock = None


# Backwards-compatible shims
def notify_pause_if_running(port_spec: str | None, reason: str = "esptool", timeout: float = DEFAULT_PAUSE_TIMEOUT) -> UploadPortLease | None:
    if not port_spec:
        return None
    lease = UploadPortLease(port_spec, reason=reason, timeout=timeout).acquire()
    return lease


def notify_resume(lease: UploadPortLease | None, reason: str = "esptool", reset: bool = False) -> None:
    if lease is not None:
        lease.release(reset=reset)


# ---------------------------------------------------------------------------
# CLI Subcommand Implementations
# ---------------------------------------------------------------------------

def cmd_broker_internal(args: argparse.Namespace) -> int:
    broker = SerialBrokerDaemon(
        port_url=args.port,
        baud=args.baud,
        log_file=args.log,
        idle_timeout=args.idle_timeout,
        truncate=args.truncate,
        host_pid=args.host_pid,
        host_name=args.host_name,
        log_storage=args.log_storage,
        ram_plugin_root=args.ram_plugin_root,
    )
    return broker.run()


def cmd_ensure(args: argparse.Namespace) -> int:
    mon = ensure_broker(
        port_url=args.port,
        baud=args.baud,
        idle_timeout=args.idle_timeout,
        truncate=args.truncate,
    )
    print(json.dumps(mon, indent=2))
    return 0


def cmd_watch(args: argparse.Namespace) -> int:
    """
    Start (if needed) and subscribe to the detached serial broker, streaming output to stdout.
    Self-heals automatically if the broker process crashes; exits cleanly if `stop` is invoked.
    """
    first_attach = True
    try:
        while True:
            mon = ensure_broker(
                port_url=args.port,
                baud=args.baud,
                idle_timeout=args.idle_timeout,
                truncate=(args.truncate and first_attach),
            )
            tail_n = args.tail if first_attach else 0
            first_attach = False

            stopped_intentionally = False
            disconnect_err = None
            try:
                with socket.create_connection((mon["ctrl_host"], int(mon["ctrl_port"])), timeout=5.0) as sock:
                    enable_tcp_keepalive(sock, idle_ms=15_000, interval_ms=5_000)
                    req = {
                        "cmd": "subscribe",
                        "tail_lines": tail_n,
                        "client_pid": os.getpid(),
                        "label": args.label or f"watch-{os.getpid()}",
                    }
                    sock.sendall((json.dumps(req) + "\n").encode("utf-8"))
                    sock.settimeout(None)

                    buf = bytearray()
                    got_ack = False
                    while True:
                        chunk = sock.recv(4096)
                        if not chunk:
                            break
                        buf.extend(chunk)
                        while b"\n" in buf:
                            raw_line, _, rest = buf.partition(b"\n")
                            buf = bytearray(rest)
                            line = raw_line.decode("utf-8", errors="replace")
                            if not got_ack:
                                got_ack = True
                                ack = json.loads(line)
                                if not ack.get("ok"):
                                    sys.stderr.write(f"Failed to subscribe to broker: {ack}\n")
                                    return 1
                                msg = (
                                    f"[{now_ts()}] === [WATCH] Attached to broker pid={ack.get('broker_pid')} "
                                    f"({mon['target_key']}, state={ack.get('state')}) ===\n"
                                )
                                sys.stdout.write(msg)
                                sys.stdout.flush()
                                continue
                            if line.strip() == BROKER_STOP_SENTINEL:
                                stopped_intentionally = True
                                break
                            out_line = line + "\n"
                            sys.stdout.write(out_line)
                            sys.stdout.flush()
                        if stopped_intentionally:
                            break
            except KeyboardInterrupt:
                return 0
            except Exception as exc:
                disconnect_err = str(exc)

            if stopped_intentionally:
                sys.stdout.write(f"[{now_ts()}] === [WATCH] Broker stopped; exiting watcher ===\n")
                sys.stdout.flush()
                return 0

            # Unexpected broker EOF / process tree cleanup -> brief pause and failover via ensure_broker()
            detail = f" ({disconnect_err})" if disconnect_err else " (EOF)"
            sys.stdout.write(f"[{now_ts()}] === [WATCH] Broker disconnected{detail}; failing over in 0.5s... ===\n")
            sys.stdout.flush()
            time.sleep(0.5)
    except KeyboardInterrupt:
        return 0


def cmd_status(args: argparse.Namespace) -> int:
    monitors = list_active_monitors(cleanup_stale=True)
    if args.port:
        key = canonical_target_key(args.port)
        monitors = [m for m in monitors if m.get("target_key") == key]
    if not monitors:
        print("No active serial monitors.")
        return 0
    print(json.dumps(monitors, indent=2))
    return 0


def cmd_mark(args: argparse.Namespace) -> int:
    mon = resolve_running_monitor(args.port)
    resp = send_ctrl_request(mon["ctrl_host"], int(mon["ctrl_port"]), {"cmd": "mark", "label": args.label})
    if not resp.get("ok"):
        sys.stderr.write(f"Failed to mark log: {resp}\n")
        return 1
    print(f"Marked '{resp['label']}' at offset {resp['offset']} in {resp['log_file']}")
    return 0


def cmd_tail(args: argparse.Namespace) -> int:
    mon = resolve_running_monitor(args.port)
    log_file = mon["log_file"]
    if not os.path.isfile(log_file):
        sys.stderr.write(f"Log file '{log_file}' does not exist.\n")
        return 1

    if args.since_mark is not None:
        marks = mon.get("marks") or {}
        if args.since_mark == "":
            offset = int(mon.get("last_mark_offset", 0))
        else:
            if args.since_mark not in marks:
                sys.stderr.write(f"Mark label '{args.since_mark}' not found (available: {list(marks.keys())}).\n")
                return 1
            offset = int(marks[args.since_mark])
        with open(log_file, "r", encoding="utf-8", errors="replace") as fh:
            fh.seek(offset)
            sys.stdout.write(fh.read())
        return 0

    if args.lines < 0:
        sys.stderr.write(f"Invalid --lines value '{args.lines}': must be >= 0.\n")
        return 1
    if args.lines == 0:
        return 0
    with open(log_file, "r", encoding="utf-8", errors="replace") as fh:
        lines = fh.readlines()
    for line in lines[-args.lines :]:
        sys.stdout.write(line)
    return 0


def cmd_reboot(args: argparse.Namespace) -> int:
    try:
        mon = resolve_running_monitor(args.port)
    except RuntimeError:
        if not args.port:
            raise
        # No active broker; serialize against concurrent esptool uploads via upload_<hash>.lock
        key = canonical_target_key(args.port)
        with FileLock(upload_lock_file_for_key(key), timeout=DEFAULT_PAUSE_TIMEOUT, poll_interval=0.1):
            ser = open_serial_passive(args.port, DEFAULT_BAUD)
            try:
                ser.dtr = False
                ser.rts = True
                time.sleep(0.1)
                ser.rts = False
                if args.capture > 0:
                    end = time.monotonic() + args.capture
                    buf = bytearray()
                    while time.monotonic() < end:
                        buf.extend(ser.read(1024))
                    sys.stdout.write(buf.decode("utf-8", errors="replace"))
                else:
                    print("Reboot triggered.")
            finally:
                ser.close()
        return 0

    timeout = max(8.0, args.capture + 6.0)
    resp = send_ctrl_request(
        mon["ctrl_host"],
        int(mon["ctrl_port"]),
        {"cmd": "reboot", "capture": args.capture},
        timeout=timeout,
    )
    if not resp.get("ok"):
        sys.stderr.write(f"Reboot failed: {resp.get('error')}\n")
        return 1
    if args.capture > 0:
        sys.stdout.write(resp.get("captured", ""))
    else:
        print("Reboot triggered.")
    return 0


def cmd_pause(args: argparse.Namespace) -> int:
    mon = resolve_running_monitor(args.port)
    resp = send_ctrl_request(
        mon["ctrl_host"],
        int(mon["ctrl_port"]),
        {"cmd": "pause", "timeout": args.timeout, "reason": "cli"},
    )
    print(json.dumps(resp))
    return 0 if resp.get("ok") else 1


def cmd_resume(args: argparse.Namespace) -> int:
    mon = resolve_running_monitor(args.port)
    resp = send_ctrl_request(mon["ctrl_host"], int(mon["ctrl_port"]), {"cmd": "resume", "reason": "cli"})
    print(json.dumps(resp))
    return 0 if resp.get("ok") else 1


def cmd_stop(args: argparse.Namespace) -> int:
    if args.all:
        monitors = list_active_monitors(cleanup_stale=True)
        rc = 0
        for mon in monitors:
            if stop_monitor_entry(mon):
                print(f"Stopped broker on {mon['target_key']} (pid={mon['pid']}).")
            else:
                sys.stderr.write(f"Failed to stop broker on {mon['target_key']} (pid={mon['pid']}).\n")
                rc = 1
        if not monitors:
            print("No active serial monitors.")
        return rc

    mon = resolve_running_monitor(args.port)
    if not stop_monitor_entry(mon):
        sys.stderr.write(f"Failed to stop broker on {mon['target_key']} (pid={mon['pid']}).\n")
        return 1
    print(f"Stopped broker on {mon['target_key']} (pid={mon['pid']}).")
    return 0


def build_parser() -> argparse.ArgumentParser:
    default_port = os.environ.get("AGY_SERIAL_PORT")
    parser = argparse.ArgumentParser(description="Cooperative multi-client RFC2217 / COM serial monitor broker for Antigravity.")
    sub = parser.add_subparsers(dest="subcmd", required=True)

    # Internal detached broker entrypoint
    p_brk = sub.add_parser("_broker")
    p_brk.add_argument("--port", required=True)
    p_brk.add_argument("--baud", type=int, default=DEFAULT_BAUD)
    p_brk.add_argument("--idle-timeout", type=float, default=DEFAULT_IDLE_TIMEOUT)
    p_brk.add_argument("--log", required=True)
    p_brk.add_argument("--log-storage", choices=["ramdisk", "disk"], default="disk")
    p_brk.add_argument("--ram-plugin-root", default=None)
    p_brk.add_argument("--truncate", action="store_true")
    p_brk.add_argument("--host-pid", type=int, default=None)
    p_brk.add_argument("--host-name", type=str, default=None)
    p_brk.set_defaults(func=cmd_broker_internal)

    # `watch` (and alias `start`) for per-conversation Background Task UI streaming
    for name in ("watch", "start"):
        p_w = sub.add_parser(name, help="Auto-start broker (if needed) and stream live serial output to stdout.")
        p_w.add_argument("--port", "-p", default=default_port, required=(default_port is None), help="COM port or rfc2217:// URL")
        p_w.add_argument("--baud", "-b", type=int, default=DEFAULT_BAUD, help=f"Baud rate (default: {DEFAULT_BAUD})")
        p_w.add_argument("--tail", type=int, default=20, help="Recent log lines to replay on attach (default: 20, 0 for none)")
        p_w.add_argument("--idle-timeout", type=float, default=DEFAULT_IDLE_TIMEOUT, help=f"Broker idle auto-exit seconds (default: {int(DEFAULT_IDLE_TIMEOUT)})")
        p_w.add_argument("--label", default=None, help="Optional watcher label shown in `status`")
        p_w.add_argument("--truncate", action="store_true", help="Truncate log file if starting a fresh broker")
        p_w.set_defaults(func=cmd_watch)

    p_ens = sub.add_parser("ensure", help="Ensure detached broker is running for --port and return immediately.")
    p_ens.add_argument("--port", "-p", default=default_port, required=(default_port is None))
    p_ens.add_argument("--baud", "-b", type=int, default=DEFAULT_BAUD)
    p_ens.add_argument("--idle-timeout", type=float, default=DEFAULT_IDLE_TIMEOUT)
    p_ens.add_argument("--truncate", action="store_true")
    p_ens.set_defaults(func=cmd_ensure)

    p_status = sub.add_parser("status", help="Show status of active serial broker(s) and watchers.")
    p_status.add_argument("--port", "-p", default=None, help="Optional target port filter")
    p_status.set_defaults(func=cmd_status)

    p_mark = sub.add_parser("mark", help="Write a named marker line into the serial log (tracked per label).")
    p_mark.add_argument("label", nargs="?", default="checkpoint", help="Marker label text")
    p_mark.add_argument("--port", "-p", default=default_port, help="Optional target port")
    p_mark.set_defaults(func=cmd_mark)

    p_tail = sub.add_parser("tail", help="Print recent lines or lines since a named `mark`.")
    p_tail.add_argument("--lines", "-n", type=int, default=50, help="Number of trailing lines (default: 50)")
    p_tail.add_argument(
        "--since-mark",
        nargs="?",
        const="",
        default=None,
        metavar="LABEL",
        help="Print lines after `mark` (optionally pass LABEL for concurrent safety)",
    )
    p_tail.add_argument("--port", "-p", default=default_port, help="Optional target port")
    p_tail.set_defaults(func=cmd_tail)

    p_reboot = sub.add_parser("reboot", help="Pulse RTS to reboot target into normal mode (3,6).")
    p_reboot.add_argument("--capture", "-c", type=float, default=0.0, help="Seconds of post-reboot serial log to capture")
    p_reboot.add_argument("--port", "-p", default=default_port, help="Optional target port")
    p_reboot.set_defaults(func=cmd_reboot)

    p_pause = sub.add_parser("pause", help="Temporarily release the serial port.")
    p_pause.add_argument("--timeout", "-t", type=float, default=DEFAULT_PAUSE_TIMEOUT)
    p_pause.add_argument("--port", "-p", default=default_port)
    p_pause.set_defaults(func=cmd_pause)

    p_resume = sub.add_parser("resume", help="Resume a paused serial broker immediately.")
    p_resume.add_argument("--port", "-p", default=default_port)
    p_resume.set_defaults(func=cmd_resume)

    p_stop = sub.add_parser("stop", help="Stop active serial broker daemon and attached watchers.")
    p_stop.add_argument("--port", "-p", default=default_port)
    p_stop.add_argument("--all", action="store_true", help="Stop all active serial brokers")
    p_stop.set_defaults(func=cmd_stop)

    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
