"""CLI subcommands and argument parser for serial_monitor (stdlib-only at module top level)."""

from __future__ import annotations

import argparse
import json
import os
import socket
import sys
import time
from collections import deque

from .ipc import (
    FileLock,
    enable_tcp_keepalive,
    ensure_broker,
    list_active_monitors,
    resolve_running_monitor,
    send_ctrl_request,
    stop_monitor_entry,
)
from .paths import (
    BROKER_STOP_SENTINEL,
    DEFAULT_BAUD,
    DEFAULT_IDLE_TIMEOUT,
    DEFAULT_PAUSE_TIMEOUT,
    canonical_target_key,
    now_ts,
    upload_lock_file_for_key,
)
from .win32_proc import probe_pid_json


def cmd_probe_pid(args: argparse.Namespace) -> int:
    print(json.dumps(probe_pid_json(args.pid)))
    return 0


def cmd_broker_internal(args: argparse.Namespace) -> int:
    from .daemon import SerialBrokerDaemon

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
    try:
        mon = ensure_broker(
            port_url=args.port,
            baud=args.baud,
            idle_timeout=args.idle_timeout,
            truncate=args.truncate,
        )
    except RuntimeError as exc:
        sys.stderr.write(f"{exc}\n")
        return 1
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
            try:
                mon = ensure_broker(
                    port_url=args.port,
                    baud=args.baud,
                    idle_timeout=args.idle_timeout,
                    truncate=(args.truncate and first_attach),
                )
            except RuntimeError as exc:
                sys.stderr.write(f"{exc}\n")
                return 1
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
                            sys.stdout.write(line + "\n")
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
    mon = resolve_running_monitor(args.port, allow_unresponsive=True)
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
        if offset < 0 or os.path.getsize(log_file) < offset:
            offset = 0
        with open(log_file, encoding="utf-8", errors="replace") as fh:
            fh.seek(offset)
            sys.stdout.write(fh.read())
        return 0

    if args.lines < 0:
        sys.stderr.write(f"Invalid --lines value '{args.lines}': must be >= 0.\n")
        return 1
    if args.lines == 0:
        return 0
    with open(log_file, encoding="utf-8", errors="replace") as fh:
        recent = deque(fh, maxlen=args.lines)
    for line in recent:
        sys.stdout.write(line)
    return 0


def cmd_reboot(args: argparse.Namespace) -> int:
    try:
        mon = resolve_running_monitor(args.port)
    except RuntimeError as exc:
        if "unresponsive" in str(exc).lower():
            sys.stderr.write(f"{exc}\n")
            return 1
        if not args.port:
            raise
        # No active broker; lazily import pyserial transport and serialize via upload_<hash>.lock
        from .daemon import open_serial_passive, pulse_rts_reset

        key = canonical_target_key(args.port)
        with FileLock(upload_lock_file_for_key(key), timeout=DEFAULT_PAUSE_TIMEOUT, poll_interval=0.1):
            ser = open_serial_passive(args.port, DEFAULT_BAUD)
            try:
                pulse_rts_reset(ser)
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

    mon = resolve_running_monitor(args.port, allow_unresponsive=True)
    if not stop_monitor_entry(mon):
        sys.stderr.write(f"Failed to stop broker on {mon['target_key']} (pid={mon['pid']}).\n")
        return 1
    print(f"Stopped broker on {mon['target_key']} (pid={mon['pid']}).")
    return 0


def build_parser() -> argparse.ArgumentParser:
    default_port = os.environ.get("AGY_SERIAL_PORT")
    parser = argparse.ArgumentParser(description="Cooperative multi-client RFC2217 / COM serial monitor broker for Antigravity.")
    sub = parser.add_subparsers(dest="subcmd", required=True)

    # Hidden stdlib-only PID probe used by the monitor sidecar
    p_probe = sub.add_parser("_probe-pid")
    p_probe.add_argument("pid")
    p_probe.set_defaults(func=cmd_probe_pid)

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


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except (RuntimeError, OSError) as exc:
        sys.stderr.write(f"{exc}\n")
        return 1
