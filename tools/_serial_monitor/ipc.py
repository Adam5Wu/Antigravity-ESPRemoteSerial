"""Cross-process file locking, broker TCP IPC, discovery, spawning, and UploadPortLease."""

from __future__ import annotations

import json
import msvcrt
import os
import socket
import subprocess
import sys
import time

from .paths import (
    DEFAULT_BAUD,
    DEFAULT_IDLE_TIMEOUT,
    DEFAULT_PAUSE_TIMEOUT,
    FACADE_SCRIPT_PATH,
    canonical_target_key,
    normalize_start_ft,
    resolve_runtime_dir,
    spawn_lock_file_for_key,
    state_file_for_key,
    upload_lock_file_for_key,
)
from .ramdisk import notify_cached_ram_build, remove_ram_lock_if_owned, resolve_default_log_target
from .win32_proc import (
    _parse_valid_pid,
    find_antigravity_host_process,
    is_verified_process_alive,
    terminate_verified_process,
)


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


def enable_tcp_keepalive(sock: socket.socket, idle_ms: int = 10_000, interval_ms: int = 3_000) -> None:
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
        if hasattr(socket, "SIO_KEEPALIVE_VALS"):
            sock.ioctl(socket.SIO_KEEPALIVE_VALS, (1, idle_ms, interval_ms))
    except Exception:
        pass


def read_json_line(conn: socket.socket, allow_eof_line: bool = False) -> dict | None:
    raw = bytearray()
    while b"\n" not in raw:
        chunk = conn.recv(4096)
        if not chunk:
            if not allow_eof_line:
                return None
            break
        raw.extend(chunk)
    line = bytes(raw).split(b"\n", 1)[0].decode("utf-8", errors="replace").strip()
    if not line:
        return None if not allow_eof_line else {}
    return json.loads(line)


def send_ctrl_request(ctrl_host: str, ctrl_port: int, payload: dict, timeout: float = 5.0) -> dict:
    with socket.create_connection((ctrl_host, ctrl_port), timeout=timeout) as sock:
        sock.settimeout(timeout)
        sock.sendall((json.dumps(payload) + "\n").encode("utf-8"))
        resp = read_json_line(sock, allow_eof_line=True)
    return resp if resp else {"ok": False, "error": "empty response"}


def remove_state_file_if_owned(state_path: str | None, expected_pid: object, expected_start_ft: object) -> bool:
    if not isinstance(state_path, str) or not state_path:
        return False
    exp_pid = _parse_valid_pid(expected_pid)
    if exp_pid is None:
        return False
    exp_ft = normalize_start_ft(expected_start_ft)

    try:
        with open(state_path, "r", encoding="utf-8-sig") as fh:
            cur = json.load(fh)
    except (FileNotFoundError, json.JSONDecodeError, ValueError, OSError):
        return False

    if (
        isinstance(cur, dict)
        and _parse_valid_pid(cur.get("pid")) == exp_pid
        and normalize_start_ft(cur.get("startFileTimeUtc")) == exp_ft
    ):
        try:
            os.remove(state_path)
            return True
        except OSError:
            return False
    return False


def _cleanup_stale_state_file(fpath: str, info: dict | None = None) -> None:
    if isinstance(info, dict) and "pid" in info:
        remove_state_file_if_owned(fpath, info.get("pid"), info.get("startFileTimeUtc"))
        ram_lock = info.get("ram_lock_file")
        if isinstance(ram_lock, str) and ram_lock:
            remove_ram_lock_if_owned(ram_lock, info.get("pid"), info.get("startFileTimeUtc"))
        return

    # Only unlink when `fpath` is genuinely corrupt JSON, non-dict, or missing required fields
    try:
        with open(fpath, "r", encoding="utf-8-sig") as fh:
            cur = json.load(fh)
        if isinstance(cur, dict) and "pid" in cur and cur.get("ctrl_host") and cur.get("ctrl_port"):
            return
    except FileNotFoundError:
        return
    except (json.JSONDecodeError, ValueError):
        pass
    except OSError:
        return
    try:
        os.remove(fpath)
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
        except (json.JSONDecodeError, ValueError):
            if cleanup_stale:
                _cleanup_stale_state_file(fpath)
            continue
        except OSError:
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
        if state_file:
            remove_state_file_if_owned(state_file, pid, start_ft)
        if isinstance(ram_lock_file, str) and ram_lock_file:
            remove_ram_lock_if_owned(ram_lock_file, pid, start_ft)
        notify_cached_ram_build(async_fire=False)
        return True
    return terminated


def resolve_running_monitor(port_spec: str | None, allow_unresponsive: bool = False) -> dict:
    monitors = list_active_monitors(cleanup_stale=True)
    selected: dict | None = None
    if port_spec:
        key = canonical_target_key(port_spec)
        for mon in monitors:
            if mon.get("target_key") == key:
                selected = mon
                break
        if selected is None:
            raise RuntimeError(f"No active serial monitor broker found for target '{key}'.")
    else:
        if not monitors:
            raise RuntimeError("No active serial monitor brokers are currently running.")
        if len(monitors) > 1:
            targets = ", ".join(m.get("target_key", "?") for m in monitors)
            raise RuntimeError(f"Multiple monitor brokers running ({targets}); specify --port.")
        selected = monitors[0]

    if not allow_unresponsive and (selected.get("unresponsive") or selected.get("state") == "unresponsive"):
        tkey = selected.get("target_key") or (canonical_target_key(port_spec) if port_spec else "?")
        raise RuntimeError(
            f"Serial monitor broker for '{tkey}' is unresponsive; run `serial_monitor.py stop --port \"{tkey}\"` to terminate."
        )
    return selected


def ensure_broker(
    port_url: str,
    baud: int = DEFAULT_BAUD,
    idle_timeout: float = DEFAULT_IDLE_TIMEOUT,
    truncate: bool = False,
) -> dict:
    """
    Ensure a detached broker process is running for `port_url` (spawning one race-free if needed).
    Returns the active broker metadata dict.
    """
    key = canonical_target_key(port_url)
    with FileLock(spawn_lock_file_for_key(key), timeout=15.0):
        for mon in list_active_monitors(cleanup_stale=True):
            if mon.get("target_key") == key:
                if mon.get("unresponsive") or mon.get("state") == "unresponsive":
                    raise RuntimeError(
                        f"Serial monitor broker for '{key}' is unresponsive; run `serial_monitor.py stop --port \"{port_url}\"` to terminate."
                    )
                return mon

        host_pid, host_name = find_antigravity_host_process()
        resolved_log, log_storage, ram_plugin_root = resolve_default_log_target(key)

        cmd = [
            sys.executable,
            FACADE_SCRIPT_PATH,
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

        last_unresponsive = False
        deadline = time.monotonic() + 8.0
        while time.monotonic() < deadline:
            for mon in list_active_monitors(cleanup_stale=False):
                if mon.get("target_key") == key:
                    if mon.get("unresponsive") or mon.get("state") == "unresponsive":
                        last_unresponsive = True
                    else:
                        return mon
            time.sleep(0.05)

        if last_unresponsive:
            raise RuntimeError(
                f"Serial monitor broker for '{key}' is unresponsive; run `serial_monitor.py stop --port \"{port_url}\"` to terminate."
            )
        raise RuntimeError(f"Timed out waiting for detached serial broker to start for '{key}'.")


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
        flock = FileLock(upload_lock_file_for_key(key), timeout=self.timeout, poll_interval=0.1)
        flock.acquire()
        self._file_lock = flock

        try:
            with FileLock(spawn_lock_file_for_key(key), timeout=15.0):
                sf = state_file_for_key(key)
                info = None
                last_os_err: OSError | None = None
                for attempt in range(4):
                    try:
                        with open(sf, "r", encoding="utf-8-sig") as fh:
                            info = json.load(fh)
                        last_os_err = None
                        break
                    except FileNotFoundError:
                        return self
                    except (json.JSONDecodeError, ValueError):
                        _cleanup_stale_state_file(sf)
                        return self
                    except OSError as exc:
                        last_os_err = exc
                        if attempt < 3:
                            time.sleep(0.05)
                if last_os_err is not None:
                    raise RuntimeError(
                        f"Failed to read serial monitor state file '{sf}' for {key}: {last_os_err}"
                    ) from last_os_err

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
                    resp = read_json_line(sock, allow_eof_line=True) or {}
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
