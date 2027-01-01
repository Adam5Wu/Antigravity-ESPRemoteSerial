"""Detached per-port serial monitor broker daemon and pyserial passive transport helpers."""

from __future__ import annotations

import datetime as dt
import json
import os
import secrets
import socket
import threading
import time
import uuid
from collections import deque
from contextlib import suppress
from typing import TYPE_CHECKING

from .ipc import (
    FileLock,
    enable_tcp_keepalive,
    read_json_line,
    remove_state_file_if_owned,
)
from .paths import (
    BROKER_REPLAY_END_SENTINEL,
    BROKER_STATE_PREFIX,
    BROKER_STOP_SENTINEL,
    DEFAULT_IDLE_TIMEOUT,
    DEFAULT_PAUSE_TIMEOUT,
    MAX_LOG_BYTES,
    canonical_target_key,
    default_log_file_for_key,
    now_ts,
    state_file_for_key,
    upload_lock_file_for_key,
)
from .ramdisk import (
    notify_cached_ram_build,
    remove_ram_lock_if_owned,
    sweep_dead_ram_locks,
    verify_ramdisk_still_eligible,
)
from .win32_proc import (
    _kernel32,
    get_process_start_filetime_utc,
    open_process_synchronize_handle,
    wintypes,
)

if TYPE_CHECKING:
    import serial


def open_serial_passive(port_url: str, baud: int) -> serial.SerialBase:
    """Open serial/RFC2217 port passively without pulsing DTR/RTS, with TCP keepalive + fast close wakeup."""
    import serial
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


def pulse_rts_reset(ser) -> None:
    """Pulse RTS with DTR=False to reset ESP8266 cleanly into normal flash boot mode (3,6)."""
    ser.dtr = False
    ser.rts = True
    time.sleep(0.1)
    ser.rts = False


class Subscriber:
    def __init__(self, conn: socket.socket, client_pid: int, label: str, structured_events: bool = False):
        self.conn = conn
        self.client_pid = client_pid
        self.label = label
        self.structured_events = bool(structured_events)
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

        self._ser = None
        self._state = "starting"
        self._paused_until: float = 0.0
        self._pause_reason: str = ""
        self._pause_token: str | None = None
        self._lease_holder: dict | None = None
        self._lease_token: str | None = None

        self._reboot_lock = threading.Lock()
        self._reboot_req_evt = threading.Event()
        self._reboot_done_evt = threading.Event()
        self._reboot_err: str | None = None

        self._subscribers: list[Subscriber] = []
        self._last_activity_mono = time.monotonic()
        self._last_emitted_state: tuple | None = None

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
    def _rotate_file_to_backup(path: str) -> None:
        bak = path + ".1"
        try:
            os.replace(path, bak)
        except OSError:
            pass

    @classmethod
    def _open_log_handle(cls, path: str, truncate: bool):
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        if not truncate and os.path.isfile(path) and os.path.getsize(path) > MAX_LOG_BYTES:
            cls._rotate_file_to_backup(path)
        mode = "w" if truncate else "a"
        return open(path, mode, encoding="utf-8", buffering=1)

    def _rotate_log_if_needed_locked(self) -> None:
        """Must be called with `self._log_lock` held."""
        if self._log_fh is not None and self._log_fh.tell() > MAX_LOG_BYTES:
            self._log_fh.close()
            self._rotate_file_to_backup(self.log_file)
            self._log_fh = open(self.log_file, "w", encoding="utf-8", buffering=1)
            with self._lock:
                self._marks.clear()
                self._last_mark_offset = 0
                self._last_mark_label = ""

    def _open_initial_log_and_lock(self) -> None:
        if self.log_storage == "ramdisk":
            plugin_root = self.ram_plugin_root or os.path.dirname(os.path.dirname(self.log_file))
            self.ram_plugin_root = plugin_root
            locks_dir = os.path.join(plugin_root, ".locks")
            lock_path = None
            start_ft = self._start_ft or "0"
            try:
                os.makedirs(locks_dir, exist_ok=True)
                sweep_dead_ram_locks(locks_dir)
                # SYNC-INVARIANT [SYNC-CRB-ESPRS-LOCKS]: Mirror of Antigravity-CachedRAMBuild/sidecars/manager/locks.mjs & Antigravity-PluginCommon/ps/TestRamScratch.ps1. Keep lock filename & schema in sync.
                nonce8 = secrets.token_hex(4)
                lock_path = os.path.join(locks_dir, f"{os.getpid()}-{start_ft}-serial-broker-{nonce8}.json")
                lock_data = {
                    "pid": os.getpid(),
                    "startFileTimeUtc": start_ft,
                    "nonce": nonce8,
                    "plugin": "serial-monitor",
                    "kind": "serial-broker",
                    "reason": self.target_key,
                    "startedAt": self._started_iso,
                }
                # END SYNC-INVARIANT [SYNC-CRB-ESPRS-LOCKS]
                tmp_lock = lock_path + f".tmp.{os.getpid()}.{threading.get_ident()}"
                try:
                    with open(tmp_lock, "w", encoding="utf-8") as fh:
                        json.dump(lock_data, fh, indent=2)
                    os.replace(tmp_lock, lock_path)
                except BaseException:
                    try:
                        os.remove(tmp_lock)
                    except OSError:
                        pass
                    raise

                if not verify_ramdisk_still_eligible(plugin_root, drive_root_fn=self._drive_root_fn):
                    remove_ram_lock_if_owned(lock_path, os.getpid(), start_ft)
                    self.log_file = default_log_file_for_key(self.target_key)
                    self.log_storage = "disk"
                    self.ram_plugin_root = None
                else:
                    self._log_fh = self._open_log_handle(self.log_file, self._truncate)
                    self._ram_lock_file = lock_path
                    notify_cached_ram_build(async_fire=True)
                    return
            except OSError:
                if lock_path:
                    remove_ram_lock_if_owned(lock_path, os.getpid(), start_ft)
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
            remove_ram_lock_if_owned(self._ram_lock_file, os.getpid(), self._start_ft or "0")
            self._ram_lock_file = None
        self.ram_plugin_root = None

        disk_path = default_log_file_for_key(self.target_key)
        try:
            self._log_fh = self._open_log_handle(disk_path, False)
        except OSError:
            self._log_fh = None

        with self._lock:
            self.log_file = disk_path
            self.log_storage = "disk"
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

    def _current_state_snapshot_locked(self) -> tuple[tuple, dict]:
        """Must be called with `self._lock` held."""
        lh = dict(self._lease_holder) if isinstance(self._lease_holder, dict) else self._lease_holder
        state_tuple = (self._state, self.log_storage, self.log_file, lh)
        payload = {
            "state": self._state,
            "log_storage": self.log_storage,
            "log_file": self.log_file,
            "lease_holder": lh,
        }
        return state_tuple, payload

    def _broadcast_structured_state(self) -> None:
        """Emit `[BROKER_STATE]` only on actual transitions and strictly outside `_lock` and `_log_lock`."""
        with self._lock:
            state_tuple, payload = self._current_state_snapshot_locked()
            if state_tuple == self._last_emitted_state:
                return
            self._last_emitted_state = state_tuple
            subs = [s for s in self._subscribers if s.structured_events]
        if not subs:
            return
        line = f"{BROKER_STATE_PREFIX}{json.dumps(payload)} ===\n"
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

    def _emit_failover_notifications(self, failover_line: str | None, did_failover: bool) -> None:
        """Must be called strictly outside `self._log_lock` and `self._lock`."""
        if failover_line:
            self._broadcast(failover_line)
        if did_failover:
            self._broadcast_structured_state()
            notify_cached_ram_build(async_fire=True)

    def _write_log_and_fanout_with_file(self, formatted_line: str, is_device_line: bool = False) -> tuple[int, str]:
        failover_line: str | None = None
        did_failover = False
        offset = 0
        with self._log_lock:
            if self._log_fh is not None:
                try:
                    self._rotate_log_if_needed_locked()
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
            log_file = self.log_file
        self._emit_failover_notifications(failover_line, did_failover)
        self._broadcast(formatted_line)
        return offset, log_file

    def _write_log_and_fanout(self, formatted_line: str, is_device_line: bool = False) -> int:
        return self._write_log_and_fanout_with_file(formatted_line, is_device_line=is_device_line)[0]

    def _emit_meta(self, message: str) -> int:
        return self._write_log_and_fanout(f"[{now_ts()}] === [MONITOR] {message} ===\n", is_device_line=False)

    def _emit_device_line(self, text: str) -> None:
        self._write_log_and_fanout(f"[{now_ts()}] {text}\n", is_device_line=True)

    def _close_serial_locked(self) -> None:
        if self._ser is not None:
            with suppress(Exception):
                self._ser.close()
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
        try:
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(data, fh, indent=2)
            os.replace(tmp, self.state_file)
        except BaseException:
            try:
                os.remove(tmp)
            except OSError:
                pass
            raise

    def _remove_state_file(self) -> None:
        remove_state_file_if_owned(self.state_file, os.getpid(), self._start_ft)

    def _host_watchdog_loop(self, h_proc: int) -> None:
        k32 = _kernel32()
        try:
            while not self._stop_evt.is_set():
                rc = k32.WaitForSingleObject(wintypes.HANDLE(h_proc), 250)
                if rc == 0:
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

    def _handle_client(self, conn: socket.socket) -> None:
        conn.settimeout(5.0)
        try:
            req = read_json_line(conn)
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
            with suppress(Exception):
                conn.sendall((json.dumps({"ok": False, "error": str(exc)}) + "\n").encode("utf-8"))
        finally:
            with suppress(Exception):
                conn.close()

    def _handle_subscribe(self, conn: socket.socket, req: dict) -> None:
        """Keep `conn` open as a live streaming watcher until client disconnects or broker stops."""
        enable_tcp_keepalive(conn, idle_ms=15_000, interval_ms=5_000)
        conn.settimeout(None)
        tail_lines = int(req.get("tail_lines", 20))
        client_pid = int(req.get("client_pid", 0))
        label = str(req.get("label", f"pid-{client_pid}"))
        structured_events = bool(req.get("structured_events", False))

        sub = Subscriber(
            conn,
            client_pid=client_pid,
            label=label,
            structured_events=structured_events,
        )
        with self._lock:
            initial_tuple, initial_payload = self._current_state_snapshot_locked()
            if self._last_emitted_state is None:
                self._last_emitted_state = initial_tuple
            cur_state = self._state
            cur_log_file = self.log_file
            cur_log_storage = self.log_storage
        ack = {
            "ok": True,
            "broker_pid": os.getpid(),
            "state": cur_state,
            "log_file": cur_log_file,
            "log_storage": cur_log_storage,
            "lease_holder": initial_payload["lease_holder"],
        }
        if not sub.send_line(json.dumps(ack) + "\n"):
            return

        if tail_lines > 0 and os.path.isfile(cur_log_file):
            with suppress(Exception):
                with open(cur_log_file, encoding="utf-8", errors="replace") as fh:
                    recent = deque(fh, maxlen=tail_lines)
                for ln in recent:
                    if not sub.send_line(ln):
                        return

        if sub.structured_events:
            if not sub.send_line(f"{BROKER_REPLAY_END_SENTINEL}\n"):
                sub.close()
                return

        sent_tuple = initial_tuple
        stopped_during_attach = False
        while True:
            post_replay_state_line: str | None = None
            with self._lock:
                if self._stop_evt.is_set():
                    stopped_during_attach = True
                    break
                cur_tuple, cur_payload = self._current_state_snapshot_locked()
                if not sub.structured_events or cur_tuple == sent_tuple:
                    self._subscribers.append(sub)
                    self._last_activity_mono = time.monotonic()
                    break
                sent_tuple = cur_tuple
                post_replay_state_line = f"{BROKER_STATE_PREFIX}{json.dumps(cur_payload)} ===\n"
            if not sub.send_line(post_replay_state_line):
                sub.close()
                return

        if stopped_during_attach:
            sub.send_line(f"{BROKER_STOP_SENTINEL}\n")
            sub.close()
            return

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

        lease_token = uuid.uuid4().hex
        with self._lock:
            is_synthetic_probe = (
                self._lease_token is None
                and isinstance(self._lease_holder, dict)
                and self._lease_holder.get("pid") == 0
            )
            if self._lease_token is not None or (self._lease_holder is not None and not is_synthetic_probe):
                holder = dict(self._lease_holder) if isinstance(self._lease_holder, dict) else self._lease_holder
                conn.sendall(
                    (json.dumps({"ok": False, "error": "Port already leased", "holder": holder}) + "\n").encode("utf-8")
                )
                return
            prev_lease_holder = self._lease_holder
            prev_lease_token = self._lease_token
            prev_paused_until = self._paused_until
            prev_pause_reason = self._pause_reason
            prev_pause_token = self._pause_token
            prev_state = self._state
            self._lease_holder = {"pid": holder_pid, "reason": reason, "since": now_ts()}
            self._lease_token = lease_token
            self._paused_until = time.monotonic() + timeout
            self._pause_reason = f"{reason} (pid={holder_pid})"
            self._pause_token = None
            self._close_serial_locked()
            self._state = "leased"
        self._wake_evt.set()
        self._broadcast_structured_state()
        if not self._not_connecting_evt.wait(timeout=4.0):
            with self._lock:
                if self._lease_token == lease_token:
                    self._lease_holder = prev_lease_holder
                    self._lease_token = prev_lease_token
                    self._paused_until = prev_paused_until
                    self._pause_reason = prev_pause_reason
                    self._pause_token = prev_pause_token
                    self._state = prev_state
            self._wake_evt.set()
            self._broadcast_structured_state()
            conn.sendall(
                (json.dumps({"ok": False, "error": "Broker busy establishing serial connection"}) + "\n").encode("utf-8")
            )
            return

        do_reset = False
        released_cleanly = False
        try:
            time.sleep(0.08)
            self._emit_meta(f"Paused for {reason} (pid={holder_pid})")
            conn.sendall((json.dumps({"ok": True, "state": "leased"}) + "\n").encode("utf-8"))
            conn.settimeout(timeout)
            with suppress(Exception):
                rel = read_json_line(conn)
                if rel and rel.get("cmd") == "release_port":
                    released_cleanly = True
                    do_reset = bool(rel.get("reset", False))
                    conn.sendall((json.dumps({"ok": True}) + "\n").encode("utf-8"))
        finally:
            cleared = False
            with self._reboot_lock:
                with self._lock:
                    if self._lease_token == lease_token:
                        cleared = True
                        self._lease_holder = None
                        self._lease_token = None
                        self._paused_until = 0.0
                        self._pause_reason = ""
                        if self._state == "leased":
                            self._state = "resuming"
                        if do_reset:
                            self._reboot_err = None
                            self._reboot_done_evt.clear()
                            self._reboot_req_evt.set()
                        self._last_activity_mono = time.monotonic()
            if cleared:
                self._broadcast_structured_state()
                if released_cleanly:
                    suffix = ", reset queued" if do_reset else ""
                    self._emit_meta(f"Resuming after {reason} (pid={holder_pid}{suffix})")
                else:
                    self._emit_meta(
                        f"Upload lease holder (pid={holder_pid}) disconnected unexpectedly; resuming immediately"
                    )
                self._wake_evt.set()

    def _cmd_ping(self, _req: dict) -> dict:
        with self._log_lock:
            log_file = self.log_file
            log_storage = self.log_storage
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
                "log_file": log_file,
                "log_storage": log_storage,
            }

    def _cmd_pause(self, req: dict) -> dict:
        timeout = float(req.get("timeout", DEFAULT_PAUSE_TIMEOUT))
        reason = str(req.get("reason", "cli"))
        pause_token = uuid.uuid4().hex
        with self._lock:
            if self._lease_holder is not None:
                holder = dict(self._lease_holder) if isinstance(self._lease_holder, dict) else self._lease_holder
                return {"ok": False, "error": f"Port is currently leased ({self._state})", "holder": holder}
            prev_paused_until = self._paused_until
            prev_pause_reason = self._pause_reason
            prev_pause_token = self._pause_token
            prev_state = self._state
            self._paused_until = time.monotonic() + timeout
            self._pause_reason = reason
            self._pause_token = pause_token
            self._close_serial_locked()
            self._state = "paused"
        self._wake_evt.set()
        self._broadcast_structured_state()
        if not self._not_connecting_evt.wait(timeout=4.0):
            with self._lock:
                if self._lease_holder is None and self._pause_token == pause_token:
                    self._paused_until = prev_paused_until
                    self._pause_reason = prev_pause_reason
                    self._pause_token = prev_pause_token
                    self._state = prev_state
            self._wake_evt.set()
            self._broadcast_structured_state()
            return {"ok": False, "error": "Broker busy establishing serial connection"}
        self._emit_meta(f"Paused ({reason}; auto-resume in {int(timeout)}s)")
        return {"ok": True, "state": "paused"}

    def _cmd_resume(self, req: dict) -> dict:
        reason = str(req.get("reason", "cli"))
        do_reset = bool(req.get("reset", False))
        with self._reboot_lock:
            with self._lock:
                if self._lease_holder is not None:
                    holder = dict(self._lease_holder) if isinstance(self._lease_holder, dict) else self._lease_holder
                    return {"ok": False, "error": f"Port is currently leased ({self._state})", "holder": holder}
                was_paused = self._paused_until > 0
                self._paused_until = 0.0
                self._pause_reason = ""
                self._pause_token = None
                if self._state in ("paused", "leased"):
                    self._state = "resuming"
                if do_reset:
                    self._reboot_err = None
                    self._reboot_done_evt.clear()
                    self._reboot_req_evt.set()
                cur_state = self._state
        self._broadcast_structured_state()
        if was_paused:
            suffix = ", reset queued" if do_reset else ""
            self._emit_meta(f"Resuming ({reason}{suffix})")
        self._wake_evt.set()
        return {"ok": True, "state": cur_state}

    def _cmd_mark(self, req: dict) -> dict:
        label = str(req.get("label", "checkpoint")).strip() or "checkpoint"
        offset, log_file = self._write_log_and_fanout_with_file(
            f"[{now_ts()}] === [MARK] {label} ===\n",
            is_device_line=False,
        )
        with self._lock:
            self._marks[label] = offset
            self._last_mark_label = label
            self._last_mark_offset = offset
        return {"ok": True, "label": label, "offset": offset, "log_file": log_file}

    def _cmd_reboot(self, req: dict) -> dict:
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
        self._emit_failover_notifications(failover_line, did_failover)

        with self._reboot_lock:
            with self._lock:
                if self._paused_until > 0 or self._lease_holder is not None:
                    return {"ok": False, "error": f"Monitor is currently busy ({self._state})"}
                self._reboot_err = None
                self._reboot_done_evt.clear()
                self._reboot_req_evt.set()
            self._wake_evt.set()
            if not self._reboot_done_evt.wait(timeout=5.0):
                self._reboot_req_evt.clear()
                return {"ok": False, "error": "Timed out waiting for broker to pulse RTS"}
            with self._lock:
                reboot_err = self._reboot_err
        if reboot_err:
            return {"ok": False, "error": reboot_err}
        captured = ""
        if capture_sec > 0:
            time.sleep(capture_sec)
            with self._log_lock:
                cur_log = self.log_file
            if cur_log != pre_log_file:
                start_offset = 0
            try:
                if os.path.isfile(cur_log):
                    if os.path.getsize(cur_log) < start_offset:
                        start_offset = 0
                    with open(cur_log, encoding="utf-8", errors="replace") as fh:
                        fh.seek(start_offset)
                        captured = fh.read()
            except OSError:
                captured = ""
        return {"ok": True, "offset": start_offset, "captured": captured}

    def _cmd_stop(self, _req: dict) -> dict:
        self._emit_meta("Stopping serial broker daemon")
        with self._lock:
            subs = list(self._subscribers)
            self._subscribers.clear()
        for sub in subs:
            sub.send_line(f"{BROKER_STOP_SENTINEL}\n")
            sub.close()
        self._stop_evt.set()
        self._wake_evt.set()
        if self._ctrl_sock is not None:
            with suppress(Exception):
                self._ctrl_sock.close()
        return {"ok": True, "state": "stopping"}

    def _dispatch_short_cmd(self, req: dict) -> dict:
        cmd = req.get("cmd", "")
        if cmd == "ping":
            return self._cmd_ping(req)

        self._touch_activity()
        handlers = {
            "pause": self._cmd_pause,
            "resume": self._cmd_resume,
            "mark": self._cmd_mark,
            "reboot": self._cmd_reboot,
            "stop": self._cmd_stop,
        }
        handler = handlers.get(cmd)
        if handler is not None:
            return handler(req)
        return {"ok": False, "error": f"Unknown command '{cmd}'"}

    def _handle_ramdisk_idle_probe(self, now_m: float, last_ram_probe: float) -> float:
        if self.log_storage == "ramdisk" and (now_m - last_ram_probe) >= 2.0:
            last_ram_probe = now_m
            if not os.path.isfile(self.log_file):
                failover_line = None
                did_failover = False
                with self._log_lock:
                    if self.log_storage == "ramdisk" and not os.path.isfile(self.log_file):
                        failover_line, did_failover = self._failover_to_disk_locked()
                self._emit_failover_notifications(failover_line, did_failover)
        return last_ram_probe

    def _handle_paused_state(self, now_m: float, paused_until: float) -> bool:
        if paused_until <= 0:
            return False
        if now_m >= paused_until:
            expired = False
            newer_pause = False
            with self._lock:
                cur_now = time.monotonic()
                if self._paused_until > 0 and cur_now >= self._paused_until:
                    expired = True
                    self._paused_until = 0.0
                    self._pause_reason = ""
                    self._pause_token = None
                    self._lease_holder = None
                    self._lease_token = None
                    if self._state in ("paused", "leased"):
                        self._state = "resuming"
                elif self._paused_until > cur_now:
                    newer_pause = True
            if expired:
                self._broadcast_structured_state()
                self._emit_meta("Pause/lease safety timeout elapsed; auto-resuming")
            return newer_pause
        self._wake_evt.wait(timeout=min(0.5, paused_until - now_m))
        self._wake_evt.clear()
        return True

    def _connect_serial_if_needed(
        self,
        ever_connected: bool,
        backoff: float,
        waited_for_upload_notice: bool,
    ):
        with self._lock:
            ser = self._ser
        if ser is not None:
            return ser, ever_connected, backoff, waited_for_upload_notice

        upload_probe = FileLock(upload_lock_file_for_key(self.target_key), timeout=0.0, poll_interval=0.0)
        upload_busy = False
        try:
            upload_probe.acquire()
            upload_probe.release()
        except (TimeoutError, OSError):
            upload_busy = True

        if upload_busy:
            with self._lock:
                if self._paused_until > 0 or self._stop_evt.is_set():
                    return None, ever_connected, backoff, waited_for_upload_notice
                self._state = "leased"
                if self._lease_holder is None:
                    self._lease_holder = {"pid": 0, "reason": "esptool", "since": now_ts()}
            self._broadcast_structured_state()
            if not waited_for_upload_notice:
                waited_for_upload_notice = True
                self._emit_meta(f"Waiting for active upload to finish before opening {self.port_url}")
            self._wake_evt.wait(timeout=0.15)
            self._wake_evt.clear()
            return None, ever_connected, backoff, waited_for_upload_notice

        if waited_for_upload_notice:
            waited_for_upload_notice = False
            with self._lock:
                is_synthetic_probe = (
                    self._lease_token is None
                    and isinstance(self._lease_holder, dict)
                    and self._lease_holder.get("pid") == 0
                )
                if is_synthetic_probe:
                    self._lease_holder = None
                if self._state == "leased" and self._paused_until == 0 and self._lease_holder is None:
                    self._state = "resuming"
            self._broadcast_structured_state()

        self._not_connecting_evt.clear()
        try:
            new_ser = open_serial_passive(self.port_url, self.baud)
            with self._lock:
                if self._paused_until > 0 or self._stop_evt.is_set():
                    new_ser.close()
                    return None, ever_connected, backoff, waited_for_upload_notice
                prev_state = self._state
                self._ser = new_ser
                self._state = "streaming"
                ser = new_ser
            self._broadcast_structured_state()
            if not ever_connected:
                ever_connected = True
                self._emit_meta(f"Connected to {self.port_url} @ {self.baud} baud")
            elif prev_state == "reconnecting":
                self._emit_meta(f"Reconnected to {self.port_url} @ {self.baud} baud")
            backoff = 0.15
            return ser, ever_connected, backoff, waited_for_upload_notice
        except Exception as exc:
            with self._lock:
                should_reconnect = self._paused_until == 0 and self._lease_holder is None and not self._stop_evt.is_set()
                if should_reconnect:
                    self._state = "reconnecting"
            self._broadcast_structured_state()
            if should_reconnect:
                if backoff >= 1.5:
                    self._emit_meta(f"Reconnect pending ({exc})")
                self._wake_evt.wait(timeout=backoff)
                self._wake_evt.clear()
                backoff = min(backoff * 1.7, 3.0)
            return None, ever_connected, backoff, waited_for_upload_notice
        finally:
            self._not_connecting_evt.set()

    def _shutdown_cleanup(self, partial: bytearray) -> None:
        if partial:
            text = bytes(partial).rstrip(b"\r").decode("utf-8", errors="replace")
            self._emit_device_line(text)
        with self._lock:
            subs = list(self._subscribers)
            self._subscribers.clear()
            self._close_serial_locked()
        for sub in subs:
            sub.send_line(f"{BROKER_STOP_SENTINEL}\n")
            sub.close()
        if self._ctrl_sock is not None:
            with suppress(Exception):
                self._ctrl_sock.close()
        self._remove_state_file()
        with self._log_lock:
            if self._log_fh is not None:
                with suppress(Exception):
                    self._log_fh.close()
                self._log_fh = None
        if self._ram_lock_file:
            remove_ram_lock_if_owned(self._ram_lock_file, os.getpid(), self._start_ft or "0")
            self._ram_lock_file = None
            notify_cached_ram_build(async_fire=False)

    def run(self) -> int:
        if self.host_pid:
            h_proc = open_process_synchronize_handle(self.host_pid)
            if h_proc is None:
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
                last_ram_probe = self._handle_ramdisk_idle_probe(now_m, last_ram_probe)

                with self._lock:
                    has_watchers = len(self._subscribers) > 0
                    has_lease = self._lease_holder is not None
                    paused_until = self._paused_until
                    idle_elapsed = now_m - self._last_activity_mono

                if not has_watchers and not has_lease and paused_until == 0 and self.idle_timeout > 0:
                    if idle_elapsed >= self.idle_timeout:
                        self._emit_meta(f"Idle for {int(self.idle_timeout)}s with 0 watchers; shutting down broker")
                        break

                if self._handle_paused_state(now_m, paused_until):
                    continue

                ser, ever_connected, backoff, waited_for_upload_notice = self._connect_serial_if_needed(
                    ever_connected, backoff, waited_for_upload_notice
                )
                if ser is None:
                    continue

                if self._reboot_req_evt.is_set():
                    self._reboot_req_evt.clear()
                    try:
                        self._emit_meta("Triggering hardware reset via RTS pulse")
                        pulse_rts_reset(ser)
                        with self._lock:
                            self._reboot_err = None
                    except Exception as exc:
                        with self._lock:
                            self._reboot_err = str(exc)
                    finally:
                        self._reboot_done_evt.set()

                try:
                    chunk = ser.read(1024)
                except Exception as exc:
                    with self._lock:
                        was_current_ser = self._ser is ser
                        if was_current_ser:
                            self._close_serial_locked()
                            if self._paused_until == 0:
                                self._state = "reconnecting"
                        should_emit_drop = was_current_ser and self._paused_until == 0 and not self._stop_evt.is_set()
                    self._broadcast_structured_state()
                    if should_emit_drop:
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
            self._shutdown_cleanup(partial)
        return 0
