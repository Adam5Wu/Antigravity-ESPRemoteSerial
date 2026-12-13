import http.server
import importlib.util
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TOOLS_DIR = os.path.join(REPO_ROOT, "tools")
SERIAL_MONITOR_PATH = os.path.join(TOOLS_DIR, "serial_monitor.py")
PIO_HELPER_PATH = os.path.join(TOOLS_DIR, "pio_hub4com_rfc2217.py")

if TOOLS_DIR not in sys.path:
    sys.path.insert(0, TOOLS_DIR)

import serial_monitor as sm  # noqa: E402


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
            except socket.timeout:
                continue
            except OSError:
                break

    def _accept_loop(self) -> None:
        self.sock.settimeout(0.1)
        while not self._stop.is_set():
            try:
                conn, _ = self.sock.accept()
            except socket.timeout:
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
    events: list[dict] = []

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


class SerialMonitorTestSuite(unittest.TestCase):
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
                try:
                    p.terminate()
                    p.wait(timeout=3)
                except Exception:
                    pass
        os.environ.clear()
        os.environ.update(self.orig_env)
        shutil.rmtree(self.tmp_root, ignore_errors=True)

    def _sub_env(self, **overrides: str) -> dict[str, str]:
        env = os.environ.copy()
        env["ANTIGRAVITY_APP_DATA_DIR"] = self.app_data
        env.pop("ANTIGRAVITY_EXECUTABLE_DATA_DIR", None)
        env.update(overrides)
        return env

    # ------------------------------------------------------------------
    # 1 & 2. Redirected-TEMP Split-Brain + Cross-Plugin Isolation
    # ------------------------------------------------------------------

    def test_cross_plugin_executable_data_dir_ignored_by_cli(self) -> None:
        other_dir = os.path.join(self.tmp_root, "other_plugin_exec_data")
        env = self._sub_env(ANTIGRAVITY_EXECUTABLE_DATA_DIR=other_dir)
        code = (
            "import sys; sys.path.insert(0, sys.argv[1]); import serial_monitor as sm; "
            "print(sm.resolve_data_dir()); print(sm.resolve_runtime_dir())"
        )
        res = subprocess.run(
            [sys.executable, "-c", code, TOOLS_DIR],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        lines = [ln.strip() for ln in res.stdout.strip().splitlines()]
        expected_data = os.path.join(self.app_data, "sidecar_data", "serial-monitor", "monitor", "data")
        self.assertEqual(os.path.normcase(lines[0]), os.path.normcase(expected_data))
        self.assertEqual(os.path.normcase(lines[1]), os.path.normcase(os.path.join(expected_data, "runtime")))
        self.assertFalse(os.path.exists(other_dir))

    def test_redirected_temp_split_brain_regression(self) -> None:
        srv = MockTcpSerialServer()
        temp_a = os.path.join(self.tmp_root, "tempA")
        temp_b = os.path.join(self.tmp_root, "tempB")
        os.makedirs(temp_a, exist_ok=True)
        os.makedirs(temp_b, exist_ok=True)
        try:
            env_a = self._sub_env(TEMP=temp_a, TMP=temp_a)
            ensure_res = subprocess.run(
                [sys.executable, SERIAL_MONITOR_PATH, "ensure", "--port", srv.port_url, "--idle-timeout", "30"],
                env=env_a,
                capture_output=True,
                text=True,
                check=True,
            )
            mon_a = json.loads(ensure_res.stdout)
            self.assertEqual(mon_a["log_storage"], "disk")
            self.assertTrue(mon_a.get("startFileTimeUtc", "").isdigit())

            # User-facing log overrides (--log / --mirror-log) must be rejected on watch and ensure
            for subcmd, extra_flag in (("watch", "--log"), ("watch", "--mirror-log"), ("ensure", "--log")):
                bad = subprocess.run(
                    [sys.executable, SERIAL_MONITOR_PATH, subcmd, "--port", srv.port_url, extra_flag, os.path.join(self.tmp_root, "x.log")],
                    env=env_a,
                    capture_output=True,
                    text=True,
                )
                self.assertNotEqual(bad.returncode, 0, f"{subcmd} {extra_flag} should be rejected")

            env_b = self._sub_env(TEMP=temp_b, TMP=temp_b)
            status_res = subprocess.run(
                [sys.executable, SERIAL_MONITOR_PATH, "status", "--port", srv.port_url],
                env=env_b,
                capture_output=True,
                text=True,
                check=True,
            )
            status_list = json.loads(status_res.stdout)
            self.assertEqual(len(status_list), 1)
            self.assertEqual(status_list[0]["pid"], mon_a["pid"])

            # Run UploadPortLease under TEMP=tempB and verify broker_active == True and shared upload_<hash>.lock
            lease_code = (
                "import json, sys; sys.path.insert(0, sys.argv[1]); import serial_monitor as sm; "
                "lease = sm.UploadPortLease(sys.argv[2], reason='esptool-test').acquire(); "
                "lock_path = sm.upload_lock_file_for_key(sm.canonical_target_key(sys.argv[2])); "
                "out = {'broker_active': lease.broker_active, 'lock_path': lock_path}; "
                "lease.release(reset=False); "
                "print(json.dumps(out))"
            )
            lease_res = subprocess.run(
                [sys.executable, "-c", lease_code, TOOLS_DIR, srv.port_url],
                env=env_b,
                capture_output=True,
                text=True,
                check=True,
            )
            lease_info = json.loads(lease_res.stdout.strip())
            self.assertTrue(lease_info["broker_active"])
            expected_lock = sm.upload_lock_file_for_key(sm.canonical_target_key(srv.port_url))
            self.assertEqual(os.path.normcase(lease_info["lock_path"]), os.path.normcase(expected_lock))
        finally:
            subprocess.run(
                [sys.executable, SERIAL_MONITOR_PATH, "stop", "--port", srv.port_url],
                env=self._sub_env(),
                capture_output=True,
                text=True,
            )
            srv.close()

    # ------------------------------------------------------------------
    # 3. Win32 Liveness, Fail-Fast Collision Guard, Unresponsive `stop`
    # ------------------------------------------------------------------

    def test_win32_start_filetime_and_zero_toctou_mismatch(self) -> None:
        my_ft = sm.get_process_start_filetime_utc(None)
        self.assertIsNotNone(my_ft)
        self.assertTrue(my_ft.isdigit())
        self.assertGreater(int(my_ft), 100_000_000_000_000_000)
        self.assertEqual(sm.get_process_start_filetime_utc(os.getpid()), my_ft)
        self.assertTrue(sm.is_verified_process_alive(os.getpid(), my_ft))
        self.assertFalse(sm.is_verified_process_alive(os.getpid(), "123456789012345678"))
        # Must NOT terminate when startFileTimeUtc mismatches
        self.assertFalse(sm.terminate_verified_process(os.getpid(), "123456789012345678", wait_sec=0.1))

    def test_missing_start_filetime_does_not_match_or_kill_unrelated_pid(self) -> None:
        victim = subprocess.Popen(
            [sys.executable, "-c", "import time; time.sleep(30)"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env=self._sub_env(),
        )
        self._procs.append(victim)
        self.assertIsNone(victim.poll())

        for empty_ft in (None, "", "   "):
            self.assertFalse(sm.is_verified_process_alive(victim.pid, empty_ft))
            self.assertFalse(sm.terminate_verified_process(victim.pid, empty_ft, wait_sec=0.1))
        self.assertIsNone(victim.poll(), "Unrelated victim process must stay alive")

        # Grab an unused port so ping fails cleanly
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as tmp_sock:
            tmp_sock.bind(("127.0.0.1", 0))
            dead_port = tmp_sock.getsockname()[1]

        port_url = "rfc2217://127.0.0.1:43219?ign_set_control"
        key = sm.canonical_target_key(port_url)
        state_path = sm.state_file_for_key(key)
        ram_lock = os.path.join(self.tmp_root, "legacy_ram.lock")
        os.makedirs(os.path.dirname(state_path), exist_ok=True)
        with open(ram_lock, "w", encoding="utf-8") as fh:
            fh.write("{}")

        # stop_monitor_entry with missing startFileTimeUtc cleans up state without killing victim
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

        self.assertTrue(sm.stop_monitor_entry({**mon_missing, "state_file": state_path, "unresponsive": True}))
        self.assertFalse(os.path.exists(state_path))
        self.assertFalse(os.path.exists(ram_lock))
        self.assertIsNone(victim.poll(), "stop_monitor_entry must not terminate unrelated PID when startFileTimeUtc is missing")

        # list_active_monitors with empty startFileTimeUtc cleans up stale entry instead of surfacing unresponsive
        with open(state_path, "w", encoding="utf-8") as fh:
            json.dump({**mon_missing, "startFileTimeUtc": ""}, fh)
        self.assertEqual(sm.list_active_monitors(cleanup_stale=True), [])
        self.assertFalse(os.path.exists(state_path))
        self.assertIsNone(victim.poll())

    def _spawn_helper_with_socket(self, mode: str, state_path: str, target_key: str, ram_lock: str | None = None):
        helper_path = os.path.join(self.tmp_root, f"helper_{mode}_{time.time_ns()}.py")
        helper_code = r"""
import json, os, socket, sys, time
sys.path.insert(0, sys.argv[1])
import serial_monitor as sm

mode, state_path, target_key = sys.argv[2], sys.argv[3], sys.argv[4]
ram_lock = sys.argv[5] if len(sys.argv) > 5 else ""
sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
sock.bind(("127.0.0.1", 0))
sock.listen(8)
host, port = sock.getsockname()
ft = sm.get_process_start_filetime_utc(None)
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

while True:
    conn, _ = sock.accept()
    if mode == "stall":
        time.sleep(20)
        conn.close()
    elif mode == "reject_lease":
        raw = conn.recv(4096).decode("utf-8", errors="replace").strip()
        req = json.loads(raw) if raw else {}
        if req.get("cmd") == "ping":
            conn.sendall(b'{"ok":true,"state":"streaming"}\n')
        elif req.get("cmd") == "lease_port":
            conn.sendall(b'{"ok":false,"error":"busy connecting"}\n')
        elif req.get("cmd") == "stop":
            conn.sendall(b'{"ok":true}\n')
            conn.close()
            break
        conn.close()
"""
        with open(helper_path, "w", encoding="utf-8") as fh:
            fh.write(helper_code)
        err_path = os.path.join(self.tmp_root, f"helper_{mode}.err")
        args = [sys.executable, "-u", helper_path, TOOLS_DIR, mode, state_path, target_key]
        if ram_lock:
            args.append(ram_lock)
        err_fh = open(err_path, "w", encoding="utf-8")
        try:
            proc = subprocess.Popen(
                args,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=err_fh,
                env=self._sub_env(),
            )
        finally:
            err_fh.close()
        self._procs.append(proc)
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            if os.path.isfile(state_path):
                try:
                    with open(state_path, "r", encoding="utf-8") as fh:
                        data = json.load(fh)
                    if data.get("ctrl_port"):
                        return proc, data
                except Exception:
                    pass
            if proc.poll() is not None:
                break
            time.sleep(0.05)
        err_txt = ""
        try:
            with open(err_path, "r", encoding="utf-8") as fh:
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

    def test_unresponsive_broker_preserved_failfast_esptool_and_verified_stop(self) -> None:
        port_url = "rfc2217://127.0.0.1:43210?ign_set_control"
        key = sm.canonical_target_key(port_url)
        state_path = sm.state_file_for_key(key)
        ram_lock = os.path.join(self.tmp_root, "fake_ram", "plugins", "serial-monitor", ".locks", "helper.json")

        proc, info = self._spawn_helper_with_socket("stall", state_path, key, ram_lock=ram_lock)
        monitors = sm.list_active_monitors(cleanup_stale=True)
        self.assertEqual(len(monitors), 1)
        self.assertEqual(monitors[0]["state"], "unresponsive")
        self.assertTrue(monitors[0]["unresponsive"])
        self.assertTrue(os.path.isfile(state_path), "mon_<hash>.json must be preserved for live unresponsive broker")

        # Fake esptool sentinel to prove esptool._main() is NEVER invoked
        sentinel = os.path.join(self.tmp_root, "esptool_called.txt")
        fake_esptool_py = self._make_fake_esptool("fake_esptool", sentinel)

        env = self._sub_env(ORIG_ESPTOOL_PATH=fake_esptool_py)
        res = subprocess.run(
            [sys.executable, PIO_HELPER_PATH, "--chip", "esp8266", "--port", port_url, "flash_id"],
            env=env,
            capture_output=True,
            text=True,
            timeout=15,
        )
        self.assertEqual(res.returncode, 2, msg=res.stderr)
        self.assertIn("Failed to acquire exclusive upload lease", res.stderr)
        self.assertFalse(os.path.exists(sentinel), "esptool._main() must never run when lease fails")

        # Verify upload_<hash>.lock was released on fail-fast exit
        ulock = sm.FileLock(sm.upload_lock_file_for_key(key), timeout=0.2)
        ulock.acquire()
        ulock.release()

        # Now test `serial_monitor.py stop --port ...` terminates the wedged helper & cleans up state + ram lock
        stop_res = subprocess.run(
            [sys.executable, SERIAL_MONITOR_PATH, "stop", "--port", port_url],
            env=self._sub_env(),
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertIn("Stopped broker", stop_res.stdout)
        proc.wait(timeout=3)
        self.assertFalse(os.path.exists(state_path))
        self.assertFalse(os.path.exists(ram_lock))

    def test_rejected_lease_port_and_broken_bundled_import_fail_fast(self) -> None:
        port_url = "rfc2217://127.0.0.1:43211?ign_set_control"
        key = sm.canonical_target_key(port_url)
        state_path = sm.state_file_for_key(key)
        proc, _ = self._spawn_helper_with_socket("reject_lease", state_path, key)

        sentinel = os.path.join(self.tmp_root, "esptool_called_reject.txt")
        fake_esptool_py = self._make_fake_esptool("fake_esptool_2", sentinel)

        env = self._sub_env(ORIG_ESPTOOL_PATH=fake_esptool_py)
        res = subprocess.run(
            [sys.executable, PIO_HELPER_PATH, "--chip", "esp8266", "--port", port_url, "flash_id"],
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(res.returncode, 2, msg=res.stderr)
        self.assertIn("busy connecting", res.stderr)
        self.assertFalse(os.path.exists(sentinel))
        subprocess.run([sys.executable, SERIAL_MONITOR_PATH, "stop", "--port", port_url], env=self._sub_env())
        proc.wait(timeout=3)

        # Broken bundled serial_monitor.py import must also exit 2
        broken_dir = os.path.join(self.tmp_root, "broken_tools")
        os.makedirs(broken_dir, exist_ok=True)
        shutil.copy2(PIO_HELPER_PATH, os.path.join(broken_dir, "pio_hub4com_rfc2217.py"))
        with open(os.path.join(broken_dir, "serial_monitor.py"), "w", encoding="utf-8") as fh:
            fh.write("raise RuntimeError('corrupted serial_monitor')\n")
        res2 = subprocess.run(
            [sys.executable, os.path.join(broken_dir, "pio_hub4com_rfc2217.py"), "--port", port_url, "flash_id"],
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
        key = sm.canonical_target_key(srv.port_url)
        lock = sm.FileLock(sm.upload_lock_file_for_key(key), timeout=5.0)
        lock.acquire()
        log_path = os.path.join(self.tmp_root, "mid_upload.log")
        proc = None
        try:
            proc = subprocess.Popen(
                [
                    sys.executable,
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

            # Wait for broker state file to appear
            deadline = time.monotonic() + 5.0
            mon = None
            while time.monotonic() < deadline:
                found = [m for m in sm.list_active_monitors(cleanup_stale=False) if m.get("target_key") == key]
                if found:
                    mon = found[0]
                    break
                time.sleep(0.05)
            self.assertIsNotNone(mon, "Broker should publish state while waiting passively on upload lock")
            self.assertEqual(mon["state"], "leased")
            self.assertEqual(mon["lease_holder"]["pid"], 0)
            time.sleep(0.35)
            self.assertEqual(srv.connect_count, 0, "Broker must not touch serial port while upload lock is held")

            # Release upload lock; broker should auto-connect within ~0.5s
            lock.release()
            deadline = time.monotonic() + 3.0
            connected_state = None
            while time.monotonic() < deadline:
                found = [m for m in sm.list_active_monitors(cleanup_stale=False) if m.get("target_key") == key]
                if found and found[0]["state"] == "streaming":
                    connected_state = found[0]["state"]
                    break
                time.sleep(0.05)
            self.assertEqual(connected_state, "streaming")
            self.assertGreaterEqual(srv.connect_count, 1)
        finally:
            lock.release()
            subprocess.run([sys.executable, SERIAL_MONITOR_PATH, "stop", "--port", srv.port_url], env=self._sub_env())
            if proc is not None:
                proc.wait(timeout=3)
            srv.close()

    def test_handle_lease_port_fails_when_connecting_timeout_expires(self) -> None:
        log_path = os.path.join(self.tmp_root, "connecting_busy.log")
        daemon = sm.SerialBrokerDaemon("rfc2217://127.0.0.1:44444?ign_set_control", 74880, log_path)
        daemon._state = "reconnecting"
        daemon._not_connecting_evt.clear()  # Simulate open_serial_passive() blocked

        s1, s2 = socket.socketpair()
        try:
            with mock.patch.object(daemon._not_connecting_evt, "wait", return_value=False):
                daemon._handle_lease_port(s1, {"cmd": "lease_port", "reason": "esptool", "pid": 999, "timeout": 10})
            resp = json.loads(s2.recv(4096).decode("utf-8").strip())
            self.assertFalse(resp["ok"])
            self.assertIn("busy establishing serial connection", resp["error"])
            self.assertEqual(daemon._state, "reconnecting")
            self.assertIsNone(daemon._lease_holder)
            self.assertEqual(daemon._paused_until, 0.0)
        finally:
            s1.close()
            s2.close()

    # ------------------------------------------------------------------
    # 5. RAMDisk Discovery Matrix, Lock Lifecycle, TOCTOU Rollback, Failover
    # ------------------------------------------------------------------

    def _write_crb_config(self, cfg: dict) -> None:
        crb_dir = os.path.join(self.app_data, "sidecar_data", "cached-ram-build", "manager", "data")
        os.makedirs(crb_dir, exist_ok=True)
        with open(os.path.join(crb_dir, "config.json"), "w", encoding="utf-8") as fh:
            json.dump(cfg, fh)

    def test_resolve_ramdisk_plugin_root_matrix(self) -> None:
        fake_drive = os.path.join(self.tmp_root, "fake_r_drive")
        os.makedirs(fake_drive, exist_ok=True)

        # Missing config.json
        self.assertIsNone(sm.resolve_ramdisk_plugin_root(drive_root_fn=lambda _: fake_drive))

        # Dormant
        self._write_crb_config({"state": "dormant", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}})
        self.assertIsNone(sm.resolve_ramdisk_plugin_root(drive_root_fn=lambda _: fake_drive))

        # pendingJob non-null
        self._write_crb_config({"state": "active", "pendingJob": {"action": "rebuild"}, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}})
        self.assertIsNone(sm.resolve_ramdisk_plugin_root(drive_root_fn=lambda _: fake_drive))

        # driveLetter == C (case-insensitive)
        self._write_crb_config({"state": "active", "pendingJob": None, "volume": {"driveLetter": "c"}, "build": {"rootSubfolder": ""}})
        self.assertIsNone(sm.resolve_ramdisk_plugin_root(drive_root_fn=lambda _: fake_drive))

        # Unmounted drive
        self._write_crb_config({"state": "active", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}})
        self.assertIsNone(sm.resolve_ramdisk_plugin_root(drive_root_fn=lambda _: os.path.join(self.tmp_root, "nonexistent")))

        # Malformed rootSubfolder cases
        for bad_sub in ["bad space", "../escape", "sub<1>", "CON", "com1", "a:b", "bad."]:
            self._write_crb_config({"state": "active", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": bad_sub}})
            self.assertIsNone(sm.resolve_ramdisk_plugin_root(drive_root_fn=lambda _: fake_drive), f"Should reject {bad_sub!r}")

        # Valid fresh RAMDisk with non-existent rootSubfolder yet
        self._write_crb_config({"state": "active", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": "fresh_sub/nested"}})
        resolved = sm.resolve_ramdisk_plugin_root(drive_root_fn=lambda _: fake_drive)
        expected = os.path.join(fake_drive, "fresh_sub", "nested", "plugins", "serial-monitor")
        self.assertEqual(resolved, expected)
        self.assertTrue(os.path.isdir(os.path.join(expected, "logs")))
        self.assertTrue(os.path.isdir(os.path.join(expected, ".locks")))

    def test_ramdisk_lock_lifecycle_and_proxy_free_ipc_notify(self) -> None:
        srv = MockTcpSerialServer()
        http_srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockNotifyHandler)
        http_srv.recorded = []
        http_port = http_srv.server_address[1]
        threading.Thread(target=http_srv.serve_forever, daemon=True).start()

        crb_dir = os.path.join(self.app_data, "sidecar_data", "cached-ram-build", "manager", "data")
        os.makedirs(crb_dir, exist_ok=True)
        with open(os.path.join(crb_dir, "runtime.json"), "w", encoding="utf-8") as fh:
            json.dump({"port": http_port, "token": "secret-tok-123"}, fh)
        self._write_crb_config({"state": "active", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}})

        ram_drive = os.path.join(self.tmp_root, "ram_root")
        ram_plugin_root = os.path.join(ram_drive, "plugins", "serial-monitor")
        locks_dir = os.path.join(ram_plugin_root, ".locks")
        os.makedirs(locks_dir, exist_ok=True)
        stale_lock = os.path.join(locks_dir, "999999-111111.json")
        with open(stale_lock, "w", encoding="utf-8") as fh:
            json.dump({"pid": 999999, "startFileTimeUtc": "111111"}, fh)
        ram_log = os.path.join(ram_plugin_root, "logs", "test.log")

        proc = None
        try:
            env = self._sub_env(HTTP_PROXY="http://127.0.0.1:9", HTTPS_PROXY="http://127.0.0.1:9")
            broker_code = (
                "import sys; sys.path.insert(0, sys.argv[1]); import serial_monitor as sm; "
                "sys.exit(sm.SerialBrokerDaemon(sys.argv[2], 74880, sys.argv[3], idle_timeout=30.0, "
                "log_storage='ramdisk', ram_plugin_root=sys.argv[4], drive_root_fn=lambda _: sys.argv[5]).run())"
            )
            proc = subprocess.Popen(
                [
                    sys.executable,
                    "-c",
                    broker_code,
                    TOOLS_DIR,
                    srv.port_url,
                    ram_log,
                    ram_plugin_root,
                    ram_drive,
                ],
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            self._procs.append(proc)

            key = sm.canonical_target_key(srv.port_url)
            deadline = time.monotonic() + 5.0
            mon = None
            while time.monotonic() < deadline:
                found = [m for m in sm.list_active_monitors(cleanup_stale=False) if m.get("target_key") == key]
                if found:
                    mon = found[0]
                    break
                time.sleep(0.05)
            self.assertIsNotNone(mon)
            self.assertEqual(mon["log_storage"], "ramdisk")
            self.assertEqual(os.path.normcase(mon["log_file"]), os.path.normcase(ram_log))
            self.assertFalse(os.path.exists(stale_lock), "Dead RAMDisk lock should be swept")

            expected_ft = sm.get_process_start_filetime_utc(mon["pid"])
            lock_files = os.listdir(locks_dir)
            self.assertEqual(lock_files, [f"{mon['pid']}-{expected_ft}.json"])
            with open(os.path.join(locks_dir, lock_files[0]), "r", encoding="utf-8") as fh:
                lock_obj = json.load(fh)
            self.assertEqual(lock_obj["pid"], mon["pid"])
            self.assertIsInstance(lock_obj["startFileTimeUtc"], str)
            self.assertEqual(lock_obj["startFileTimeUtc"], expected_ft)
            self.assertEqual(lock_obj["plugin"], "serial-monitor")
            self.assertEqual(lock_obj["kind"], "serial-broker")
            self.assertEqual(lock_obj["reason"], key)

            # Verify subscribe ack includes log_file and log_storage
            with socket.create_connection((mon["ctrl_host"], int(mon["ctrl_port"])), timeout=3.0) as s:
                s.sendall(b'{"cmd":"subscribe","tail_lines":0,"client_pid":1,"label":"test"}\n')
                ack = json.loads(s.recv(4096).decode("utf-8").splitlines()[0])
                self.assertEqual(ack["log_storage"], "ramdisk")
                self.assertEqual(os.path.normcase(ack["log_file"]), os.path.normcase(ram_log))

            # Wait briefly for async /ipc/notify on start
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline and len(http_srv.recorded) < 1:
                time.sleep(0.05)
            self.assertGreaterEqual(len(http_srv.recorded), 1)
            self.assertEqual(http_srv.recorded[0]["auth"], "Bearer secret-tok-123")
            self.assertEqual(http_srv.recorded[0]["body"], {"event": "plugin-lock-change", "plugin": "serial-monitor"})

            # Clean stop -> lock removed after log handle closed + second /ipc/notify sent
            subprocess.run([sys.executable, SERIAL_MONITOR_PATH, "stop", "--port", srv.port_url], env=env, check=True, capture_output=True)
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
        # Simulate pendingJob appearing before _broker finishes opening RAMDisk handle
        self._write_crb_config(
            {"state": "active", "pendingJob": {"action": "rebuild"}, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}}
        )
        ram_plugin_root = os.path.join(self.tmp_root, "ram_race", "plugins", "serial-monitor")
        ram_log = os.path.join(ram_plugin_root, "logs", "race.log")

        proc = None
        try:
            proc = subprocess.Popen(
                [
                    sys.executable,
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

            key = sm.canonical_target_key(srv.port_url)
            deadline = time.monotonic() + 5.0
            mon = None
            while time.monotonic() < deadline:
                found = [m for m in sm.list_active_monitors(cleanup_stale=False) if m.get("target_key") == key]
                if found:
                    mon = found[0]
                    break
                time.sleep(0.05)
            self.assertIsNotNone(mon)
            self.assertEqual(mon["log_storage"], "disk")
            self.assertFalse(os.path.exists(ram_log), "Must never open RAMDisk log handle on pendingJob rollback")
            self.assertEqual(os.listdir(os.path.join(ram_plugin_root, ".locks")), [])
            self.assertTrue(os.path.isfile(mon["log_file"]))
        finally:
            subprocess.run([sys.executable, SERIAL_MONITOR_PATH, "stop", "--port", srv.port_url], env=self._sub_env(), capture_output=True)
            if proc is not None:
                proc.wait(timeout=3)
            srv.close()

    def test_runtime_disk_failover_and_reboot_capture(self) -> None:
        srv = MockTcpSerialServer()
        self._write_crb_config({"state": "active", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}})
        ram_drive = os.path.join(self.tmp_root, "ram_failover")
        ram_plugin_root = os.path.join(ram_drive, "plugins", "serial-monitor")
        ram_log = os.path.join(ram_plugin_root, "logs", "failover.log")
        os.makedirs(os.path.join(ram_plugin_root, "logs"), exist_ok=True)

        daemon = sm.SerialBrokerDaemon(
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

            # Subscribe a watcher to observe failover notice live
            sub_sock = socket.create_connection((daemon.ctrl_host, daemon.ctrl_port), timeout=3.0)
            sub_sock.sendall(b'{"cmd":"subscribe","tail_lines":0,"client_pid":1,"label":"failover-watch"}\n')
            ack_raw = sub_sock.recv(4096).decode("utf-8")
            ack = json.loads(ack_raw.splitlines()[0])
            self.assertEqual(ack["log_storage"], "ramdisk")

            # Inject a failing handle on _log_fh to simulate RAMDisk loss during write
            broken_fh = mock.Mock()
            broken_fh.tell.side_effect = OSError("RAMDisk dismounted")
            broken_fh.write.side_effect = OSError("RAMDisk dismounted")
            broken_fh.flush.side_effect = OSError("RAMDisk dismounted")
            old_fh = daemon._log_fh
            with daemon._log_lock:
                daemon._log_fh = broken_fh
            old_fh.close()

            daemon._emit_device_line("BOOT_LINE_AFTER_FAILOVER")
            self.assertEqual(daemon.log_storage, "disk")
            self.assertIn(os.path.join("sidecar_data", "serial-monitor", "monitor", "data", "logs"), daemon.log_file)
            self.assertIsNone(daemon._ram_lock_file)
            self.assertEqual(os.listdir(os.path.join(ram_plugin_root, ".locks")), [])

            with open(daemon.state_file, "r", encoding="utf-8") as fh:
                state_disk = json.load(fh)
            self.assertEqual(state_disk["log_storage"], "disk")
            self.assertEqual(state_disk["log_file"], daemon.log_file)

            ping_resp = sm.send_ctrl_request(daemon.ctrl_host, daemon.ctrl_port, {"cmd": "ping"}, timeout=2.0)
            self.assertEqual(ping_resp["log_storage"], "disk")
            self.assertEqual(ping_resp["log_file"], daemon.log_file)

            sub_sock.settimeout(2.0)
            streamed = ""
            while "BOOT_LINE_AFTER_FAILOVER" not in streamed:
                streamed += sub_sock.recv(4096).decode("utf-8")
            self.assertIn("RAMDisk log unavailable; failed over to disk log", streamed)
            self.assertLess(
                streamed.index("RAMDisk log unavailable"),
                streamed.index("BOOT_LINE_AFTER_FAILOVER"),
            )
            sub_sock.close()

            # Test reboot --capture offset clamping when log rotates/shrinks mid-capture
            with daemon._log_lock:
                daemon._log_fh.write("A" * 500 + "\n")
                daemon._log_fh.flush()
            daemon._ser = mock.Mock()  # Allow RTS pulse on mock serial

            def _rotate_during_sleep(_sec):
                with daemon._log_lock:
                    daemon._log_fh.close()
                    daemon._log_fh = open(daemon.log_file, "w", encoding="utf-8", buffering=1)
                    daemon._log_fh.write("POST_ROTATE_BOOT_OK\n")
                    daemon._log_fh.flush()

            with mock.patch.object(sm.time, "sleep", side_effect=_rotate_during_sleep):
                rb = daemon._dispatch_short_cmd({"cmd": "reboot", "capture": 0.2})
            self.assertTrue(rb["ok"])
            self.assertEqual(rb["offset"], 0)
            self.assertIn("POST_ROTATE_BOOT_OK", rb["captured"])
        finally:
            try:
                sm.send_ctrl_request(daemon.ctrl_host, daemon.ctrl_port, {"cmd": "stop"}, timeout=2.0)
            except Exception:
                pass
            t.join(timeout=3.0)
            srv.close()

    def test_sweep_dead_ram_locks_preserves_unparsed_and_uses_filename_fallback(self) -> None:
        locks_dir = os.path.join(self.tmp_root, "locks_sweep")
        os.makedirs(locks_dir, exist_ok=True)

        live_ft = sm.get_process_start_filetime_utc(None)
        self.assertIsNotNone(live_ft)

        def _w(name: str, text: str, encoding: str = "utf-8") -> str:
            p = os.path.join(locks_dir, name)
            with open(p, "w", encoding=encoding) as fh:
                fh.write(text)
            return p

        # (a) Corrupt/unreadable JSON with non-matching filename -> preserved
        p_helper_bad = _w("helper.json", "{not valid json")
        p_partial_bad = _w("partial.json", "")

        # (b) Valid JSON with missing fields or invalid types and non-matching filename -> preserved
        p_missing_ft = _w("no_ft.json", json.dumps({"pid": 999999}))
        p_missing_pid = _w("no_pid.json", json.dumps({"startFileTimeUtc": "111111"}))
        p_bool_pid = _w("bool_pid.json", json.dumps({"pid": True, "startFileTimeUtc": "111111"}))
        p_int_ft = _w("int_ft.json", json.dumps({"pid": 999999, "startFileTimeUtc": 111111}))
        p_non_dict = _w("list.json", "[1, 2, 3]")

        # (c) Live <pid>-<ft>.json with corrupt JSON (or UTF-8 BOM valid JSON) -> preserved via filename fallback / BOM
        p_live_corrupt = _w(f"{os.getpid()}-{live_ft}.json", "{corrupt")
        p_live_bom = _w("live_bom.json", json.dumps({"pid": os.getpid(), "startFileTimeUtc": live_ft}), encoding="utf-8-sig")

        # (d) Dead 999999-111111.json (corrupt JSON) and 999998-222222.json (missing field) -> pruned via filename fallback
        p_dead_corrupt = _w("999999-111111.json", "{corrupt")
        p_dead_missing = _w("999998-222222.json", json.dumps({"pid": True}))
        p_dead_bom = _w("dead_bom.json", json.dumps({"pid": 999997, "startFileTimeUtc": "333333"}), encoding="utf-8-sig")

        # (e) Non-.json temp file -> preserved
        p_tmp = _w("x.json.tmp.1", "temp")

        sm.SerialBrokerDaemon._sweep_dead_ram_locks(locks_dir)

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

        # Missing config.json -> must return False even for C:\ paths (no C: bypass)
        self.assertFalse(sm._verify_ramdisk_still_eligible(c_plugin_root))
        self.assertFalse(sm._verify_ramdisk_still_eligible(c_plugin_root, drive_root_fn=lambda _: fake_drive))

        # Valid config.json with UTF-8 BOM and driveLetter "R"
        crb_dir = os.path.join(self.app_data, "sidecar_data", "cached-ram-build", "manager", "data")
        os.makedirs(crb_dir, exist_ok=True)
        crb_cfg_path = os.path.join(crb_dir, "config.json")
        with open(crb_cfg_path, "w", encoding="utf-8-sig") as fh:
            json.dump({"state": "active", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}}, fh)

        # Default drive_root_fn resolves R:\ -> mismatch with C:\ path must return False
        self.assertFalse(sm._verify_ramdisk_still_eligible(c_plugin_root))

        # Matching drive_root_fn accepts UTF-8 BOM config.json
        resolved = sm.resolve_ramdisk_plugin_root(drive_root_fn=lambda _: fake_drive)
        self.assertEqual(resolved, c_plugin_root)
        self.assertTrue(sm._verify_ramdisk_still_eligible(c_plugin_root, drive_root_fn=lambda _: fake_drive))

        # Non-active state or pendingJob != None rejects even with matching drive_root_fn
        with open(crb_cfg_path, "w", encoding="utf-8-sig") as fh:
            json.dump({"state": "dormant", "pendingJob": None, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}}, fh)
        self.assertFalse(sm._verify_ramdisk_still_eligible(c_plugin_root, drive_root_fn=lambda _: fake_drive))

        with open(crb_cfg_path, "w", encoding="utf-8-sig") as fh:
            json.dump({"state": "active", "pendingJob": {"action": "rebuild"}, "volume": {"driveLetter": "R"}, "build": {"rootSubfolder": ""}}, fh)
        self.assertFalse(sm._verify_ramdisk_still_eligible(c_plugin_root, drive_root_fn=lambda _: fake_drive))

    def test_state_file_removal_checks_start_filetime_utc(self) -> None:
        key = sm.canonical_target_key("rfc2217://127.0.0.1:43999?ign_set_control")
        state_path = sm.state_file_for_key(key)
        os.makedirs(os.path.dirname(state_path), exist_ok=True)

        # 1. stop_monitor_entry must NOT unlink state_file if PID matches but startFileTimeUtc differs
        with open(state_path, "w", encoding="utf-8") as fh:
            json.dump({"pid": 999999, "startFileTimeUtc": "222222222222222222", "target_key": key}, fh)
        res = sm.stop_monitor_entry(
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

        # Matching pid AND startFileTimeUtc -> removed
        res2 = sm.stop_monitor_entry(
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

        # 2. SerialBrokerDaemon._remove_state_file must NOT unlink if startFileTimeUtc differs
        log_path = os.path.join(self.tmp_root, "remove_state_test.log")
        daemon = sm.SerialBrokerDaemon("rfc2217://127.0.0.1:43999?ign_set_control", 74880, log_path)
        with open(daemon.state_file, "w", encoding="utf-8") as fh:
            json.dump({"pid": os.getpid(), "startFileTimeUtc": "999999999999999999", "target_key": key}, fh)
        daemon._remove_state_file()
        self.assertTrue(os.path.isfile(daemon.state_file), "_remove_state_file must preserve state_file on startFileTimeUtc mismatch")

        # Matching pid AND startFileTimeUtc -> removed
        with open(daemon.state_file, "w", encoding="utf-8") as fh:
            json.dump({"pid": os.getpid(), "startFileTimeUtc": daemon._start_ft, "target_key": key}, fh)
        daemon._remove_state_file()
        self.assertFalse(os.path.exists(daemon.state_file))

    def test_cmd_reboot_fallback_respects_upload_lock(self) -> None:
        port_url = "rfc2217://127.0.0.1:59999?ign_set_control"
        key = sm.canonical_target_key(port_url)
        lock = sm.FileLock(sm.upload_lock_file_for_key(key), timeout=5.0)
        lock.acquire()
        opened_calls = []
        try:
            with (
                mock.patch.object(sm, "resolve_running_monitor", side_effect=RuntimeError("no broker")),
                mock.patch.object(sm, "DEFAULT_PAUSE_TIMEOUT", 0.2),
                mock.patch.object(sm, "open_serial_passive", side_effect=lambda *a, **kw: opened_calls.append(a)),
            ):
                with self.assertRaises(TimeoutError):
                    sm.cmd_reboot(sm.argparse.Namespace(port=port_url, capture=0.0))
            self.assertEqual(opened_calls, [], "cmd_reboot fallback must not open port while upload lock is held")
        finally:
            lock.release()

        # Once upload lock is released, cmd_reboot acquires lock and opens serial port
        mock_ser = mock.MagicMock()
        mock_ser.read.return_value = b""
        with (
            mock.patch.object(sm, "resolve_running_monitor", side_effect=RuntimeError("no broker")),
            mock.patch.object(sm, "open_serial_passive", return_value=mock_ser) as m_open,
        ):
            rc = sm.cmd_reboot(sm.argparse.Namespace(port=port_url, capture=0.0))
        self.assertEqual(rc, 0)
        m_open.assert_called_once()
        mock_ser.close.assert_called_once()

    def test_cmd_tail_lines_zero_and_negative(self) -> None:
        port_url = "rfc2217://127.0.0.1:59998?ign_set_control"
        log_path = os.path.join(self.tmp_root, "tail_test.log")
        with open(log_path, "w", encoding="utf-8") as fh:
            fh.write("line1\nline2\nline3\nline4\nline5\n")
        fake_mon = {"log_file": log_path, "marks": {}, "last_mark_offset": 0}

        import io
        from contextlib import redirect_stderr, redirect_stdout

        with mock.patch.object(sm, "resolve_running_monitor", return_value=fake_mon):
            out_buf = io.StringIO()
            with redirect_stdout(out_buf):
                rc0 = sm.cmd_tail(sm.argparse.Namespace(port=port_url, lines=0, since_mark=None))
            self.assertEqual(rc0, 0)
            self.assertEqual(out_buf.getvalue(), "", "cmd_tail --lines 0 must output 0 lines")

            out_buf2 = io.StringIO()
            with redirect_stdout(out_buf2):
                rc2 = sm.cmd_tail(sm.argparse.Namespace(port=port_url, lines=2, since_mark=None))
            self.assertEqual(rc2, 0)
            self.assertEqual(out_buf2.getvalue(), "line4\nline5\n")

            err_buf = io.StringIO()
            with redirect_stderr(err_buf):
                rc_neg = sm.cmd_tail(sm.argparse.Namespace(port=port_url, lines=-1, since_mark=None))
            self.assertEqual(rc_neg, 1)


if __name__ == "__main__":
    unittest.main()
