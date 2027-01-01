import argparse
import http.server
import io
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import uuid
from contextlib import redirect_stderr, redirect_stdout, suppress
from unittest import mock

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TOOLS_DIR = os.path.join(REPO_ROOT, "tools")
SERIAL_MONITOR_PATH = os.path.join(TOOLS_DIR, "serial_monitor.py")
PIO_HELPER_PATH = os.path.join(TOOLS_DIR, "pio_hub4com_rfc2217.py")

if TOOLS_DIR not in sys.path:
    sys.path.insert(0, TOOLS_DIR)

import serial_monitor as sm  # noqa: E402
from _serial_monitor import cli, ipc, paths, ramdisk, win32_proc  # noqa: E402
from _serial_monitor import daemon as daemon_mod  # noqa: E402


class MockTcpSerialServer:
    """Loopback TCP server responding to RFC2217 Telnet/COM_PORT_OPTION negotiation."""

    def __init__(self, reply_text: bytes = b""):
        self.reply_text = reply_text
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(8)
        self.host, self.port = self.sock.getsockname()
        self.connect_count = 0
        self._stop = threading.Event()
        self._conns: list[socket.socket] = []
        self._lock = threading.Lock()
        self._thread = threading.Thread(target=self._accept_loop, daemon=True)
        self._thread.start()

    @property
    def port_url(self) -> str:
        return f"rfc2217://{self.host}:{self.port}?ign_set_control"

    def _serve_conn(self, conn: socket.socket) -> None:
        IAC, DONT, DO, WONT, WILL, SB, SE = 255, 254, 253, 252, 251, 250, 240
        buf = bytearray()
        conn.settimeout(0.1)
        while not self._stop.is_set():
            try:
                data = conn.recv(4096)
                if not data:
                    break
                buf.extend(data)
                while buf:
                    if buf[0] != IAC:
                        idx = buf.find(bytes([IAC]))
                        if idx == -1:
                            buf.clear()
                            break
                        del buf[:idx]
                    if len(buf) < 2:
                        break
                    cmd = buf[1]
                    if cmd in (WILL, WONT, DO, DONT):
                        if len(buf) < 3:
                            break
                        opt = buf[2]
                        del buf[:3]
                        if cmd == WILL:
                            conn.sendall(bytes([IAC, DO, opt]))
                        elif cmd == DO:
                            conn.sendall(bytes([IAC, WILL, opt]))
                    elif cmd == SB:
                        se_pos = buf.find(bytes([IAC, SE]), 2)
                        if se_pos == -1:
                            break
                        payload = bytes(buf[2:se_pos])
                        del buf[: se_pos + 2]
                        if len(payload) >= 2 and payload[0] == 44 and 1 <= payload[1] <= 20:
                            ack = bytes([IAC, SB, 44, payload[1] + 100]) + payload[2:] + bytes([IAC, SE])
                            conn.sendall(ack)
                    else:
                        del buf[:2]
            except TimeoutError:
                continue
            except OSError:
                break

    def _accept_loop(self) -> None:
        self.sock.settimeout(0.1)
        while not self._stop.is_set():
            try:
                conn, _ = self.sock.accept()
            except TimeoutError:
                continue
            except OSError:
                break
            with self._lock:
                self.connect_count += 1
                self._conns.append(conn)
            if self.reply_text:
                try:
                    conn.sendall(self.reply_text)
                except OSError:
                    pass
            threading.Thread(target=self._serve_conn, args=(conn,), daemon=True).start()

    def close(self) -> None:
        self._stop.set()
        try:
            self.sock.close()
        except OSError:
            pass
        with self._lock:
            for c in self._conns:
                try:
                    c.close()
                except OSError:
                    pass
            self._conns.clear()


class MockNotifyHandler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length) if length > 0 else b""
        self.server.recorded.append(
            {
                "path": self.path,
                "auth": self.headers.get("Authorization"),
                "body": json.loads(raw.decode("utf-8")) if raw else None,
            }
        )
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"ok":true}')

    def log_message(self, format, *args):
        pass


class _SerialMonitorTestBase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_root = tempfile.mkdtemp(prefix="smon_test_")
        self.app_data = os.path.join(self.tmp_root, "app_data")
        os.makedirs(self.app_data, exist_ok=True)
        self.orig_env = os.environ.copy()
        os.environ["ANTIGRAVITY_APP_DATA_DIR"] = self.app_data
        os.environ.pop("ANTIGRAVITY_EXECUTABLE_DATA_DIR", None)
        self._procs: list[subprocess.Popen] = []

    def tearDown(self) -> None:
        for p in self._procs:
            if p.poll() is None:
                with suppress(Exception):
                    p.terminate()
                    p.wait(timeout=3)
        os.environ.clear()
        os.environ.update(self.orig_env)
        shutil.rmtree(self.tmp_root, ignore_errors=True)

    # ------------------------------------------------------------------
    # Shared Fixture Helpers
    # ------------------------------------------------------------------

    def _sub_env(self, **overrides: str) -> dict[str, str]:
        env = os.environ.copy()
        env["ANTIGRAVITY_APP_DATA_DIR"] = self.app_data
        env.pop("ANTIGRAVITY_EXECUTABLE_DATA_DIR", None)
        env.update(overrides)
        return env

    def _crb_data_dir(self) -> str:
        crb_dir = os.path.join(self.app_data, "sidecar_data", "cached-ram-build", "manager", "data")
        os.makedirs(crb_dir, exist_ok=True)
        return crb_dir

    def _write_crb_config(self, cfg: dict, encoding: str = "utf-8") -> str:
        cfg_path = os.path.join(self._crb_data_dir(), "config.json")
        with open(cfg_path, "w", encoding=encoding) as fh:
            json.dump(cfg, fh)
        return cfg_path

    def _write_crb_runtime(self, port: int, auth_val: str = "") -> str:
        rt_path = os.path.join(self._crb_data_dir(), "runtime.json")
        with open(rt_path, "w", encoding="utf-8") as fh:
            json.dump({"port": port, "token": auth_val or "secret-tok-123"}, fh)
        return rt_path

    @staticmethod
    def _make_failing_log_fh(msg: str = "RAMDisk dismounted") -> mock.Mock:
        broken_fh = mock.Mock()
        broken_fh.tell.side_effect = OSError(msg)
        broken_fh.write.side_effect = OSError(msg)
        broken_fh.flush.side_effect = OSError(msg)
        return broken_fh

    @staticmethod
    def _read_socket_until(sock: socket.socket, marker: str, existing: str = "", timeout: float = 3.0) -> str:
        buf = existing
        end_t = time.monotonic() + timeout
        prev_timeout = sock.gettimeout()
        try:
            while marker not in buf:
                remaining = end_t - time.monotonic()
                if remaining <= 0:
                    break
                sock.settimeout(max(0.05, remaining))
                try:
                    chunk = sock.recv(4096).decode("utf-8", errors="replace")
                except TimeoutError:
                    break
                if not chunk:
                    break
                buf += chunk
        finally:
            with suppress(OSError):
                sock.settimeout(prev_timeout)
        return buf

    @classmethod
    def _recv_json_line(cls, sock: socket.socket, existing: str = "", timeout: float = 3.0) -> tuple[dict, str]:
        buf = cls._read_socket_until(sock, "\n", existing=existing, timeout=timeout)
        if "\n" not in buf:
            raise AssertionError(f"Expected newline-delimited JSON line, got {buf!r}")
        line, remainder = buf.split("\n", 1)
        return json.loads(line.strip()), remainder

    def _wait_for_monitor(self, key: str, timeout: float = 5.0, predicate=None) -> dict | None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            found = [m for m in ipc.list_active_monitors(cleanup_stale=False) if m.get("target_key") == key]
            if found and (predicate is None or predicate(found[0])):
                return found[0]
            time.sleep(0.05)
        return None

    def _spawn_helper_with_socket(self, mode: str, state_path: str, target_key: str, ram_lock: str | None = None):
        nonce = f"{time.time_ns()}_{uuid.uuid4().hex[:8]}"
        helper_path = os.path.join(self.tmp_root, f"helper_{mode}_{nonce}.py")
        helper_code = r"""
import json, os, socket, sys, threading, time
sys.path.insert(0, sys.argv[1])
from _serial_monitor import win32_proc

mode, state_path, target_key = sys.argv[2], sys.argv[3], sys.argv[4]
ram_lock = sys.argv[5] if len(sys.argv) > 5 else ""
sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
sock.bind(("127.0.0.1", 0))
sock.listen(8)
host, port = sock.getsockname()
ft = win32_proc.get_process_start_filetime_utc(None)
data = {
    "pid": os.getpid(),
    "startFileTimeUtc": ft,
    "target_key": target_key,
    "port_url": target_key,
    "baud": 74880,
    "ctrl_host": host,
    "ctrl_port": port,
    "log_file": os.path.join(os.path.dirname(state_path), "fake.log"),
    "log_storage": "disk",
    "ram_lock_file": ram_lock or None,
}
os.makedirs(os.path.dirname(state_path), exist_ok=True)
with open(state_path, "w", encoding="utf-8") as fh:
    json.dump(data, fh)
if ram_lock:
    os.makedirs(os.path.dirname(ram_lock), exist_ok=True)
    with open(ram_lock, "w", encoding="utf-8") as fh:
        json.dump({"pid": os.getpid(), "startFileTimeUtc": ft}, fh)
print(json.dumps({"pid": os.getpid(), "ft": ft, "port": port}), flush=True)

def _stall_conn(c):
    try:
        time.sleep(20)
    finally:
        try:
            c.close()
        except OSError:
            pass

while True:
    conn, _ = sock.accept()
    if mode == "stall":
        threading.Thread(target=_stall_conn, args=(conn,), daemon=True).start()
    elif mode == "reject_lease":
        try:
            buf = bytearray()
            while b"\n" not in buf:
                chunk = conn.recv(4096)
                if not chunk:
                    break
                buf.extend(chunk)
            raw = bytes(buf).split(b"\n", 1)[0].decode("utf-8", errors="replace").strip()
            req = json.loads(raw) if raw else {}
            if req.get("cmd") == "ping":
                conn.sendall(b'{"ok":true,"state":"streaming"}\n')
            elif req.get("cmd") == "lease_port":
                conn.sendall(b'{"ok":false,"error":"busy connecting"}\n')
            elif req.get("cmd") == "stop":
                conn.sendall(b'{"ok":true}\n')
                break
        finally:
            try:
                conn.close()
            except OSError:
                pass
"""
        with open(helper_path, "w", encoding="utf-8") as fh:
            fh.write(helper_code)
        err_path = os.path.join(self.tmp_root, f"helper_{mode}_{nonce}.err")
        args = [sys.executable, "-B", "-u", helper_path, TOOLS_DIR, mode, state_path, target_key]
        if ram_lock:
            args.append(ram_lock)
        with open(err_path, "w", encoding="utf-8") as err_fh:
            proc = subprocess.Popen(  # noqa: S603
                args,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=err_fh,
                env=self._sub_env(),
            )
        self._procs.append(proc)
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            if os.path.isfile(state_path):
                with suppress(Exception):
                    with open(state_path, encoding="utf-8") as fh:
                        data = json.load(fh)
                    if data.get("ctrl_port"):
                        return proc, data
            if proc.poll() is not None:
                break
            time.sleep(0.05)
        err_txt = ""
        try:
            with open(err_path, encoding="utf-8") as fh:
                err_txt = fh.read()
        except OSError:
            pass
        self.fail(f"Helper failed to publish {state_path} (rc={proc.poll()}): {err_txt}")

    def _make_fake_esptool(self, name: str, sentinel: str) -> str:
        fake_dir = os.path.join(self.tmp_root, name)
        pkg_dir = os.path.join(fake_dir, "esptool")
        os.makedirs(pkg_dir, exist_ok=True)
        entry_py = os.path.join(fake_dir, "esptool.py")
        with open(entry_py, "w", encoding="utf-8") as fh:
            fh.write("# marker file for ORIG_ESPTOOL_PATH\n")
        with open(os.path.join(pkg_dir, "__init__.py"), "w", encoding="utf-8") as fh:
            fh.write(
                f"import pathlib\n"
                f"from . import reset\n"
                f"def _main():\n"
                f"    pathlib.Path({sentinel!r}).write_text('called')\n"
            )
        with open(os.path.join(pkg_dir, "reset.py"), "w", encoding="utf-8") as fh:
            fh.write("class ClassicReset:\n    def __call__(self): pass\n")
        return entry_py

    # ------------------------------------------------------------------
    # 0. Phase 2 Architecture & Facade Contracts
    # ------------------------------------------------------------------


class SerialMonitorCoreTests(_SerialMonitorTestBase):

    def test_facade_exports_sys_path_and_pio_scons_hook(self) -> None:
        self.assertTrue(hasattr(sm, "UploadPortLease"))
        self.assertTrue(hasattr(sm, "main"))
        self.assertIs(sm.UploadPortLease, ipc.UploadPortLease)
        self.assertIs(sm.main, cli.main)
        self.assertFalse(hasattr(sm, "notify_pause_if_running"))
        self.assertFalse(hasattr(sm, "notify_resume"))
        self.assertEqual(os.path.normcase(paths.FACADE_SCRIPT_PATH), os.path.normcase(os.path.abspath(SERIAL_MONITOR_PATH)))
        self.assertTrue(os.path.isfile(paths.FACADE_SCRIPT_PATH))

        # Check runtime_file_for_key helper
        rf = paths.runtime_file_for_key("custom", "rfc2217://127.0.0.1:3030", ".txt")
        self.assertTrue(os.path.basename(rf).startswith("custom_"))
        self.assertTrue(rf.endswith(".txt"))

        # Check pio_hub4com_rfc2217.py replaced eval("env") with globals()["env"]
        with open(PIO_HELPER_PATH, encoding="utf-8") as fh:
            pio_src = fh.read()
        self.assertNotIn('eval("env")', pio_src)
        self.assertIn('Import("env")', pio_src)
        self.assertIn('globals()["env"]', pio_src)

    def test_probe_pid_json_and_zero_pyserial_import(self) -> None:
        # Fresh interpreter running `_probe-pid` must NEVER import `pyserial` or `_serial_monitor.daemon`
        probe_code = (
            "import io, json, os, sys; "
            "from contextlib import redirect_stdout; "
            "sys.path.insert(0, sys.argv[1]); "
            "from _serial_monitor import cli; "
            "buf = io.StringIO(); "
            "rc = None; "
            "\nwith redirect_stdout(buf):\n"
            "    rc = cli.main(['_probe-pid', str(os.getpid())])\n"
            "print(json.dumps({"
            "'rc': rc, "
            "'out': json.loads(buf.getvalue()), "
            "'has_serial': 'serial' in sys.modules, "
            "'has_daemon': '_serial_monitor.daemon' in sys.modules"
            "}))"
        )
        res = subprocess.run(  # noqa: S603
            [sys.executable, "-B", "-c", probe_code, TOOLS_DIR],
            env=self._sub_env(),
            capture_output=True,
            text=True,
            check=True,
        )
        payload = json.loads(res.stdout.strip())
        self.assertEqual(payload["rc"], 0)
        self.assertFalse(payload["has_serial"], "_probe-pid must never import pyserial")
        self.assertFalse(payload["has_daemon"], "_probe-pid must never import daemon.py")
        self.assertTrue(payload["out"]["ok"])
        self.assertTrue(payload["out"]["startFileTimeUtc"].isdigit())

        # Subprocess CLI invocation via facade script for valid and invalid PIDs
        cli_ok = subprocess.run(  # noqa: S603
            [sys.executable, "-B", SERIAL_MONITOR_PATH, "_probe-pid", str(os.getpid())],
            env=self._sub_env(),
            capture_output=True,
            text=True,
            check=True,
        )
        parsed_ok = json.loads(cli_ok.stdout.strip())
        self.assertEqual(parsed_ok, {"ok": True, "startFileTimeUtc": win32_proc.get_process_start_filetime_utc(os.getpid())})

        for bad_pid in ("0", "-10", "notanint", "true", "1.5"):
            cli_bad = subprocess.run(  # noqa: S603
                [sys.executable, "-B", SERIAL_MONITOR_PATH, "_probe-pid", bad_pid],
                env=self._sub_env(),
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(json.loads(cli_bad.stdout.strip()), {"ok": False, "startFileTimeUtc": None})

    def test_ensure_broker_spawns_facade_script_path(self) -> None:
        port_url = "rfc2217://127.0.0.1:44120?ign_set_control"
        key = paths.canonical_target_key(port_url)
        fake_mon = {"target_key": key, "ctrl_host": "127.0.0.1", "ctrl_port": 55555, "unresponsive": False}
        spawned_cmds: list[list[str]] = []

        def _fake_popen(cmd, **_kwargs):
            spawned_cmds.append(list(cmd))
            return mock.MagicMock()

        with (
            mock.patch.object(ipc, "list_active_monitors", side_effect=[[], [fake_mon]]),
            mock.patch.object(ipc, "find_antigravity_host_process", return_value=(None, None)),
            mock.patch.object(ipc, "resolve_default_log_target", return_value=(os.path.join(self.tmp_root, "x.log"), "disk", None)),
            mock.patch.object(ipc.subprocess, "Popen", side_effect=_fake_popen),
        ):
            mon = ipc.ensure_broker(port_url, baud=74880, idle_timeout=30.0)

        self.assertEqual(mon, fake_mon)
        self.assertEqual(len(spawned_cmds), 1)
        self.assertEqual(os.path.normcase(spawned_cmds[0][1]), os.path.normcase(paths.FACADE_SCRIPT_PATH))
        self.assertNotEqual(os.path.normcase(spawned_cmds[0][1]), os.path.normcase(os.path.abspath(ipc.__file__)))
        self.assertEqual(spawned_cmds[0][2], "_broker")

    def test_deque_tailing_in_cmd_tail_and_subscribe(self) -> None:
        log_path = os.path.join(self.tmp_root, "deque_tail.log")
        with open(log_path, "w", encoding="utf-8") as fh:
            for idx in range(100):
                fh.write(f"line-{idx:03d}\n")

        # 1. `cmd_tail` returns exact trailing N lines via collections.deque
        fake_mon = {"log_file": log_path, "marks": {}, "last_mark_offset": 0}
        buf = io.StringIO()
        with (
            mock.patch.object(cli, "resolve_running_monitor", return_value=fake_mon),
            redirect_stdout(buf),
        ):
            rc = cli.cmd_tail(argparse.Namespace(port="rfc2217://127.0.0.1:44121?ign_set_control", lines=5, since_mark=None))
        self.assertEqual(rc, 0)
        self.assertEqual(buf.getvalue().splitlines(), [f"line-{i:03d}" for i in range(95, 100)])

        # 2. `SerialBrokerDaemon._handle_subscribe` replays exact trailing N lines via collections.deque
        daemon = daemon_mod.SerialBrokerDaemon("rfc2217://127.0.0.1:44121?ign_set_control", 74880, log_path)
        daemon._state = "streaming"
        s_client, s_server = socket.socketpair()
        s_client.settimeout(2.0)
        t = threading.Thread(
            target=daemon._handle_subscribe,
            args=(s_server, {"cmd": "subscribe", "tail_lines": 3, "client_pid": 1, "label": "dq", "structured_events": True}),
            daemon=True,
        )
        t.start()
        try:
            raw = self._read_socket_until(s_client, paths.BROKER_REPLAY_END_SENTINEL)
            lines = raw.splitlines()
            replay_lines = lines[1 : lines.index(paths.BROKER_REPLAY_END_SENTINEL)]
            self.assertEqual(replay_lines, ["line-097", "line-098", "line-099"])
        finally:
            daemon._stop_evt.set()
            s_client.close()
            s_server.close()
            t.join(timeout=2.0)

    # ------------------------------------------------------------------
    # 1 & 2. Redirected-TEMP Split-Brain + Cross-Plugin Isolation
    # ------------------------------------------------------------------

    def test_cross_plugin_executable_data_dir_ignored_by_cli(self) -> None:
        code = (
            "import sys; sys.path.insert(0, sys.argv[1]); from _serial_monitor import paths; "
            "print(paths.resolve_data_dir()); print(paths.resolve_runtime_dir())"
        )
        expected_data = os.path.join(self.app_data, "sidecar_data", "serial-monitor", "monitor", "data")
        for foreign_dir in (
            os.path.join(self.tmp_root, "sidecar_data", "cached-ram-build", "manager", "data"),
            os.path.join(self.tmp_root, "sidecar_data", "zw-apps-scanner", "scanner", "data"),
        ):
            env = self._sub_env(ANTIGRAVITY_EXECUTABLE_DATA_DIR=foreign_dir)
            res = subprocess.run(  # noqa: S603
                [sys.executable, "-B", "-c", code, TOOLS_DIR],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            lines = [ln.strip() for ln in res.stdout.strip().splitlines()]
            self.assertEqual(os.path.normcase(lines[0]), os.path.normcase(expected_data))
            self.assertEqual(os.path.normcase(lines[1]), os.path.normcase(os.path.join(expected_data, "runtime")))
            self.assertFalse(os.path.exists(foreign_dir))

        # Own sidecar ANTIGRAVITY_EXECUTABLE_DATA_DIR (when ANTIGRAVITY_APP_DATA_DIR is unset)
        # must resolve identically to paths.mjs while still ignoring foreign dirs above.
        own_app_root = os.path.join(self.tmp_root, "own_app_data")
        own_exec_data = os.path.join(own_app_root, "sidecar_data", "serial-monitor", "monitor", "data")
        own_env = self._sub_env(ANTIGRAVITY_EXECUTABLE_DATA_DIR=own_exec_data)
        own_env.pop("ANTIGRAVITY_APP_DATA_DIR", None)
        own_res = subprocess.run(  # noqa: S603
            [sys.executable, "-B", "-c", code, TOOLS_DIR],
            env=own_env,
            capture_output=True,
            text=True,
            check=True,
        )
        own_lines = [ln.strip() for ln in own_res.stdout.strip().splitlines()]
        self.assertEqual(os.path.normcase(own_lines[0]), os.path.normcase(own_exec_data))
        self.assertEqual(os.path.normcase(own_lines[1]), os.path.normcase(os.path.join(own_exec_data, "runtime")))

        # Custom non-foreign ANTIGRAVITY_EXECUTABLE_DATA_DIR (e.g. CustomMonitorExe)
        # must be honored identically to paths.mjs whether ANTIGRAVITY_APP_DATA_DIR is set or unset.
        custom_exec_dir = os.path.join(self.tmp_root, "CustomMonitorExe")
        for include_app_data in (True, False):
            custom_env = self._sub_env(ANTIGRAVITY_EXECUTABLE_DATA_DIR=custom_exec_dir)
            if not include_app_data:
                custom_env.pop("ANTIGRAVITY_APP_DATA_DIR", None)
            custom_res = subprocess.run(  # noqa: S603
                [sys.executable, "-B", "-c", code, TOOLS_DIR],
                env=custom_env,
                capture_output=True,
                text=True,
                check=True,
            )
            custom_lines = [ln.strip() for ln in custom_res.stdout.strip().splitlines()]
            self.assertEqual(os.path.normcase(custom_lines[0]), os.path.normcase(custom_exec_dir))
            self.assertEqual(os.path.normcase(custom_lines[1]), os.path.normcase(os.path.join(custom_exec_dir, "runtime")))

    def test_redirected_temp_split_brain_regression(self) -> None:
        srv = MockTcpSerialServer()
        temp_a = os.path.join(self.tmp_root, "tempA")
        temp_b = os.path.join(self.tmp_root, "tempB")
        os.makedirs(temp_a, exist_ok=True)
        os.makedirs(temp_b, exist_ok=True)
        try:
            env_a = self._sub_env(TEMP=temp_a, TMP=temp_a)
            ensure_res = subprocess.run(  # noqa: S603
                [sys.executable, "-B", SERIAL_MONITOR_PATH, "ensure", "--port", srv.port_url, "--idle-timeout", "30"],
                env=env_a,
                capture_output=True,
                text=True,
                check=True,
            )
            mon_a = json.loads(ensure_res.stdout)
            self.assertEqual(mon_a["log_storage"], "disk")
            self.assertTrue(mon_a.get("startFileTimeUtc", "").isdigit())

            for subcmd, extra_flag in (("watch", "--log"), ("watch", "--mirror-log"), ("ensure", "--log")):
                bad = subprocess.run(  # noqa: S603
                    [sys.executable, "-B", SERIAL_MONITOR_PATH, subcmd, "--port", srv.port_url, extra_flag, os.path.join(self.tmp_root, "x.log")],
                    env=env_a,
                    capture_output=True,
                    text=True,
                )
                self.assertNotEqual(bad.returncode, 0, f"{subcmd} {extra_flag} should be rejected")

            env_b = self._sub_env(TEMP=temp_b, TMP=temp_b)
            status_res = subprocess.run(  # noqa: S603
                [sys.executable, "-B", SERIAL_MONITOR_PATH, "status", "--port", srv.port_url],
                env=env_b,
                capture_output=True,
                text=True,
                check=True,
            )
            status_list = json.loads(status_res.stdout)
            self.assertEqual(len(status_list), 1)
            self.assertEqual(status_list[0]["pid"], mon_a["pid"])

            lease_code = (
                "import json, sys; sys.path.insert(0, sys.argv[1]); "
                "import serial_monitor as sm; from _serial_monitor import paths; "
                "lease = sm.UploadPortLease(sys.argv[2], reason='esptool-test').acquire(); "
                "lock_path = paths.upload_lock_file_for_key(paths.canonical_target_key(sys.argv[2])); "
                "out = {'broker_active': lease.broker_active, 'lock_path': lock_path}; "
                "lease.release(reset=False); "
                "print(json.dumps(out))"
            )
            lease_res = subprocess.run(  # noqa: S603
                [sys.executable, "-B", "-c", lease_code, TOOLS_DIR, srv.port_url],
                env=env_b,
                capture_output=True,
                text=True,
                check=True,
            )
            lease_info = json.loads(lease_res.stdout.strip())
            self.assertTrue(lease_info["broker_active"])
            expected_lock = paths.upload_lock_file_for_key(paths.canonical_target_key(srv.port_url))
            self.assertEqual(os.path.normcase(lease_info["lock_path"]), os.path.normcase(expected_lock))
        finally:
            subprocess.run(  # noqa: S603
                [sys.executable, "-B", SERIAL_MONITOR_PATH, "stop", "--port", srv.port_url],
                env=self._sub_env(),
                capture_output=True,
                text=True,
            )
            srv.close()

    # ------------------------------------------------------------------
    # 3. Win32 Liveness, Fail-Fast Collision Guard, Unresponsive `stop`
    # ------------------------------------------------------------------

    def test_win32_start_filetime_and_zero_toctou_mismatch(self) -> None:
        my_ft = win32_proc.get_process_start_filetime_utc(None)
        self.assertIsNotNone(my_ft)
        self.assertTrue(my_ft.isdigit())
        self.assertGreater(int(my_ft), 100_000_000_000_000_000)
        self.assertEqual(win32_proc.get_process_start_filetime_utc(os.getpid()), my_ft)
        self.assertTrue(win32_proc.is_verified_process_alive(os.getpid(), my_ft))
        self.assertFalse(win32_proc.is_verified_process_alive(os.getpid(), "123456789012345678"))
        self.assertFalse(win32_proc.terminate_verified_process(os.getpid(), "123456789012345678", wait_sec=0.1))

    def test_missing_start_filetime_does_not_match_or_kill_unrelated_pid(self) -> None:
        victim = subprocess.Popen(
            [sys.executable, "-B", "-c", "import time; time.sleep(30)"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env=self._sub_env(),
        )
        self._procs.append(victim)
        self.assertIsNone(victim.poll())

        for empty_ft in (None, "", "   "):
            self.assertFalse(win32_proc.is_verified_process_alive(victim.pid, empty_ft))
            self.assertFalse(win32_proc.terminate_verified_process(victim.pid, empty_ft, wait_sec=0.1))
        self.assertIsNone(victim.poll(), "Unrelated victim process must stay alive")

        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as tmp_sock:
            tmp_sock.bind(("127.0.0.1", 0))
            dead_port = tmp_sock.getsockname()[1]

        port_url = "rfc2217://127.0.0.1:43219?ign_set_control"
        key = paths.canonical_target_key(port_url)
        state_path = paths.state_file_for_key(key)
        ram_lock = os.path.join(self.tmp_root, "legacy_ram.lock")
        os.makedirs(os.path.dirname(state_path), exist_ok=True)
        with open(ram_lock, "w", encoding="utf-8") as fh:
            fh.write("{}")

        mon_missing = {
            "pid": victim.pid,
            "target_key": key,
            "port_url": port_url,
            "ctrl_host": "127.0.0.1",
            "ctrl_port": dead_port,
            "ram_lock_file": ram_lock,
        }
        with open(state_path, "w", encoding="utf-8") as fh:
            json.dump(mon_missing, fh)

        self.assertTrue(ipc.stop_monitor_entry({**mon_missing, "state_file": state_path, "unresponsive": True}))
        self.assertFalse(os.path.exists(state_path))
        self.assertTrue(os.path.exists(ram_lock), "Out-of-pattern ram_lock_file must be preserved")
        self.assertIsNone(victim.poll(), "stop_monitor_entry must not terminate unrelated PID when startFileTimeUtc is missing")

        with open(state_path, "w", encoding="utf-8") as fh:
            json.dump({**mon_missing, "startFileTimeUtc": ""}, fh)
        self.assertEqual(ipc.list_active_monitors(cleanup_stale=True), [])
        self.assertFalse(os.path.exists(state_path))
        self.assertIsNone(victim.poll())

    def test_unresponsive_broker_preserved_failfast_esptool_and_verified_stop(self) -> None:
        port_url = "rfc2217://127.0.0.1:43210?ign_set_control"
        key = paths.canonical_target_key(port_url)
        state_path = paths.state_file_for_key(key)
        ram_lock = os.path.join(self.tmp_root, "fake_ram", "plugins", "serial-monitor", ".locks", "helper.json")

        proc, _info = self._spawn_helper_with_socket("stall", state_path, key, ram_lock=ram_lock)
        monitors = ipc.list_active_monitors(cleanup_stale=True)
        self.assertEqual(len(monitors), 1)
        self.assertEqual(monitors[0]["state"], "unresponsive")
        self.assertTrue(monitors[0]["unresponsive"])
        self.assertTrue(os.path.isfile(state_path), "mon_<hash>.json must be preserved for live unresponsive broker")

        sentinel = os.path.join(self.tmp_root, "esptool_called.txt")
        fake_esptool_py = self._make_fake_esptool("fake_esptool", sentinel)

        env = self._sub_env(ORIG_ESPTOOL_PATH=fake_esptool_py)
        res = subprocess.run(  # noqa: S603
            [sys.executable, "-B", PIO_HELPER_PATH, "--chip", "esp8266", "--port", port_url, "flash_id"],
            env=env,
            capture_output=True,
            text=True,
            timeout=15,
        )
        self.assertEqual(res.returncode, 2, msg=res.stderr)
        self.assertIn("Failed to acquire exclusive upload lease", res.stderr)
        self.assertFalse(os.path.exists(sentinel), "esptool._main() must never run when lease fails")

        ulock = ipc.FileLock(paths.upload_lock_file_for_key(key), timeout=0.2)
        ulock.acquire()
        ulock.release()

        stop_res = subprocess.run(  # noqa: S603
            [sys.executable, "-B", SERIAL_MONITOR_PATH, "stop", "--port", port_url],
            env=self._sub_env(),
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertIn("Stopped broker", stop_res.stdout)
        proc.wait(timeout=3)
        self.assertFalse(os.path.exists(state_path))
        self.assertTrue(os.path.exists(ram_lock), "Out-of-pattern ram_lock_file ('helper.json') must be preserved")

    def test_rejected_lease_port_and_broken_bundled_import_fail_fast(self) -> None:
        port_url = "rfc2217://127.0.0.1:43211?ign_set_control"
        key = paths.canonical_target_key(port_url)
        state_path = paths.state_file_for_key(key)
        proc, _ = self._spawn_helper_with_socket("reject_lease", state_path, key)

        sentinel = os.path.join(self.tmp_root, "esptool_called_reject.txt")
        fake_esptool_py = self._make_fake_esptool("fake_esptool_2", sentinel)

        env = self._sub_env(ORIG_ESPTOOL_PATH=fake_esptool_py)
        res = subprocess.run(  # noqa: S603
            [sys.executable, "-B", PIO_HELPER_PATH, "--chip", "esp8266", "--port", port_url, "flash_id"],
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(res.returncode, 2, msg=res.stderr)
        self.assertIn("busy connecting", res.stderr)
        self.assertFalse(os.path.exists(sentinel))
        stop_res = subprocess.run(  # noqa: S603
            [sys.executable, "-B", SERIAL_MONITOR_PATH, "stop", "--port", port_url],
            env=self._sub_env(),
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertIn("Stopped broker", stop_res.stdout)
        proc.wait(timeout=3)

        broken_dir = os.path.join(self.tmp_root, "broken_tools")
        os.makedirs(broken_dir, exist_ok=True)
        shutil.copy2(PIO_HELPER_PATH, os.path.join(broken_dir, "pio_hub4com_rfc2217.py"))
        with open(os.path.join(broken_dir, "serial_monitor.py"), "w", encoding="utf-8") as fh:
            fh.write("raise RuntimeError('corrupted serial_monitor')\n")
        res2 = subprocess.run(  # noqa: S603
            [sys.executable, "-B", os.path.join(broken_dir, "pio_hub4com_rfc2217.py"), "--port", port_url, "flash_id"],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(res2.returncode, 2)
        self.assertIn("Failed to import bundled serial_monitor.py", res2.stderr)
        self.assertFalse(os.path.exists(sentinel))

    # ------------------------------------------------------------------
    # 4. Mid-Upload Passive Broker Startup & `_not_connecting_evt`
    # ------------------------------------------------------------------

    def test_mid_upload_passive_wait_and_auto_connect(self) -> None:
        srv = MockTcpSerialServer()
        key = paths.canonical_target_key(srv.port_url)
        lock = ipc.FileLock(paths.upload_lock_file_for_key(key), timeout=5.0)
        lock.acquire()
        log_path = os.path.join(self.tmp_root, "mid_upload.log")
        proc = None
        try:
            proc = subprocess.Popen(  # noqa: S603
                [
                    sys.executable,
                    "-B",
                    SERIAL_MONITOR_PATH,
                    "_broker",
                    "--port",
                    srv.port_url,
                    "--baud",
                    "74880",
                    "--idle-timeout",
                    "30",
                    "--log",
                    log_path,
                    "--log-storage",
                    "disk",
                ],
                env=self._sub_env(),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            self._procs.append(proc)

            mon = self._wait_for_monitor(key)
            self.assertIsNotNone(mon, "Broker should publish state while waiting passively on upload lock")
            self.assertEqual(mon["state"], "leased")
            self.assertEqual(mon["lease_holder"]["pid"], 0)
            time.sleep(0.35)
            self.assertEqual(srv.connect_count, 0, "Broker must not touch serial port while upload lock is held")

            lock.release()
            connected = self._wait_for_monitor(key, timeout=3.0, predicate=lambda m: m.get("state") == "streaming")
            self.assertIsNotNone(connected)
            self.assertEqual(connected["state"], "streaming")
            self.assertGreaterEqual(srv.connect_count, 1)
        finally:
            lock.release()
            was_running = proc is not None and proc.poll() is None
            stop_res = subprocess.run(  # noqa: S603
                [sys.executable, "-B", SERIAL_MONITOR_PATH, "stop", "--port", srv.port_url],
                env=self._sub_env(),
                capture_output=True,
                text=True,
            )
            if was_running:
                self.assertEqual(stop_res.returncode, 0, msg=stop_res.stderr)
            if proc is not None:
                proc.wait(timeout=3)
            srv.close()

    def test_handle_lease_port_fails_when_connecting_timeout_expires(self) -> None:
        log_path = os.path.join(self.tmp_root, "connecting_busy.log")
        daemon = daemon_mod.SerialBrokerDaemon("rfc2217://127.0.0.1:44444?ign_set_control", 74880, log_path)
        daemon._state = "reconnecting"
        daemon._not_connecting_evt.clear()

        s1, s2 = socket.socketpair()
        try:
            with mock.patch.object(daemon._not_connecting_evt, "wait", return_value=False):
                daemon._handle_lease_port(s1, {"cmd": "lease_port", "reason": "esptool", "pid": 999, "timeout": 10})
            resp, _ = self._recv_json_line(s2)
            self.assertFalse(resp["ok"])
            self.assertIn("busy establishing serial connection", resp["error"])
            self.assertEqual(daemon._state, "reconnecting")
            self.assertIsNone(daemon._lease_holder)
            self.assertEqual(daemon._paused_until, 0.0)
        finally:
            s1.close()
            s2.close()

    def test_daemon_shutdown_cleanup_broadcasts_stop_sentinel(self) -> None:
        log_path = os.path.join(self.tmp_root, "shutdown_sentinel.log")
        daemon = daemon_mod.SerialBrokerDaemon("rfc2217://127.0.0.1:44445?ign_set_control", 74880, log_path)
        s_client, s_server = socket.socketpair()
        s_client.settimeout(2.0)
        sub = daemon_mod.Subscriber(s_server, client_pid=123, label="watch-sentinel")
        with daemon._lock:
            daemon._subscribers.append(sub)
        try:
            daemon._shutdown_cleanup(bytearray(b"final-partial"))
            chunks = []
            while True:
                data = s_client.recv(4096)
                if not data:
                    break
                chunks.append(data.decode("utf-8", errors="replace"))
            text = "".join(chunks)
            self.assertIn("final-partial", text)
            self.assertIn(paths.BROKER_STOP_SENTINEL, text)
        finally:
            s_client.close()
            s_server.close()

    def test_daemon_lease_port_rejects_overlap_and_isolates_lease_token(self) -> None:
        log_path = os.path.join(self.tmp_root, "lease_overlap.log")
        daemon = daemon_mod.SerialBrokerDaemon("rfc2217://127.0.0.1:44446?ign_set_control", 74880, log_path)
        daemon._state = "streaming"

        s1_client, s1_server = socket.socketpair()
        s2_client, s2_server = socket.socketpair()
        s1_client.settimeout(3.0)
        s2_client.settimeout(3.0)

        t1 = threading.Thread(
            target=daemon._handle_lease_port,
            args=(s1_server, {"cmd": "lease_port", "reason": "esptool-a", "pid": 101, "timeout": 10}),
            daemon=True,
        )
        t1.start()
        try:
            ack1 = json.loads(self._read_socket_until(s1_client, "\n").splitlines()[0])
            self.assertTrue(ack1["ok"])
            self.assertEqual(ack1["state"], "leased")
            token_a = daemon._lease_token
            self.assertIsNotNone(token_a)

            # Overlapping lease from Client B must be rejected without clobbering Client A
            daemon._handle_lease_port(
                s2_server,
                {"cmd": "lease_port", "reason": "esptool-b", "pid": 202, "timeout": 10},
            )
            ack2 = json.loads(self._read_socket_until(s2_client, "\n").splitlines()[0])
            self.assertFalse(ack2["ok"])
            self.assertIn("already leased", ack2["error"].lower())
            self.assertEqual(ack2["holder"]["pid"], 101)
            self.assertEqual(daemon._lease_holder["pid"], 101)
            self.assertEqual(daemon._lease_token, token_a)

            # Token mismatch in cleanup must not clear a newer lease holder
            with daemon._lock:
                daemon._lease_token = uuid.uuid4().hex
                daemon._lease_holder = {"pid": 303, "reason": "esptool-c", "since": "now"}
            s1_client.sendall(b'{"cmd":"release_port","reset":false}\n')
            rel1 = json.loads(self._read_socket_until(s1_client, "\n").splitlines()[0])
            self.assertTrue(rel1["ok"])
            t1.join(timeout=2.0)
            self.assertEqual(daemon._lease_holder["pid"], 303)
            self.assertEqual(daemon._state, "leased")
        finally:
            s1_client.close()
            s1_server.close()
            s2_client.close()
            s2_server.close()
            t1.join(timeout=2.0)

    def test_daemon_pause_and_resume_reject_active_lease(self) -> None:
        log_path = os.path.join(self.tmp_root, "lease_guards.log")
        daemon = daemon_mod.SerialBrokerDaemon("rfc2217://127.0.0.1:44447?ign_set_control", 74880, log_path)
        with daemon._lock:
            daemon._lease_holder = {"pid": 777, "reason": "esptool", "since": "now"}
            daemon._lease_token = uuid.uuid4().hex
            daemon._paused_until = time.monotonic() + 60.0
            daemon._pause_reason = "esptool (pid=777)"
            daemon._state = "leased"

        pause_resp = daemon._cmd_pause({"timeout": 30, "reason": "ui"})
        self.assertFalse(pause_resp["ok"])
        self.assertIn("leased", pause_resp["error"].lower())
        self.assertEqual(daemon._state, "leased")
        self.assertEqual(daemon._lease_holder["pid"], 777)

        resume_resp = daemon._cmd_resume({"reason": "ui", "reset": True})
        self.assertFalse(resume_resp["ok"])
        self.assertIn("leased", resume_resp["error"].lower())
        self.assertEqual(daemon._state, "leased")
        self.assertEqual(daemon._lease_holder["pid"], 777)
        self.assertFalse(daemon._reboot_req_evt.is_set())

    def test_daemon_connect_exception_preserves_paused_and_leased_state(self) -> None:
        log_path = os.path.join(self.tmp_root, "connect_exc.log")
        daemon = daemon_mod.SerialBrokerDaemon("rfc2217://127.0.0.1:44448?ign_set_control", 74880, log_path)

        def _pause_and_fail(*_args, **_kwargs):
            with daemon._lock:
                daemon._paused_until = time.monotonic() + 30.0
                daemon._state = "paused"
            raise OSError("port busy")

        with mock.patch.object(daemon_mod, "open_serial_passive", side_effect=_pause_and_fail):
            ser, *_ = daemon._connect_serial_if_needed(False, 0.15, False)
        self.assertIsNone(ser)
        self.assertEqual(daemon._state, "paused")

        daemon._paused_until = 0.0

        def _lease_and_fail(*_args, **_kwargs):
            with daemon._lock:
                daemon._lease_holder = {"pid": 888, "reason": "esptool", "since": "now"}
                daemon._state = "leased"
            raise OSError("port leased")

        with mock.patch.object(daemon_mod, "open_serial_passive", side_effect=_lease_and_fail):
            ser2, *_ = daemon._connect_serial_if_needed(False, 0.15, False)
        self.assertIsNone(ser2)
        self.assertEqual(daemon._state, "leased")

    def test_daemon_cmd_pause_waits_not_connecting_and_rolls_back_on_timeout(self) -> None:
        log_path = os.path.join(self.tmp_root, "pause_rollback.log")
        daemon = daemon_mod.SerialBrokerDaemon("rfc2217://127.0.0.1:44449?ign_set_control", 74880, log_path)
        daemon._state = "streaming"
        daemon._paused_until = 0.0
        daemon._pause_reason = ""
        daemon._not_connecting_evt.clear()

        with mock.patch.object(daemon._not_connecting_evt, "wait", return_value=False) as m_wait:
            resp = daemon._cmd_pause({"timeout": 60, "reason": "ui"})
        m_wait.assert_called_once_with(timeout=4.0)
        self.assertFalse(resp["ok"])
        self.assertIn("busy establishing serial connection", resp["error"])
        self.assertEqual(daemon._state, "streaming")
        self.assertEqual(daemon._paused_until, 0.0)
        self.assertEqual(daemon._pause_reason, "")

        daemon._not_connecting_evt.set()
        ok_resp = daemon._cmd_pause({"timeout": 60, "reason": "ui"})
        self.assertTrue(ok_resp["ok"])
        self.assertEqual(ok_resp["state"], "paused")
        self.assertEqual(daemon._state, "paused")

    def test_daemon_cmd_reboot_clears_req_evt_on_timeout_and_serializes(self) -> None:
        log_path = os.path.join(self.tmp_root, "reboot_timeout.log")
        daemon = daemon_mod.SerialBrokerDaemon("rfc2217://127.0.0.1:44450?ign_set_control", 74880, log_path)
        daemon._state = "reconnecting"

        with mock.patch.object(daemon._reboot_done_evt, "wait", return_value=False):
            resp = daemon._cmd_reboot({"capture": 0.0})
        self.assertFalse(resp["ok"])
        self.assertIn("Timed out", resp["error"])
        self.assertFalse(daemon._reboot_req_evt.is_set(), "_reboot_req_evt must be cleared on timeout")

        # Concurrent _cmd_resume(reset=True) waits on _reboot_lock until in-flight _cmd_reboot completes
        entered_wait = threading.Event()
        release_wait = threading.Event()
        resume_done = threading.Event()

        def _blocking_wait(timeout=None):
            entered_wait.set()
            release_wait.wait(timeout=2.0)
            daemon._reboot_err = None
            return True

        reboot_res_holder: list[dict] = []
        resume_res_holder: list[dict] = []
        t_rb = threading.Thread(
            target=lambda: reboot_res_holder.append(
                daemon._cmd_reboot({"capture": 0.0})
            ),
            daemon=True,
        )
        with mock.patch.object(daemon._reboot_done_evt, "wait", side_effect=_blocking_wait):
            t_rb.start()
            self.assertTrue(entered_wait.wait(timeout=2.0))
            t_res = threading.Thread(
                target=lambda: (resume_res_holder.append(daemon._cmd_resume({"reason": "cli", "reset": True})), resume_done.set()),
                daemon=True,
            )
            t_res.start()
            time.sleep(0.08)
            self.assertFalse(resume_done.is_set(), "_cmd_resume(reset=True) must serialize behind _cmd_reboot")
            release_wait.set()
            t_rb.join(timeout=2.0)
            t_res.join(timeout=2.0)
        self.assertTrue(resume_done.is_set())
        self.assertTrue(reboot_res_holder[0]["ok"])
        self.assertTrue(resume_res_holder[0]["ok"])

    def test_daemon_lock_discipline_failover_and_read_error_paused_check(self) -> None:
        srv = MockTcpSerialServer()
        self._write_crb_config(
            {"schemaVersion": 1, "state": "active", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}}
        )
        ram_drive = os.path.join(self.tmp_root, "ram_lock_disc")
        ram_plugin_root = os.path.join(ram_drive, "plugins", "serial-monitor")
        ram_log = os.path.join(ram_plugin_root, "logs", "disc.log")
        os.makedirs(os.path.join(ram_plugin_root, "logs"), exist_ok=True)

        daemon = daemon_mod.SerialBrokerDaemon(
            srv.port_url,
            74880,
            ram_log,
            idle_timeout=30.0,
            log_storage="ramdisk",
            ram_plugin_root=ram_plugin_root,
            drive_root_fn=lambda _: ram_drive,
        )
        observed_in_write: list[tuple[bool, str, str]] = []
        orig_write_state = daemon._write_state_file

        def _spy_write_state():
            # Verify _lock is held (non-blocking acquire returns False) and fields are already updated
            acquired = daemon._lock.acquire(blocking=False)
            if acquired:
                daemon._lock.release()
            observed_in_write.append((not acquired, daemon.log_storage, daemon.log_file))
            return orig_write_state()

        try:
            with mock.patch.object(daemon, "_write_state_file", side_effect=_spy_write_state):
                with daemon._log_lock:
                    _notice, did = daemon._failover_to_disk_locked()
            self.assertTrue(did)
            self.assertEqual(len(observed_in_write), 1)
            self.assertTrue(observed_in_write[0][0], "log_storage/log_file and _write_state_file must run inside _lock")
            self.assertEqual(observed_in_write[0][1], "disk")

            # Read-error branch in run() must read _paused_until inside _lock and skip drop notice when paused
            emitted_msgs: list[str] = []
            daemon2 = daemon_mod.SerialBrokerDaemon(srv.port_url, 74880, os.path.join(self.tmp_root, "read_err.log"), idle_timeout=30.0)
            mock_ser = mock.Mock()

            def _read_pause_and_raise(_n):
                with daemon2._lock:
                    daemon2._paused_until = time.monotonic() + 30.0
                    daemon2._state = "paused"
                    daemon2._ser = None
                daemon2._stop_evt.set()
                raise OSError("closed during pause")

            mock_ser.read.side_effect = _read_pause_and_raise
            daemon2._ser = mock_ser
            with (
                mock.patch.object(daemon2, "_connect_serial_if_needed", return_value=(mock_ser, True, 0.15, False)),
                mock.patch.object(daemon2, "_emit_meta", side_effect=lambda m: emitted_msgs.append(m) or 0),
            ):
                daemon2.run()
            self.assertFalse(any("Serial link dropped" in m for m in emitted_msgs))
        finally:
            if daemon._log_fh is not None:
                daemon._log_fh.close()
            srv.close()

    def test_connect_is_synthetic_probe_guard_and_non_dict_lease_fail_closed(self) -> None:
        log_path = os.path.join(self.tmp_root, "lease_guard_probe.log")
        daemon = daemon_mod.SerialBrokerDaemon("rfc2217://127.0.0.1:44451?ign_set_control", 74880, log_path)

        # 1. Active real TCP lease with pid == 0 (has _lease_token) must NOT be wiped by _connect_serial_if_needed
        real_tok = uuid.uuid4().hex
        with daemon._lock:
            daemon._lease_holder = {"pid": 0, "reason": "esptool-tcp", "since": "now"}
            daemon._lease_token = real_tok
            daemon._state = "leased"
        with mock.patch.object(daemon_mod, "open_serial_passive", side_effect=OSError("port busy")):
            ser, *_ = daemon._connect_serial_if_needed(False, 0.15, True)
        self.assertIsNone(ser)
        self.assertEqual(daemon._lease_token, real_tok)
        self.assertEqual(daemon._lease_holder, {"pid": 0, "reason": "esptool-tcp", "since": "now"})
        self.assertEqual(daemon._state, "leased")

        # Real TCP lease with pid == 0 must also reject overlapping TCP lease_port
        s1_client, s1_server = socket.socketpair()
        s1_client.settimeout(2.0)
        try:
            daemon._handle_lease_port(s1_server, {"cmd": "lease_port", "reason": "other", "pid": 99, "timeout": 5})
            rej = json.loads(self._read_socket_until(s1_client, "\n").splitlines()[0])
            self.assertFalse(rej["ok"])
            self.assertIn("already leased", rej["error"].lower())
        finally:
            s1_client.close()
            s1_server.close()

        # 2. Non-dict _lease_holder (even with _lease_token is None) fails closed and is not wiped
        with daemon._lock:
            daemon._lease_holder = "corrupt-non-dict-holder"
            daemon._lease_token = None
            daemon._state = "leased"
        s2_client, s2_server = socket.socketpair()
        s2_client.settimeout(2.0)
        try:
            daemon._handle_lease_port(s2_server, {"cmd": "lease_port", "reason": "other", "pid": 99, "timeout": 5})
            rej2 = json.loads(self._read_socket_until(s2_client, "\n").splitlines()[0])
            self.assertFalse(rej2["ok"])
            self.assertIn("already leased", rej2["error"].lower())
            self.assertEqual(rej2["holder"], "corrupt-non-dict-holder")
        finally:
            s2_client.close()
            s2_server.close()

        with mock.patch.object(daemon_mod, "open_serial_passive", side_effect=OSError("port busy")):
            daemon._connect_serial_if_needed(False, 0.15, True)
        self.assertEqual(daemon._lease_holder, "corrupt-non-dict-holder")
        self.assertEqual(daemon._state, "leased")

        # 3. Synthetic probe (_lease_token is None, dict pid == 0) IS cleared on reconnect and replaceable by TCP lease
        with daemon._lock:
            daemon._lease_holder = {"pid": 0, "reason": "esptool", "since": "now"}
            daemon._lease_token = None
            daemon._state = "leased"
        with mock.patch.object(daemon_mod, "open_serial_passive", side_effect=OSError("still opening")):
            daemon._connect_serial_if_needed(False, 0.15, True)
        self.assertIsNone(daemon._lease_holder)
        self.assertEqual(daemon._state, "reconnecting")

        # Synthetic probe replaced cleanly by UploadPortLease over TCP
        with daemon._lock:
            daemon._lease_holder = {"pid": 0, "reason": "esptool", "since": "now"}
            daemon._lease_token = None
            daemon._state = "leased"
        s3_client, s3_server = socket.socketpair()
        s3_client.settimeout(2.0)
        t3 = threading.Thread(
            target=daemon._handle_lease_port,
            args=(s3_server, {"cmd": "lease_port", "reason": "tcp-flash", "pid": 0, "timeout": 5}),
            daemon=True,
        )
        t3.start()
        try:
            ack3 = json.loads(self._read_socket_until(s3_client, "\n").splitlines()[0])
            self.assertTrue(ack3["ok"])
            self.assertEqual(ack3["state"], "leased")
            self.assertIsNotNone(daemon._lease_token)
            s3_client.sendall(b'{"cmd":"release_port","reset":false}\n')
            rel3 = json.loads(self._read_socket_until(s3_client, "\n").splitlines()[0])
            self.assertTrue(rel3["ok"])
            t3.join(timeout=2.0)
        finally:
            s3_client.close()
            s3_server.close()
            t3.join(timeout=2.0)

    def test_paused_state_toctou_and_upload_busy_early_return(self) -> None:
        log_path = os.path.join(self.tmp_root, "pause_toctou_busy.log")
        daemon = daemon_mod.SerialBrokerDaemon("rfc2217://127.0.0.1:44452?ign_set_control", 74880, log_path)

        # 1. _handle_paused_state TOCTOU: if _paused_until was extended after snapshot, do not expire/clear
        newer_tok = uuid.uuid4().hex
        with daemon._lock:
            daemon._paused_until = time.monotonic() + 30.0
            daemon._pause_reason = "newer-pause"
            daemon._pause_token = newer_tok
            daemon._state = "paused"
        with (
            mock.patch.object(daemon, "_broadcast_structured_state") as m_bcast,
            mock.patch.object(daemon, "_emit_meta") as m_meta,
        ):
            still_paused = daemon._handle_paused_state(time.monotonic(), time.monotonic() - 1.0)
        self.assertTrue(still_paused)
        self.assertEqual(daemon._state, "paused")
        self.assertEqual(daemon._pause_token, newer_tok)
        self.assertEqual(daemon._pause_reason, "newer-pause")
        m_bcast.assert_not_called()
        m_meta.assert_not_called()

        # Legitimate expiry clears pause state and returns False
        with daemon._lock:
            daemon._paused_until = time.monotonic() - 1.0
        with (
            mock.patch.object(daemon, "_broadcast_structured_state") as m_bcast2,
            mock.patch.object(daemon, "_emit_meta") as m_meta2,
        ):
            still_paused2 = daemon._handle_paused_state(time.monotonic(), time.monotonic() - 1.0)
        self.assertFalse(still_paused2)
        self.assertEqual(daemon._state, "resuming")
        self.assertEqual(daemon._paused_until, 0.0)
        m_bcast2.assert_called_once()
        m_meta2.assert_called_once()

        # 2. _connect_serial_if_needed upload_busy early return when _paused_until > 0 or _stop_evt.is_set()
        lock = ipc.FileLock(paths.upload_lock_file_for_key(daemon.target_key), timeout=2.0)
        lock.acquire()
        try:
            with daemon._lock:
                daemon._paused_until = time.monotonic() + 30.0
                daemon._state = "paused"
                daemon._lease_holder = None
            with (
                mock.patch.object(daemon, "_broadcast_structured_state") as m_bcast_busy,
                mock.patch.object(daemon, "_emit_meta") as m_meta_busy,
            ):
                res1 = daemon._connect_serial_if_needed(False, 0.15, False)
            self.assertEqual(res1, (None, False, 0.15, False))
            self.assertEqual(daemon._state, "paused")
            self.assertIsNone(daemon._lease_holder)
            m_bcast_busy.assert_not_called()
            m_meta_busy.assert_not_called()

            with daemon._lock:
                daemon._paused_until = 0.0
                daemon._state = "streaming"
                daemon._lease_holder = None
            daemon._stop_evt.set()
            with (
                mock.patch.object(daemon, "_broadcast_structured_state") as m_bcast_stop,
                mock.patch.object(daemon, "_emit_meta") as m_meta_stop,
            ):
                res2 = daemon._connect_serial_if_needed(True, 0.5, False)
            self.assertEqual(res2, (None, True, 0.5, False))
            self.assertEqual(daemon._state, "streaming")
            self.assertIsNone(daemon._lease_holder)
            m_bcast_stop.assert_not_called()
            m_meta_stop.assert_not_called()
        finally:
            lock.release()

    def test_cli_main_catches_runtime_and_oserror_while_cmd_reboot_preserves_timeout(self) -> None:
        port_url = "rfc2217://127.0.0.1:59997?ign_set_control"
        key = paths.canonical_target_key(port_url)
        lock = ipc.FileLock(paths.upload_lock_file_for_key(key), timeout=2.0)
        lock.acquire()
        try:
            with (
                mock.patch.object(cli, "resolve_running_monitor", side_effect=RuntimeError("no broker")),
                mock.patch.object(cli, "DEFAULT_PAUSE_TIMEOUT", 0.1),
            ):
                with self.assertRaises(TimeoutError):
                    cli.cmd_reboot(argparse.Namespace(port=port_url, capture=0.0))

                err_timeout = io.StringIO()
                with redirect_stderr(err_timeout):
                    rc_timeout = cli.main(["reboot", "--port", port_url, "--capture", "0"])
                self.assertEqual(rc_timeout, 1)
                self.assertTrue(err_timeout.getvalue().strip())
        finally:
            lock.release()

        with mock.patch.object(cli, "resolve_running_monitor", side_effect=RuntimeError("broker missing")):
            err_rt = io.StringIO()
            with redirect_stderr(err_rt):
                rc_rt = cli.main(["mark", "lbl", "--port", port_url])
            self.assertEqual(rc_rt, 1)
            self.assertIn("broker missing", err_rt.getvalue())

        with (
            mock.patch.object(cli, "resolve_running_monitor", side_effect=RuntimeError("no broker")),
            mock.patch.object(daemon_mod, "open_serial_passive", side_effect=OSError("port disconnected")),
        ):
            err_os = io.StringIO()
            with redirect_stderr(err_os):
                rc_os = cli.main(["reboot", "--port", port_url])
            self.assertEqual(rc_os, 1)
            self.assertIn("port disconnected", err_os.getvalue())

    # ------------------------------------------------------------------
    # 5. RAMDisk Discovery Matrix, Lock Lifecycle, TOCTOU Rollback, Failover
    # ------------------------------------------------------------------


class SerialMonitorRamdiskTests(_SerialMonitorTestBase):

    def test_resolve_ramdisk_plugin_root_matrix(self) -> None:
        fake_drive = os.path.join(self.tmp_root, "fake_r_drive")
        os.makedirs(fake_drive, exist_ok=True)

        self.assertIsNone(ramdisk.resolve_ramdisk_plugin_root(drive_root_fn=lambda _: fake_drive))

        self._write_crb_config({"schemaVersion": 1, "state": "dormant", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}})
        self.assertIsNone(ramdisk.resolve_ramdisk_plugin_root(drive_root_fn=lambda _: fake_drive))

        self._write_crb_config({"schemaVersion": 1, "state": "active", "pendingJob": {"action": "rebuild"}, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}})
        self.assertIsNone(ramdisk.resolve_ramdisk_plugin_root(drive_root_fn=lambda _: fake_drive))

        self._write_crb_config({"schemaVersion": 1, "state": "active", "pendingJob": None, "volume": {"driveLetter": "c"}, "build": {"rootSubfolder": ""}})
        self.assertIsNone(ramdisk.resolve_ramdisk_plugin_root(drive_root_fn=lambda _: fake_drive))

        # Missing or non-1 schemaVersion must return None
        self._write_crb_config({"state": "active", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}})
        self.assertIsNone(ramdisk.resolve_ramdisk_plugin_root(drive_root_fn=lambda _: fake_drive))
        self._write_crb_config({"schemaVersion": 2, "state": "active", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}})
        self.assertIsNone(ramdisk.resolve_ramdisk_plugin_root(drive_root_fn=lambda _: fake_drive))

        self._write_crb_config({"schemaVersion": 1, "state": "active", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}})
        self.assertIsNone(ramdisk.resolve_ramdisk_plugin_root(drive_root_fn=lambda _: os.path.join(self.tmp_root, "nonexistent")))

        for bad_sub in [
            "bad space",
            "../escape",
            "sub<1>",
            "CON",
            "com1",
            "a:b",
            "bad.",
            "builds",
            "cache",
            "temp",
            "plugins",
            "tests",
            "TESTS/sub",
            "BUILDS/sub",
            ".",
            "..",
            "...",
            "/leading",
            "trailing/",
            "double//slash",
        ]:
            self._write_crb_config({"schemaVersion": 1, "state": "active", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": bad_sub}})
            self.assertIsNone(ramdisk.resolve_ramdisk_plugin_root(drive_root_fn=lambda _: fake_drive), f"Should reject {bad_sub!r}")

        self._write_crb_config({"schemaVersion": 1, "state": "active", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": "fresh_sub/nested"}})
        resolved = ramdisk.resolve_ramdisk_plugin_root(drive_root_fn=lambda _: fake_drive)
        expected = os.path.join(fake_drive, "fresh_sub", "nested", "plugins", "serial-monitor")
        self.assertEqual(resolved, expected)
        self.assertTrue(os.path.isdir(os.path.join(expected, "logs")))
        self.assertTrue(os.path.isdir(os.path.join(expected, ".locks")))

        # CACHED_RAM_BUILD_DATA_DIR override honors redirected CRB config while
        # ANTIGRAVITY_EXECUTABLE_DATA_DIR NEVER redirects CRB discovery.
        crb_override = os.path.join(self.tmp_root, "crb_override_data")
        os.makedirs(crb_override, exist_ok=True)
        with open(os.path.join(crb_override, "config.json"), "w", encoding="utf-8") as fh:
            json.dump({"schemaVersion": 1, "state": "active", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": "override_sub"}}, fh)
        with mock.patch.dict(
            os.environ,
            {
                "CACHED_RAM_BUILD_DATA_DIR": crb_override,
                "ANTIGRAVITY_EXECUTABLE_DATA_DIR": os.path.join(self.tmp_root, "ignored_exec_dir"),
            },
        ):
            overridden = ramdisk.resolve_ramdisk_plugin_root(drive_root_fn=lambda _: fake_drive)
        self.assertEqual(overridden, os.path.join(fake_drive, "override_sub", "plugins", "serial-monitor"))

        # Without CRB present, standalone disk log path still resolves cleanly.
        empty_crb = os.path.join(self.tmp_root, "absent_crb_data")
        with mock.patch.dict(os.environ, {"CACHED_RAM_BUILD_DATA_DIR": empty_crb}):
            self.assertIsNone(ramdisk.resolve_ramdisk_plugin_root(drive_root_fn=lambda _: fake_drive))
            self.assertTrue(
                paths.default_log_file_for_key("sample-key").endswith(
                    os.path.join("logs", paths.log_filename_for_key("sample-key"))
                )
            )

    def test_ramdisk_lock_lifecycle_and_proxy_free_ipc_notify(self) -> None:
        srv = MockTcpSerialServer()
        http_srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockNotifyHandler)
        http_srv.recorded = []
        http_port = http_srv.server_address[1]
        threading.Thread(target=http_srv.serve_forever, daemon=True).start()

        self._write_crb_runtime(http_port)
        self._write_crb_config({"schemaVersion": 1, "state": "active", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}})

        ram_drive = os.path.join(self.tmp_root, "ram_root")
        ram_plugin_root = os.path.join(ram_drive, "plugins", "serial-monitor")
        locks_dir = os.path.join(ram_plugin_root, ".locks")
        os.makedirs(locks_dir, exist_ok=True)
        stale_lock = os.path.join(locks_dir, "999999-111111-serial-broker-00112233.json")
        with open(stale_lock, "w", encoding="utf-8") as fh:
            json.dump({"pid": 999999, "startFileTimeUtc": "111111", "kind": "serial-broker", "nonce": "00112233"}, fh)
        ram_log = os.path.join(ram_plugin_root, "logs", "test.log")

        proc = None
        try:
            env = self._sub_env(HTTP_PROXY="http://127.0.0.1:9", HTTPS_PROXY="http://127.0.0.1:9")
            broker_code = (
                "import sys; sys.path.insert(0, sys.argv[1]); "
                "from _serial_monitor.daemon import SerialBrokerDaemon; "
                "sys.exit(SerialBrokerDaemon(sys.argv[2], 74880, sys.argv[3], idle_timeout=30.0, "
                "log_storage='ramdisk', ram_plugin_root=sys.argv[4], drive_root_fn=lambda _: sys.argv[5]).run())"
            )
            proc = subprocess.Popen(  # noqa: S603
                [sys.executable, "-B", "-c", broker_code, TOOLS_DIR, srv.port_url, ram_log, ram_plugin_root, ram_drive],
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            self._procs.append(proc)

            key = paths.canonical_target_key(srv.port_url)
            mon = self._wait_for_monitor(key)
            self.assertIsNotNone(mon)
            self.assertEqual(mon["log_storage"], "ramdisk")
            self.assertEqual(os.path.normcase(mon["log_file"]), os.path.normcase(ram_log))
            self.assertFalse(os.path.exists(stale_lock), "Dead RAMDisk lock should be swept")

            expected_ft = win32_proc.get_process_start_filetime_utc(mon["pid"])
            lock_files = os.listdir(locks_dir)
            self.assertEqual(len(lock_files), 1)
            self.assertRegex(
                lock_files[0],
                rf"^{mon['pid']}-{re.escape(expected_ft)}-serial-broker-[0-9a-f]{{8}}\.json$",
            )
            with open(os.path.join(locks_dir, lock_files[0]), encoding="utf-8") as fh:
                lock_obj = json.load(fh)
            self.assertEqual(lock_obj["pid"], mon["pid"])
            self.assertEqual(lock_obj["startFileTimeUtc"], expected_ft)
            self.assertEqual(lock_obj["plugin"], "serial-monitor")
            self.assertEqual(lock_obj["kind"], "serial-broker")
            self.assertEqual(lock_obj["reason"], key)
            self.assertRegex(lock_obj["nonce"], r"^[0-9a-f]{8}$")
            self.assertEqual(
                lock_files[0],
                f"{mon['pid']}-{expected_ft}-serial-broker-{lock_obj['nonce']}.json",
            )

            with socket.create_connection((mon["ctrl_host"], int(mon["ctrl_port"])), timeout=3.0) as s:
                s.sendall(b'{"cmd":"subscribe","tail_lines":0,"client_pid":1,"label":"test"}\n')
                ack, _ = self._recv_json_line(s)
                self.assertEqual(ack["log_storage"], "ramdisk")
                self.assertEqual(os.path.normcase(ack["log_file"]), os.path.normcase(ram_log))

            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline and len(http_srv.recorded) < 1:
                time.sleep(0.05)
            self.assertGreaterEqual(len(http_srv.recorded), 1)
            self.assertEqual(http_srv.recorded[0]["auth"], "Bearer secret-tok-123")
            self.assertEqual(http_srv.recorded[0]["body"], {"event": "plugin-lock-change", "plugin": "serial-monitor"})

            subprocess.run([sys.executable, "-B", SERIAL_MONITOR_PATH, "stop", "--port", srv.port_url], env=env, check=True, capture_output=True)  # noqa: S603
            proc.wait(timeout=3)
            self.assertEqual(os.listdir(locks_dir), [])
            self.assertGreaterEqual(len(http_srv.recorded), 2)
        finally:
            http_srv.shutdown()
            http_srv.server_close()
            if proc is not None and proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=3)
            srv.close()

    def test_post_lock_pending_job_race_rollback_to_disk(self) -> None:
        srv = MockTcpSerialServer()
        self._write_crb_config(
            {"schemaVersion": 1, "state": "active", "pendingJob": {"action": "rebuild"}, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}}
        )
        ram_plugin_root = os.path.join(self.tmp_root, "ram_race", "plugins", "serial-monitor")
        ram_log = os.path.join(ram_plugin_root, "logs", "race.log")

        proc = None
        try:
            proc = subprocess.Popen(  # noqa: S603
                [
                    sys.executable,
                    "-B",
                    SERIAL_MONITOR_PATH,
                    "_broker",
                    "--port",
                    srv.port_url,
                    "--idle-timeout",
                    "30",
                    "--log",
                    ram_log,
                    "--log-storage",
                    "ramdisk",
                    "--ram-plugin-root",
                    ram_plugin_root,
                ],
                env=self._sub_env(),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            self._procs.append(proc)

            mon = self._wait_for_monitor(paths.canonical_target_key(srv.port_url))
            self.assertIsNotNone(mon)
            self.assertEqual(mon["log_storage"], "disk")
            self.assertFalse(os.path.exists(ram_log), "Must never open RAMDisk log handle on pendingJob rollback")
            self.assertEqual(os.listdir(os.path.join(ram_plugin_root, ".locks")), [])
            self.assertTrue(os.path.isfile(mon["log_file"]))
        finally:
            was_running = proc is not None and proc.poll() is None
            stop_res = subprocess.run(  # noqa: S603
                [sys.executable, "-B", SERIAL_MONITOR_PATH, "stop", "--port", srv.port_url],
                env=self._sub_env(),
                capture_output=True,
                text=True,
            )
            if was_running:
                self.assertEqual(stop_res.returncode, 0, msg=stop_res.stderr)
            if proc is not None:
                proc.wait(timeout=3)
            srv.close()

    def test_runtime_disk_failover_and_reboot_capture(self) -> None:
        srv = MockTcpSerialServer()
        self._write_crb_config({"schemaVersion": 1, "state": "active", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}})
        ram_drive = os.path.join(self.tmp_root, "ram_failover")
        ram_plugin_root = os.path.join(ram_drive, "plugins", "serial-monitor")
        ram_log = os.path.join(ram_plugin_root, "logs", "failover.log")
        os.makedirs(os.path.join(ram_plugin_root, "logs"), exist_ok=True)

        daemon = daemon_mod.SerialBrokerDaemon(
            srv.port_url,
            74880,
            ram_log,
            idle_timeout=30.0,
            log_storage="ramdisk",
            ram_plugin_root=ram_plugin_root,
            drive_root_fn=lambda _: ram_drive,
        )
        t = threading.Thread(target=daemon.run, daemon=True)
        t.start()
        try:
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline and not os.path.isfile(daemon.state_file):
                time.sleep(0.05)
            self.assertTrue(os.path.isfile(daemon.state_file))
            self.assertEqual(daemon.log_storage, "ramdisk")

            sub_sock = socket.create_connection((daemon.ctrl_host, daemon.ctrl_port), timeout=3.0)
            try:
                sub_sock.sendall(b'{"cmd":"subscribe","tail_lines":0,"client_pid":1,"label":"failover-watch"}\n')
                ack, sub_buf = self._recv_json_line(sub_sock)
                self.assertEqual(ack["log_storage"], "ramdisk")

                attach_deadline = time.monotonic() + 2.0
                watcher_count = 0
                while time.monotonic() < attach_deadline:
                    ping_sub = ipc.send_ctrl_request(daemon.ctrl_host, daemon.ctrl_port, {"cmd": "ping"}, timeout=1.0)
                    watcher_count = ping_sub.get("watcher_count", 0)
                    if watcher_count >= 1:
                        break
                    time.sleep(0.02)
                self.assertGreaterEqual(watcher_count, 1, "Subscriber was not attached before failover emit")

                broken_fh = self._make_failing_log_fh()
                with daemon._log_lock:
                    old_fh = daemon._log_fh
                    daemon._log_fh = broken_fh
                if old_fh is not None:
                    old_fh.close()

                daemon._emit_device_line("BOOT_LINE_AFTER_FAILOVER")
                self.assertEqual(daemon.log_storage, "disk")
                self.assertIn(os.path.join("sidecar_data", "serial-monitor", "monitor", "data", "logs"), daemon.log_file)
                self.assertIsNone(daemon._ram_lock_file)
                self.assertEqual(os.listdir(os.path.join(ram_plugin_root, ".locks")), [])

                with open(daemon.state_file, encoding="utf-8") as fh:
                    state_disk = json.load(fh)
                self.assertEqual(state_disk["log_storage"], "disk")
                self.assertEqual(state_disk["log_file"], daemon.log_file)

                ping_resp = ipc.send_ctrl_request(daemon.ctrl_host, daemon.ctrl_port, {"cmd": "ping"}, timeout=2.0)
                self.assertEqual(ping_resp["log_storage"], "disk")
                self.assertEqual(ping_resp["log_file"], daemon.log_file)

                sub_sock.settimeout(2.0)
                streamed = self._read_socket_until(sub_sock, "BOOT_LINE_AFTER_FAILOVER", existing=sub_buf, timeout=2.0)
                self.assertIn("RAMDisk log unavailable; failed over to disk log", streamed)
                self.assertLess(
                    streamed.index("RAMDisk log unavailable"),
                    streamed.index("BOOT_LINE_AFTER_FAILOVER"),
                )
            finally:
                sub_sock.close()

            with daemon._log_lock:
                if daemon._log_fh is not None:
                    daemon._log_fh.write("A" * 500 + "\n")
                    daemon._log_fh.flush()
            mock_ser = mock.Mock()
            mock_ser.read.return_value = b""
            with daemon._lock:
                prev_ser = daemon._ser
                daemon._ser = mock_ser
            if prev_ser is not None:
                with suppress(Exception):
                    prev_ser.close()

            orig_wait = daemon._reboot_done_evt.wait

            def _wait_and_rotate(timeout=None):
                ok = orig_wait(timeout=timeout)
                if ok:
                    with daemon._log_lock:
                        if daemon._log_fh is not None:
                            daemon._log_fh.close()
                        daemon._log_fh = open(daemon.log_file, "w", encoding="utf-8", buffering=1)
                        daemon._log_fh.write("POST_ROTATE_BOOT_OK\n")
                        daemon._log_fh.flush()
                return ok

            with mock.patch.object(daemon._reboot_done_evt, "wait", side_effect=_wait_and_rotate):
                rb = daemon._dispatch_short_cmd({"cmd": "reboot", "capture": 0.2})
            self.assertTrue(rb["ok"])
            self.assertEqual(rb["offset"], 0)
            self.assertIn("POST_ROTATE_BOOT_OK", rb["captured"])
        finally:
            with suppress(Exception):
                ipc.send_ctrl_request(daemon.ctrl_host, daemon.ctrl_port, {"cmd": "stop"}, timeout=2.0)
            daemon._stop_evt.set()
            daemon._wake_evt.set()
            t.join(timeout=3.0)
            srv.close()

    def test_cmd_mark_ping_reboot_log_lock_failover_consistency(self) -> None:
        self._write_crb_config(
            {"schemaVersion": 1, "state": "active", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}}
        )
        ram_drive = os.path.join(self.tmp_root, "ram_cmd_failover")
        ram_plugin_root = os.path.join(ram_drive, "plugins", "serial-monitor")
        ram_log = os.path.join(ram_plugin_root, "logs", "cmd_failover.log")
        os.makedirs(os.path.join(ram_plugin_root, "logs"), exist_ok=True)
        port_url = "rfc2217://127.0.0.1:44453?ign_set_control"

        # 1. _cmd_mark triggers _failover_to_disk_locked under _log_lock and returns updated disk log_file
        daemon_mark = daemon_mod.SerialBrokerDaemon(
            port_url,
            74880,
            ram_log,
            idle_timeout=30.0,
            log_storage="ramdisk",
            ram_plugin_root=ram_plugin_root,
            drive_root_fn=lambda _: ram_drive,
        )
        daemon_mark._log_fh = self._make_failing_log_fh()
        try:
            with (
                mock.patch.object(daemon_mark, "_broadcast_structured_state") as m_bcast,
                mock.patch.object(daemon_mod, "notify_cached_ram_build") as m_notify,
            ):
                mark_resp = daemon_mark._cmd_mark({"label": "failover-mark"})
            self.assertTrue(mark_resp["ok"])
            self.assertEqual(daemon_mark.log_storage, "disk")
            self.assertEqual(mark_resp["log_file"], daemon_mark.log_file)
            self.assertNotEqual(os.path.normcase(mark_resp["log_file"]), os.path.normcase(ram_log))
            self.assertGreater(mark_resp["offset"], 0)
            self.assertEqual(daemon_mark._marks["failover-mark"], mark_resp["offset"])
            m_bcast.assert_called_once()
            m_notify.assert_called_once()

            # 2. _cmd_ping acquires _log_lock before _lock and reports consistent failover state
            lock_order: list[str] = []
            orig_log_lock = daemon_mark._log_lock
            orig_lock = daemon_mark._lock

            class _OrderSpy:
                def __init__(self, real_lock, name):
                    self._real = real_lock
                    self._name = name

                def __enter__(self):
                    lock_order.append(self._name)
                    return self._real.__enter__()

                def __exit__(self, *args):
                    return self._real.__exit__(*args)

            daemon_mark._log_lock = _OrderSpy(orig_log_lock, "_log_lock")
            daemon_mark._lock = _OrderSpy(orig_lock, "_lock")
            try:
                ping_resp = daemon_mark._cmd_ping({})
            finally:
                daemon_mark._log_lock = orig_log_lock
                daemon_mark._lock = orig_lock
            self.assertEqual(lock_order, ["_log_lock", "_lock"])
            self.assertEqual(ping_resp["log_storage"], "disk")
            self.assertEqual(ping_resp["log_file"], daemon_mark.log_file)
        finally:
            if daemon_mark._log_fh is not None:
                daemon_mark._log_fh.close()

        # 3. _cmd_reboot handles RAMDisk failure during flush/tell under _log_lock and captures from new disk log
        daemon_rb = daemon_mod.SerialBrokerDaemon(
            port_url,
            74880,
            ram_log,
            idle_timeout=30.0,
            log_storage="ramdisk",
            ram_plugin_root=ram_plugin_root,
            drive_root_fn=lambda _: ram_drive,
        )
        daemon_rb._log_fh = self._make_failing_log_fh()
        try:
            def _write_disk_during_capture(_sec):
                with daemon_rb._log_lock:
                    daemon_rb._log_fh.write("DISK_REBOOT_LINE\n")
                    daemon_rb._log_fh.flush()

            with (
                mock.patch.object(daemon_rb._reboot_done_evt, "wait", return_value=True),
                mock.patch.object(daemon_mod.time, "sleep", side_effect=_write_disk_during_capture),
                mock.patch.object(daemon_mod, "notify_cached_ram_build") as m_rb_notify,
            ):
                rb_resp = daemon_rb._cmd_reboot({"capture": 0.1})
            self.assertTrue(rb_resp["ok"])
            self.assertEqual(daemon_rb.log_storage, "disk")
            self.assertIn("DISK_REBOOT_LINE", rb_resp["captured"])
            m_rb_notify.assert_called_once()
        finally:
            if daemon_rb._log_fh is not None:
                daemon_rb._log_fh.close()

    def test_sweep_dead_ram_locks_preserves_unparsed_and_uses_filename_fallback(self) -> None:
        locks_dir = os.path.join(self.tmp_root, "locks_sweep")
        os.makedirs(locks_dir, exist_ok=True)

        live_ft = win32_proc.get_process_start_filetime_utc(None)
        self.assertIsNotNone(live_ft)

        def _w(name: str, text: str, encoding: str = "utf-8") -> str:
            p = os.path.join(locks_dir, name)
            with open(p, "w", encoding=encoding) as fh:
                fh.write(text)
            return p

        p_helper_bad = _w("helper.json", "{not valid json")
        p_partial_bad = _w("partial.json", "")
        p_missing_ft = _w("no_ft.json", json.dumps({"pid": 999999}))
        p_missing_pid = _w("no_pid.json", json.dumps({"startFileTimeUtc": "111111"}))
        p_bool_pid = _w("bool_pid.json", json.dumps({"pid": True, "startFileTimeUtc": "111111"}))
        p_int_ft = _w("int_ft.json", json.dumps({"pid": 999999, "startFileTimeUtc": 111111}))
        p_non_dict = _w("list.json", "[1, 2, 3]")
        p_live_corrupt = _w(f"{os.getpid()}-{live_ft}-serial-broker-deadbeef.json", "{corrupt")
        p_live_bom = _w("live_bom.json", json.dumps({"pid": os.getpid(), "startFileTimeUtc": live_ft}), encoding="utf-8-sig")
        p_dead_corrupt = _w("999999-111111-serial-broker-cafebabe.json", "{corrupt")
        p_dead_missing = _w("999998-222222-serial-broker-feedface.json", json.dumps({"pid": True}))
        p_legacy_corrupt = _w("999999-111111.json", "{corrupt")
        p_dead_bom = _w("dead_bom.json", json.dumps({"pid": 999997, "startFileTimeUtc": "333333"}), encoding="utf-8-sig")
        p_tmp = _w("x.json.tmp.1", "temp")

        ramdisk.sweep_dead_ram_locks(locks_dir)

        for preserved in (
            p_helper_bad,
            p_partial_bad,
            p_missing_ft,
            p_missing_pid,
            p_bool_pid,
            p_int_ft,
            p_non_dict,
            p_live_corrupt,
            p_live_bom,
            p_legacy_corrupt,
            p_tmp,
        ):
            self.assertTrue(os.path.isfile(preserved), f"Expected preserved lock file: {preserved}")

        for pruned in (p_dead_corrupt, p_dead_missing, p_dead_bom):
            self.assertFalse(os.path.exists(pruned), f"Expected pruned dead lock file: {pruned}")

    def test_verify_ramdisk_still_eligible_no_c_bypass_and_utf8_sig(self) -> None:
        fake_drive = os.path.join(self.tmp_root, "fake_r")
        os.makedirs(fake_drive, exist_ok=True)
        c_plugin_root = os.path.join(fake_drive, "plugins", "serial-monitor")
        os.makedirs(c_plugin_root, exist_ok=True)

        self.assertFalse(ramdisk.verify_ramdisk_still_eligible(c_plugin_root))
        self.assertFalse(ramdisk.verify_ramdisk_still_eligible(c_plugin_root, drive_root_fn=lambda _: fake_drive))

        self._write_crb_config(
            {"schemaVersion": 1, "state": "active", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}},
            encoding="utf-8-sig",
        )
        self.assertFalse(ramdisk.verify_ramdisk_still_eligible(c_plugin_root))

        resolved = ramdisk.resolve_ramdisk_plugin_root(drive_root_fn=lambda _: fake_drive)
        self.assertEqual(resolved, c_plugin_root)
        self.assertTrue(ramdisk.verify_ramdisk_still_eligible(c_plugin_root, drive_root_fn=lambda _: fake_drive))

        self._write_crb_config(
            {"schemaVersion": 1, "state": "dormant", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}},
            encoding="utf-8-sig",
        )
        self.assertFalse(ramdisk.verify_ramdisk_still_eligible(c_plugin_root, drive_root_fn=lambda _: fake_drive))

        self._write_crb_config(
            {"schemaVersion": 1, "state": "active", "pendingJob": {"action": "rebuild"}, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}},
            encoding="utf-8-sig",
        )
        self.assertFalse(ramdisk.verify_ramdisk_still_eligible(c_plugin_root, drive_root_fn=lambda _: fake_drive))

    def test_remove_ram_lock_and_state_file_ownership_checks(self) -> None:
        locks_dir = os.path.join(self.tmp_root, "ram", "plugins", "serial-monitor", ".locks")
        os.makedirs(locks_dir, exist_ok=True)
        out_of_pattern = os.path.join(locks_dir, "helper.json")
        with open(out_of_pattern, "w", encoding="utf-8") as fh:
            json.dump({"pid": 1234, "startFileTimeUtc": "555555"}, fh)
        self.assertFalse(ramdisk.remove_ram_lock_if_owned(out_of_pattern, 1234, "555555"))
        self.assertTrue(os.path.isfile(out_of_pattern))

        legacy_path = os.path.join(self.tmp_root, "1234-555555.json")
        with open(legacy_path, "w", encoding="utf-8") as fh:
            json.dump({"pid": 1234, "startFileTimeUtc": "555555"}, fh)
        self.assertFalse(ramdisk.remove_ram_lock_if_owned(legacy_path, 1234, "555555"))
        self.assertTrue(os.path.isfile(legacy_path))

        legacy_in_locks = os.path.join(locks_dir, "1234-555555.json")
        with open(legacy_in_locks, "w", encoding="utf-8") as fh:
            json.dump({"pid": 1234, "startFileTimeUtc": "555555"}, fh)
        self.assertFalse(ramdisk.remove_ram_lock_if_owned(legacy_in_locks, 1234, "555555"))
        self.assertTrue(os.path.isfile(legacy_in_locks))

        matching_lock = os.path.join(locks_dir, "1234-555555-serial-broker-aabbccdd.json")
        self.assertFalse(ramdisk.remove_ram_lock_if_owned(matching_lock, 1234, "555555"))

        with open(matching_lock, "w", encoding="utf-8") as fh:
            json.dump({"pid": 9999, "startFileTimeUtc": "555555"}, fh)
        self.assertFalse(ramdisk.remove_ram_lock_if_owned(matching_lock, 1234, "555555"))
        self.assertTrue(os.path.isfile(matching_lock))

        with open(matching_lock, "w", encoding="utf-8") as fh:
            json.dump({"pid": 1234, "startFileTimeUtc": "666666"}, fh)
        self.assertFalse(ramdisk.remove_ram_lock_if_owned(matching_lock, 1234, "555555"))
        self.assertTrue(os.path.isfile(matching_lock))

        with open(matching_lock, "w", encoding="utf-8") as fh:
            json.dump({"pid": True, "startFileTimeUtc": "555555"}, fh)
        self.assertFalse(ramdisk.remove_ram_lock_if_owned(matching_lock, 1, "555555"))
        self.assertTrue(os.path.isfile(matching_lock))

        with open(matching_lock, "w", encoding="utf-8") as fh:
            fh.write("{corrupt")
        self.assertFalse(ramdisk.remove_ram_lock_if_owned(matching_lock, 1234, "666666"))
        self.assertTrue(os.path.isfile(matching_lock))
        self.assertTrue(ramdisk.remove_ram_lock_if_owned(matching_lock, 1234, "555555"))
        self.assertFalse(os.path.exists(matching_lock))

        with open(matching_lock, "w", encoding="utf-8") as fh:
            json.dump({"pid": 1234, "startFileTimeUtc": "555555"}, fh)
        self.assertTrue(ramdisk.remove_ram_lock_if_owned(matching_lock, 1234, "555555"))
        self.assertFalse(os.path.exists(matching_lock))

        key = paths.canonical_target_key("rfc2217://127.0.0.1:44100?ign_set_control")
        sf = paths.state_file_for_key(key)
        self.assertFalse(ipc.remove_state_file_if_owned(sf, 1234, "555555"))
        with open(sf, "w", encoding="utf-8") as fh:
            fh.write("{bad json")
        self.assertFalse(ipc.remove_state_file_if_owned(sf, 1234, "555555"))
        self.assertTrue(os.path.isfile(sf))

        with open(sf, "w", encoding="utf-8") as fh:
            json.dump({"pid": 1234, "startFileTimeUtc": "555555", "ctrl_host": "127.0.0.1", "ctrl_port": 12345}, fh)
        self.assertFalse(ipc.remove_state_file_if_owned(sf, 1234, "999999"))
        self.assertTrue(os.path.isfile(sf))
        self.assertFalse(ipc.remove_state_file_if_owned(sf, 4321, "555555"))
        self.assertTrue(os.path.isfile(sf))
        self.assertTrue(ipc.remove_state_file_if_owned(sf, 1234, "555555"))
        self.assertFalse(os.path.exists(sf))

        with open(sf, "w", encoding="utf-8") as fh:
            json.dump({"pid": 1234, "startFileTimeUtc": "555555"}, fh)
        orig_open = open

        def _perm_on_sf(path, *args, **kwargs):
            if os.path.normcase(os.path.abspath(str(path))) == os.path.normcase(os.path.abspath(sf)):
                raise PermissionError("sharing violation")
            return orig_open(path, *args, **kwargs)

        with mock.patch("builtins.open", side_effect=_perm_on_sf):
            self.assertEqual(ipc.list_active_monitors(cleanup_stale=True), [])
        self.assertTrue(os.path.isfile(sf), "Transient PermissionError must preserve mon_*.json")

        with open(sf, "w", encoding="utf-8") as fh:
            fh.write("{corrupt")
        self.assertEqual(ipc.list_active_monitors(cleanup_stale=True), [])
        self.assertFalse(os.path.exists(sf), "Corrupt JSON mon_*.json should be cleaned up")

    def test_tmp_cleanup_on_write_error(self) -> None:
        port_url = "rfc2217://127.0.0.1:44103?ign_set_control"
        disk_log = os.path.join(self.tmp_root, "tmp_cleanup.log")
        daemon = daemon_mod.SerialBrokerDaemon(port_url, 74880, disk_log)

        with mock.patch.object(daemon_mod.os, "replace", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                daemon._write_state_file()
        runtime_dir = os.path.dirname(daemon.state_file)
        leftover_state_tmps = [f for f in os.listdir(runtime_dir) if ".tmp." in f]
        self.assertEqual(leftover_state_tmps, [])

        ram_drive = os.path.join(self.tmp_root, "ram_tmp_err")
        ram_plugin_root = os.path.join(ram_drive, "plugins", "serial-monitor")
        ram_log = os.path.join(ram_plugin_root, "logs", "x.log")
        os.makedirs(os.path.join(ram_plugin_root, ".locks"), exist_ok=True)
        daemon_ram = daemon_mod.SerialBrokerDaemon(
            port_url,
            74880,
            ram_log,
            log_storage="ramdisk",
            ram_plugin_root=ram_plugin_root,
            drive_root_fn=lambda _: ram_drive,
        )
        try:
            with mock.patch.object(daemon_mod.os, "replace", side_effect=OSError("ramdisk IO error")):
                daemon_ram._open_initial_log_and_lock()
            self.assertEqual(daemon_ram.log_storage, "disk")
            locks_left = os.listdir(os.path.join(ram_plugin_root, ".locks"))
            self.assertEqual(locks_left, [])
        finally:
            if daemon_ram._log_fh is not None:
                daemon_ram._log_fh.close()
                daemon_ram._log_fh = None

    def test_structured_events_opt_in_protocol_and_clean_logs(self) -> None:
        srv = MockTcpSerialServer()
        self._write_crb_config({"schemaVersion": 1, "state": "active", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}})
        ram_drive = os.path.join(self.tmp_root, "ram_struct")
        ram_plugin_root = os.path.join(ram_drive, "plugins", "serial-monitor")
        ram_log = os.path.join(ram_plugin_root, "logs", "struct.log")
        os.makedirs(os.path.join(ram_plugin_root, "logs"), exist_ok=True)
        with open(ram_log, "w", encoding="utf-8") as fh:
            fh.write("[2026-01-01 00:00:00.000] hist-1\n[2026-01-01 00:00:00.001] hist-2\n")

        daemon = daemon_mod.SerialBrokerDaemon(
            srv.port_url,
            74880,
            ram_log,
            idle_timeout=30.0,
            log_storage="ramdisk",
            ram_plugin_root=ram_plugin_root,
            drive_root_fn=lambda _: ram_drive,
        )
        t = threading.Thread(target=daemon.run, daemon=True)
        t.start()
        sub_plain = None
        sub_struct = None
        try:
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline and not os.path.isfile(daemon.state_file):
                time.sleep(0.05)
            self.assertTrue(os.path.isfile(daemon.state_file), "Broker did not publish state file")

            streaming_reached = False
            while time.monotonic() < deadline:
                if daemon.ctrl_port:
                    with suppress(OSError):
                        ping = ipc.send_ctrl_request(daemon.ctrl_host, daemon.ctrl_port, {"cmd": "ping"}, timeout=1.0)
                        if ping.get("state") == "streaming":
                            streaming_reached = True
                            break
                time.sleep(0.05)
            self.assertTrue(streaming_reached, "Broker did not reach 'streaming' state")

            sub_plain = socket.create_connection((daemon.ctrl_host, daemon.ctrl_port), timeout=3.0)
            sub_plain.sendall(b'{"cmd":"subscribe","tail_lines":5,"client_pid":10,"label":"plain"}\n')
            sub_plain.settimeout(2.0)
            plain_ack, plain_buf = self._recv_json_line(sub_plain)
            self.assertTrue(plain_ack.get("ok"))

            sub_struct = socket.create_connection((daemon.ctrl_host, daemon.ctrl_port), timeout=3.0)
            sub_struct.sendall(b'{"cmd":"subscribe","tail_lines":5,"client_pid":11,"label":"struct","structured_events":true}\n')
            sub_struct.settimeout(2.0)

            struct_buf = self._read_socket_until(sub_struct, paths.BROKER_REPLAY_END_SENTINEL)
            self.assertIn("hist-1", struct_buf)
            self.assertIn(paths.BROKER_REPLAY_END_SENTINEL, struct_buf)

            attach_deadline = time.monotonic() + 2.0
            watcher_count = 0
            while time.monotonic() < attach_deadline:
                ping_sub = ipc.send_ctrl_request(daemon.ctrl_host, daemon.ctrl_port, {"cmd": "ping"}, timeout=1.0)
                watcher_count = ping_sub.get("watcher_count", 0)
                if watcher_count >= 2:
                    break
                time.sleep(0.02)
            self.assertGreaterEqual(watcher_count, 2, "Subscribers were not attached before state transitions")

            pause_resp = ipc.send_ctrl_request(daemon.ctrl_host, daemon.ctrl_port, {"cmd": "pause", "timeout": 10}, timeout=2.0)
            self.assertTrue(pause_resp.get("ok"), pause_resp)
            daemon._broadcast_structured_state()
            daemon._broadcast_structured_state()
            resume_resp = ipc.send_ctrl_request(daemon.ctrl_host, daemon.ctrl_port, {"cmd": "resume"}, timeout=2.0)
            self.assertTrue(resume_resp.get("ok"), resume_resp)

            resumed_streaming = False
            resume_deadline = time.monotonic() + 3.0
            while time.monotonic() < resume_deadline:
                ping_res = ipc.send_ctrl_request(daemon.ctrl_host, daemon.ctrl_port, {"cmd": "ping"}, timeout=1.0)
                if ping_res.get("state") == "streaming":
                    resumed_streaming = True
                    break
                time.sleep(0.05)
            self.assertTrue(resumed_streaming, "Broker did not transition back to 'streaming' after resume")

            broken_fh = self._make_failing_log_fh("RAMDisk gone")
            with daemon._log_lock:
                old_fh = daemon._log_fh
                daemon._log_fh = broken_fh
            if old_fh is not None:
                old_fh.close()
            daemon._emit_device_line("AFTER_FAILOVER_LINE")

            struct_buf = self._read_socket_until(sub_struct, "AFTER_FAILOVER_LINE", existing=struct_buf)
            struct_lines = struct_buf.splitlines()[1:]
            state_events = [
                json.loads(ln[len(paths.BROKER_STATE_PREFIX) : -len(" ===")])
                for ln in struct_lines
                if ln.startswith(paths.BROKER_STATE_PREFIX) and ln.endswith(" ===")
            ]
            states_seen = [ev["state"] for ev in state_events]
            self.assertIn("paused", states_seen)
            paused_idx = states_seen.index("paused")
            self.assertIn("streaming", states_seen[paused_idx + 1 :], f"Expected paused -> streaming in {states_seen}")
            self.assertTrue(any(ev["log_storage"] == "disk" for ev in state_events))
            for prev_ev, cur_ev in zip(state_events, state_events[1:], strict=False):
                self.assertNotEqual(prev_ev, cur_ev)

            plain_buf = self._read_socket_until(sub_plain, "AFTER_FAILOVER_LINE", existing=plain_buf)
            self.assertNotIn(paths.BROKER_REPLAY_END_SENTINEL, plain_buf)
            self.assertNotIn(paths.BROKER_STATE_PREFIX, plain_buf)

            with open(daemon.log_file, encoding="utf-8") as fh:
                disk_txt = fh.read()
            self.assertNotIn(paths.BROKER_REPLAY_END_SENTINEL, disk_txt)
            self.assertNotIn(paths.BROKER_STATE_PREFIX, disk_txt)
            self.assertIn("AFTER_FAILOVER_LINE", disk_txt)
        finally:
            if sub_plain is not None:
                sub_plain.close()
            if sub_struct is not None:
                sub_struct.close()
            with suppress(Exception):
                ipc.send_ctrl_request(daemon.ctrl_host, daemon.ctrl_port, {"cmd": "stop"}, timeout=2.0)
            daemon._stop_evt.set()
            daemon._wake_evt.set()
            t.join(timeout=3.0)
            srv.close()

    # ------------------------------------------------------------------
    # 6. Non-RAMDisk IPC, CLI & Structured Replay Tests
    # ------------------------------------------------------------------


class SerialMonitorIpcCliTests(_SerialMonitorTestBase):

    def test_state_file_removal_checks_start_filetime_utc(self) -> None:
        key = paths.canonical_target_key("rfc2217://127.0.0.1:43999?ign_set_control")
        state_path = paths.state_file_for_key(key)
        os.makedirs(os.path.dirname(state_path), exist_ok=True)

        with open(state_path, "w", encoding="utf-8") as fh:
            json.dump({"pid": 999999, "startFileTimeUtc": "222222222222222222", "target_key": key}, fh)
        res = ipc.stop_monitor_entry(
            {
                "pid": 999999,
                "startFileTimeUtc": "111111111111111111",
                "target_key": key,
                "state_file": state_path,
                "unresponsive": True,
            }
        )
        self.assertTrue(res)
        self.assertTrue(os.path.isfile(state_path), "stop_monitor_entry must preserve state_file on startFileTimeUtc mismatch")

        res2 = ipc.stop_monitor_entry(
            {
                "pid": 999999,
                "startFileTimeUtc": "222222222222222222",
                "target_key": key,
                "state_file": state_path,
                "unresponsive": True,
            }
        )
        self.assertTrue(res2)
        self.assertFalse(os.path.exists(state_path))

        log_path = os.path.join(self.tmp_root, "remove_state_test.log")
        daemon = daemon_mod.SerialBrokerDaemon("rfc2217://127.0.0.1:43999?ign_set_control", 74880, log_path)
        with open(daemon.state_file, "w", encoding="utf-8") as fh:
            json.dump({"pid": os.getpid(), "startFileTimeUtc": "999999999999999999", "target_key": key}, fh)
        daemon._remove_state_file()
        self.assertTrue(os.path.isfile(daemon.state_file), "_remove_state_file must preserve state_file on startFileTimeUtc mismatch")

        with open(daemon.state_file, "w", encoding="utf-8") as fh:
            json.dump({"pid": os.getpid(), "startFileTimeUtc": daemon._start_ft, "target_key": key}, fh)
        daemon._remove_state_file()
        self.assertFalse(os.path.exists(daemon.state_file))

    def test_cmd_reboot_fallback_respects_upload_lock(self) -> None:
        port_url = "rfc2217://127.0.0.1:59999?ign_set_control"
        key = paths.canonical_target_key(port_url)
        lock = ipc.FileLock(paths.upload_lock_file_for_key(key), timeout=5.0)
        lock.acquire()
        opened_calls = []
        try:
            with (
                mock.patch.object(cli, "resolve_running_monitor", side_effect=RuntimeError("no broker")),
                mock.patch.object(cli, "DEFAULT_PAUSE_TIMEOUT", 0.2),
                mock.patch.object(daemon_mod, "open_serial_passive", side_effect=lambda *a, **kw: opened_calls.append(a)),
            ):
                with self.assertRaises(TimeoutError):
                    cli.cmd_reboot(argparse.Namespace(port=port_url, capture=0.0))
            self.assertEqual(opened_calls, [], "cmd_reboot fallback must not open port while upload lock is held")
        finally:
            lock.release()

        mock_ser = mock.MagicMock()
        mock_ser.read.return_value = b""
        with (
            mock.patch.object(cli, "resolve_running_monitor", side_effect=RuntimeError("no broker")),
            mock.patch.object(daemon_mod, "open_serial_passive", return_value=mock_ser) as m_open,
        ):
            rc = cli.cmd_reboot(argparse.Namespace(port=port_url, capture=0.0))
        self.assertEqual(rc, 0)
        m_open.assert_called_once()
        mock_ser.close.assert_called_once()

    def test_cmd_tail_lines_zero_and_negative(self) -> None:
        port_url = "rfc2217://127.0.0.1:59998?ign_set_control"
        log_path = os.path.join(self.tmp_root, "tail_test.log")
        with open(log_path, "w", encoding="utf-8") as fh:
            fh.write("line1\nline2\nline3\nline4\nline5\n")
        fake_mon = {"log_file": log_path, "marks": {}, "last_mark_offset": 0}

        with mock.patch.object(cli, "resolve_running_monitor", return_value=fake_mon):
            out_buf = io.StringIO()
            with redirect_stdout(out_buf):
                rc0 = cli.cmd_tail(argparse.Namespace(port=port_url, lines=0, since_mark=None))
            self.assertEqual(rc0, 0)
            self.assertEqual(out_buf.getvalue(), "", "cmd_tail --lines 0 must output 0 lines")

            out_buf2 = io.StringIO()
            with redirect_stdout(out_buf2):
                rc2 = cli.cmd_tail(argparse.Namespace(port=port_url, lines=2, since_mark=None))
            self.assertEqual(rc2, 0)
            self.assertEqual(out_buf2.getvalue(), "line4\nline5\n")

            err_buf = io.StringIO()
            with redirect_stderr(err_buf):
                rc_neg = cli.cmd_tail(argparse.Namespace(port=port_url, lines=-1, since_mark=None))
            self.assertEqual(rc_neg, 1)

    def test_upload_port_lease_transient_permission_error_preserves_state(self) -> None:
        port_url = "rfc2217://127.0.0.1:44101?ign_set_control"
        key = paths.canonical_target_key(port_url)
        sf = paths.state_file_for_key(key)
        os.makedirs(os.path.dirname(sf), exist_ok=True)

        lease_missing = sm.UploadPortLease(port_url, reason="test").acquire()
        self.assertFalse(lease_missing.broker_active)
        lease_missing.release()

        with open(sf, "w", encoding="utf-8") as fh:
            json.dump({"pid": os.getpid(), "startFileTimeUtc": win32_proc.get_process_start_filetime_utc(None), "ctrl_host": "127.0.0.1", "ctrl_port": 1}, fh)

        orig_open = open
        attempts = 0

        def _fail_open(path, *args, **kwargs):
            nonlocal attempts
            if os.path.normcase(os.path.abspath(str(path))) == os.path.normcase(os.path.abspath(sf)):
                attempts += 1
                raise PermissionError("AV scan lock")
            return orig_open(path, *args, **kwargs)

        with mock.patch("builtins.open", side_effect=_fail_open):
            with self.assertRaises(RuntimeError):
                sm.UploadPortLease(port_url, reason="test").acquire()
        self.assertEqual(attempts, 4)
        self.assertTrue(os.path.isfile(sf), "mon_*.json must never be unlinked on transient PermissionError")

        ulock = ipc.FileLock(paths.upload_lock_file_for_key(key), timeout=0.2)
        ulock.acquire()
        ulock.release()

        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.settimeout(3.0)
        srv.bind(("127.0.0.1", 0))
        srv.listen(4)
        host, ctrl_port = srv.getsockname()

        def _serve_lease():
            try:
                conn, _ = srv.accept()
            except OSError:
                return
            try:
                conn.settimeout(3.0)
                conn.recv(4096)
                conn.sendall(b'{"ok":true,"state":"leased"}\n')
                conn.recv(4096)
                conn.sendall(b'{"ok":true}\n')
            except OSError:
                pass
            finally:
                with suppress(OSError):
                    conn.close()

        t = threading.Thread(target=_serve_lease, daemon=True)
        t.start()
        try:
            with open(sf, "w", encoding="utf-8") as fh:
                json.dump(
                    {
                        "pid": os.getpid(),
                        "startFileTimeUtc": win32_proc.get_process_start_filetime_utc(None),
                        "ctrl_host": host,
                        "ctrl_port": ctrl_port,
                    },
                    fh,
                )
            retry_calls = 0

            def _flaky_open(path, *args, **kwargs):
                nonlocal retry_calls
                if os.path.normcase(os.path.abspath(str(path))) == os.path.normcase(os.path.abspath(sf)):
                    retry_calls += 1
                    if retry_calls <= 2:
                        raise PermissionError("transient AV lock")
                return orig_open(path, *args, **kwargs)

            with mock.patch("builtins.open", side_effect=_flaky_open):
                lease = sm.UploadPortLease(port_url, reason="test").acquire()
            self.assertTrue(lease.broker_active)
            self.assertEqual(retry_calls, 3)
            lease.release(reset=False)
            t.join(timeout=2.0)
        finally:
            srv.close()

    def test_unresponsive_broker_fail_fast_ensure_watch_and_resolve(self) -> None:
        port_url = "rfc2217://127.0.0.1:44102?ign_set_control"
        key = paths.canonical_target_key(port_url)
        state_path = paths.state_file_for_key(key)
        proc, info = self._spawn_helper_with_socket("stall", state_path, key)
        os.makedirs(os.path.dirname(info["log_file"]), exist_ok=True)
        with open(info["log_file"], "w", encoding="utf-8") as fh:
            fh.write("tail-line-1\ntail-line-2\n")

        try:
            t_ipc = time.monotonic()
            with self.assertRaises(RuntimeError) as ctx:
                ipc.ensure_broker(port_url)
            self.assertIn("unresponsive", str(ctx.exception).lower())
            self.assertLess(time.monotonic() - t_ipc, 3.0)

            with self.assertRaises(RuntimeError) as ctx2:
                ipc.resolve_running_monitor(port_url)
            self.assertIn("unresponsive", str(ctx2.exception).lower())

            allowed = ipc.resolve_running_monitor(port_url, allow_unresponsive=True)
            self.assertTrue(allowed["unresponsive"])

            t0 = time.monotonic()
            watch_res = subprocess.run(  # noqa: S603
                [sys.executable, "-B", SERIAL_MONITOR_PATH, "watch", "--port", port_url],
                env=self._sub_env(),
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertNotEqual(watch_res.returncode, 0)
            self.assertIn("unresponsive", watch_res.stderr.lower())
            self.assertLess(time.monotonic() - t0, 7.5)

            ensure_res = subprocess.run(  # noqa: S603
                [sys.executable, "-B", SERIAL_MONITOR_PATH, "ensure", "--port", port_url],
                env=self._sub_env(),
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertNotEqual(ensure_res.returncode, 0)
            self.assertIn("unresponsive", ensure_res.stderr.lower())

            with mock.patch.object(daemon_mod, "open_serial_passive") as m_open:
                rc_rb = cli.cmd_reboot(argparse.Namespace(port=port_url, capture=0.0))
            self.assertEqual(rc_rb, 1)
            m_open.assert_not_called()

            buf = io.StringIO()
            with redirect_stdout(buf):
                rc_tail = cli.cmd_tail(argparse.Namespace(port=port_url, lines=1, since_mark=None))
            self.assertEqual(rc_tail, 0)
            self.assertEqual(buf.getvalue(), "tail-line-2\n")
        finally:
            was_running = proc.poll() is None
            stop_res = subprocess.run(  # noqa: S603
                [sys.executable, "-B", SERIAL_MONITOR_PATH, "stop", "--port", port_url],
                env=self._sub_env(),
                capture_output=True,
                text=True,
            )
            if was_running:
                self.assertEqual(stop_res.returncode, 0, msg=stop_res.stderr)
            proc.wait(timeout=3)

    def test_structured_events_state_change_during_replay(self) -> None:
        log_path = os.path.join(self.tmp_root, "replay_race.log")
        with open(log_path, "w", encoding="utf-8") as fh:
            fh.write("[2026-01-01 00:00:00.000] replay-line-1\n")
        daemon = daemon_mod.SerialBrokerDaemon("rfc2217://127.0.0.1:44109?ign_set_control", 74880, log_path)
        daemon._state = "streaming"

        s_client, s_server = socket.socketpair()
        s_client.settimeout(2.0)

        orig_send = daemon_mod.Subscriber.send_line

        def _mutate_during_replay(sub_self, line):
            ok = orig_send(sub_self, line)
            if "replay-line-1" in line:
                with daemon._lock:
                    daemon._state = "leased"
                    daemon._lease_holder = {"pid": 77, "reason": "esptool", "since": "now"}
            return ok

        def _run_sub():
            with mock.patch.object(daemon_mod.Subscriber, "send_line", autospec=True, side_effect=_mutate_during_replay):
                daemon._handle_subscribe(
                    s_server,
                    {"cmd": "subscribe", "tail_lines": 5, "client_pid": 99, "label": "race", "structured_events": True},
                )

        t = threading.Thread(target=_run_sub, daemon=True)
        t.start()
        try:
            buf = self._read_socket_until(s_client, paths.BROKER_STATE_PREFIX, timeout=2.0)
            state_pos = buf.find(paths.BROKER_STATE_PREFIX)
            if state_pos != -1:
                tail = self._read_socket_until(s_client, " ===\n", existing=buf[state_pos:], timeout=2.0)
                buf = buf[:state_pos] + tail
            lines = buf.splitlines()
            replay_idx = next(i for i, ln in enumerate(lines) if ln == paths.BROKER_REPLAY_END_SENTINEL)
            state_idx = next(i for i, ln in enumerate(lines) if ln.startswith(paths.BROKER_STATE_PREFIX))
            self.assertEqual(state_idx, replay_idx + 1)
            payload = json.loads(lines[state_idx][len(paths.BROKER_STATE_PREFIX) : -len(" ===")])
            self.assertEqual(payload["state"], "leased")
            self.assertEqual(payload["lease_holder"]["pid"], 77)
        finally:
            daemon._stop_evt.set()
            s_client.close()
            s_server.close()
            t.join(timeout=2.0)


if __name__ == "__main__":
    unittest.main()
