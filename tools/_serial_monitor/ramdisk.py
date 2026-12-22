"""Cached-RAM-Build RAMDisk discovery, lock ownership checks, sweeping, and IPC notification."""

from __future__ import annotations

import http.client
import json
import os
import re
import threading

from .paths import (
    default_log_file_for_key,
    log_filename_for_key,
    normalize_start_ft,
    resolve_app_data_dir,
    resolve_disk_log_dir,
)
from .win32_proc import _parse_valid_pid, is_verified_process_alive

RAM_LOCK_PATH_RE = re.compile(
    r"[\\/]plugins[\\/]serial-monitor[\\/]\.locks[\\/](\d+)-(\d+)\.json$",
    re.IGNORECASE,
)

_WIN_RESERVED_NAMES = {
    "CON",
    "PRN",
    "AUX",
    "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}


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


def _load_valid_crb_plugin_root(drive_root_fn=None) -> str | None:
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
    return os.path.join(ram_root, "plugins", "serial-monitor")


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
        with open(lock_path, "r", encoding="utf-8-sig") as fh:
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
        try:
            with open(fpath, "r", encoding="utf-8-sig") as fh:
                obj = json.load(fh)
            if isinstance(obj, dict):
                raw_pid = _parse_valid_pid(obj.get("pid"))
                raw_ft = obj.get("startFileTimeUtc")
                if raw_pid is not None:
                    pid = raw_pid
                if isinstance(raw_ft, str) and re.fullmatch(r"[0-9]+", raw_ft):
                    start_ft = raw_ft
        except Exception:
            pass
        if pid is None or start_ft is None:
            m = re.fullmatch(r"([0-9]+)-([0-9]+)\.json", fname)
            if m:
                cand_pid = _parse_valid_pid(m.group(1))
                if cand_pid is not None:
                    pid = cand_pid
                    start_ft = m.group(2)
        if pid is None or start_ft is None:
            continue
        if not is_verified_process_alive(pid, start_ft):
            try:
                os.remove(fpath)
            except OSError:
                pass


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
