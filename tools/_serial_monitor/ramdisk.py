"""Cached-RAM-Build RAMDisk discovery, lock ownership checks, sweeping, and IPC notification."""

from __future__ import annotations

import http.client
import json
import os
import re
import threading
from contextlib import suppress

from .paths import (
    default_log_file_for_key,
    ensure_shared_py_on_path,
    log_filename_for_key,
    normalize_start_ft,
)

ensure_shared_py_on_path()

from antigravity_common.data_dir import (  # noqa: E402
    read_crb_ram_root,
    resolve_crb_data_dir,
)

from .win32_proc import _parse_valid_pid, is_verified_process_alive  # noqa: E402

# SYNC-INVARIANT [SYNC-CRB-ESPRS-LOCKS]: Mirror of Antigravity-CachedRAMBuild/sidecars/manager/locks.mjs & Antigravity-PluginCommon/ps/TestRamScratch.ps1. Keep lock filename & schema in sync.
RAM_LOCK_PATH_RE = re.compile(
    r"[\\/]plugins[\\/]serial-monitor[\\/]\.locks[\\/](\d+)-(\d+)-serial-broker-[0-9a-f]{8}\.json$",
    re.IGNORECASE | re.ASCII,
)
# END SYNC-INVARIANT [SYNC-CRB-ESPRS-LOCKS]


def _default_drive_root(letter: str) -> str:
    return f"{letter.upper()}:\\"


def _load_valid_crb_plugin_root(drive_root_fn=None) -> str | None:
    eff_drive_root_fn = _default_drive_root if drive_root_fn is None else drive_root_fn

    def _checked_drive_root(letter: str) -> str:
        drive_root = eff_drive_root_fn(letter)
        if not drive_root or not os.path.isdir(drive_root):
            raise FileNotFoundError(f"Drive root unavailable: {drive_root!r}")
        return drive_root

    ram_root = read_crb_ram_root(drive_root_fn=_checked_drive_root)
    if ram_root is None:
        return None
    return os.path.join(str(ram_root), "plugins", "serial-monitor")


def resolve_ramdisk_plugin_root(drive_root_fn=None) -> str | None:
    plugin_root = _load_valid_crb_plugin_root(drive_root_fn=drive_root_fn)
    if not plugin_root:
        return None
    try:
        os.makedirs(os.path.join(plugin_root, "logs"), exist_ok=True)
        os.makedirs(os.path.join(plugin_root, ".locks"), exist_ok=True)
    except OSError:
        return None
    return plugin_root


def verify_ramdisk_still_eligible(ram_plugin_root: str, drive_root_fn=None) -> bool:
    expected_plugin_root = _load_valid_crb_plugin_root(drive_root_fn=drive_root_fn)
    if not expected_plugin_root:
        return False
    return os.path.normcase(os.path.abspath(expected_plugin_root)) == os.path.normcase(
        os.path.abspath(ram_plugin_root)
    )


def resolve_default_log_target(target_key: str) -> tuple[str, str, str | None]:
    filename = log_filename_for_key(target_key)
    plugin_root = resolve_ramdisk_plugin_root()
    if plugin_root:
        return os.path.join(plugin_root, "logs", filename), "ramdisk", plugin_root
    return default_log_file_for_key(target_key), "disk", None


def remove_ram_lock_if_owned(lock_path: str | None, expected_pid: object, expected_start_ft: object) -> bool:
    if not isinstance(lock_path, str) or not lock_path:
        return False
    m = RAM_LOCK_PATH_RE.search(lock_path)
    if not m:
        return False
    exp_pid = _parse_valid_pid(expected_pid)
    if exp_pid is None:
        return False
    exp_ft = normalize_start_ft(expected_start_ft)

    try:
        with open(lock_path, encoding="utf-8-sig") as fh:
            cur = json.load(fh)
    except FileNotFoundError:
        return False
    except (json.JSONDecodeError, ValueError):
        fname_pid = _parse_valid_pid(m.group(1))
        fname_ft = normalize_start_ft(m.group(2))
        if fname_pid == exp_pid and exp_ft and fname_ft == exp_ft:
            try:
                os.remove(lock_path)
                return True
            except OSError:
                return False
        return False
    except OSError:
        return False

    if (
        isinstance(cur, dict)
        and _parse_valid_pid(cur.get("pid")) == exp_pid
        and normalize_start_ft(cur.get("startFileTimeUtc")) == exp_ft
    ):
        try:
            os.remove(lock_path)
            return True
        except OSError:
            return False
    return False


def sweep_dead_ram_locks(locks_dir: str) -> None:
    if not os.path.isdir(locks_dir):
        return
    for fname in sorted(os.listdir(locks_dir)):
        if not fname.endswith(".json"):
            continue
        fpath = os.path.join(locks_dir, fname)
        pid: int | None = None
        start_ft: str | None = None
        with suppress(Exception):
            with open(fpath, encoding="utf-8-sig") as fh:
                obj = json.load(fh)
            if isinstance(obj, dict):
                raw_pid = _parse_valid_pid(obj.get("pid"))
                raw_ft = obj.get("startFileTimeUtc")
                if raw_pid is not None:
                    pid = raw_pid
                if isinstance(raw_ft, str) and re.fullmatch(r"[0-9]+", raw_ft):
                    start_ft = raw_ft
        if pid is None or start_ft is None:
            # SYNC-INVARIANT [SYNC-CRB-ESPRS-LOCKS]: Mirror of Antigravity-CachedRAMBuild/sidecars/manager/locks.mjs & Antigravity-PluginCommon/ps/TestRamScratch.ps1. Keep lock filename & schema in sync.
            m = re.fullmatch(
                r"(\d+)-(\d+)-serial-broker-[0-9a-f]{8}\.json$",
                fname,
                re.IGNORECASE | re.ASCII,
            )
            # END SYNC-INVARIANT [SYNC-CRB-ESPRS-LOCKS]
            if m:
                cand_pid = _parse_valid_pid(m.group(1))
                if cand_pid is not None:
                    pid = cand_pid
                    start_ft = m.group(2)
        if pid is None or start_ft is None:
            continue
        if not is_verified_process_alive(pid, start_ft):
            with suppress(OSError):
                os.remove(fpath)


def notify_cached_ram_build(async_fire: bool = True) -> None:
    runtime_path = str(resolve_crb_data_dir() / "runtime.json")

    def _send() -> None:
        with suppress(Exception):
            if not os.path.isfile(runtime_path):
                return
            with open(runtime_path, encoding="utf-8-sig") as fh:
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

    if async_fire:
        threading.Thread(target=_send, daemon=True).start()
    else:
        _send()
