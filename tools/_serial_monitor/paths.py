"""Path resolution, target-key canonicalization, and shared constants for serial_monitor."""

from __future__ import annotations

import datetime as dt
import hashlib
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit


def ensure_shared_py_on_path() -> None:
    try:
        import antigravity_common.data_dir  # noqa: F401
        return
    except ImportError:
        pass
    for candidate in (Path(__file__).resolve(), Path(os.path.abspath(__file__))):
        try:
            shared_py = candidate.parents[2] / "shared" / "py"
        except IndexError:
            continue
        if (shared_py / "antigravity_common" / "data_dir.py").is_file():
            shared_str = str(shared_py)
            if shared_str not in sys.path:
                sys.path.insert(0, shared_str)
            return


ensure_shared_py_on_path()

from antigravity_common.data_dir import (  # noqa: E402
    get_antigravity_app_data_dir,
    resolve_own_sidecar_data_dir,
)

DEFAULT_BAUD = 74880
DEFAULT_IDLE_TIMEOUT = 60.0
DEFAULT_PAUSE_TIMEOUT = 300.0
MAX_LOG_BYTES = 16 * 1024 * 1024  # 16 MB rolling cap

BROKER_STOP_SENTINEL = "=== [BROKER_STOPPED] ==="
BROKER_REPLAY_END_SENTINEL = "=== [BROKER_REPLAY_END] ==="
BROKER_STATE_PREFIX = "=== [BROKER_STATE] "

FACADE_SCRIPT_PATH = os.path.abspath(
    os.path.join(os.path.dirname(os.path.dirname(__file__)), "serial_monitor.py")
)


_SIDECAR_DATA_PLUGIN_RE = re.compile(r"(?:^|[\\/])sidecar_data[\\/]([^\\/]+)(?:[\\/]|$)", re.IGNORECASE)


def _is_foreign_exec_data_dir(exe_dir: str) -> bool:
    if not exe_dir:
        return False
    norm = os.path.abspath(exe_dir).rstrip("\\/")
    match = _SIDECAR_DATA_PLUGIN_RE.search(norm)
    return bool(match and match.group(1).lower() != "serial-monitor")


def resolve_app_data_dir() -> str:
    env_val = (os.environ.get("ANTIGRAVITY_APP_DATA_DIR") or "").strip()
    if env_val:
        return str(get_antigravity_app_data_dir())
    exe_dir = (os.environ.get("ANTIGRAVITY_EXECUTABLE_DATA_DIR") or "").strip()
    if exe_dir:
        norm_exe = os.path.abspath(exe_dir).rstrip("\\/")
        suffix = os.path.join("sidecar_data", "serial-monitor", "monitor", "data")
        if norm_exe.lower().endswith(os.path.sep + suffix.lower()):
            derived = norm_exe[: -(len(suffix) + 1)]
            if derived:
                return derived
    return str(get_antigravity_app_data_dir())


def resolve_data_dir() -> str:
    # Honor non-foreign ANTIGRAVITY_EXECUTABLE_DATA_DIR (such as custom executable data dir or own
    # serial-monitor dir) identically to paths.mjs, while ignoring foreign sidecar_data/<other-plugin>
    # dirs to prevent cross-plugin IPC split-brain.
    exe_dir = (os.environ.get("ANTIGRAVITY_EXECUTABLE_DATA_DIR") or "").strip()
    child_env: dict[str, str] = {"ANTIGRAVITY_APP_DATA_DIR": resolve_app_data_dir()}
    if exe_dir and not _is_foreign_exec_data_dir(exe_dir):
        child_env["ANTIGRAVITY_EXECUTABLE_DATA_DIR"] = exe_dir
    return str(resolve_own_sidecar_data_dir("serial-monitor", "monitor", env=child_env))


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


def key_digest(target_key: str) -> str:
    return hashlib.sha1(target_key.encode("utf-8"), usedforsecurity=False).hexdigest()[:16]


def runtime_file_for_key(prefix: str, target_key: str, ext: str) -> str:
    rdir = resolve_runtime_dir()
    os.makedirs(rdir, exist_ok=True)
    suffix = ext if ext.startswith(".") else f".{ext}"
    return os.path.join(rdir, f"{prefix}_{key_digest(target_key)}{suffix}")


def state_file_for_key(target_key: str) -> str:
    return runtime_file_for_key("mon", target_key, ".json")


def spawn_lock_file_for_key(target_key: str) -> str:
    return runtime_file_for_key("spawn", target_key, ".lock")


def upload_lock_file_for_key(target_key: str) -> str:
    return runtime_file_for_key("upload", target_key, ".lock")


def log_filename_for_key(target_key: str) -> str:
    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", target_key).strip("_") or "target"
    return f"{safe}_{key_digest(target_key)[:8]}.log"


def default_log_file_for_key(target_key: str) -> str:
    ldir = resolve_disk_log_dir()
    os.makedirs(ldir, exist_ok=True)
    return os.path.join(ldir, log_filename_for_key(target_key))


def now_ts() -> str:
    return dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]


def normalize_start_ft(val: object) -> str:
    return str(val).strip() if val is not None else ""
