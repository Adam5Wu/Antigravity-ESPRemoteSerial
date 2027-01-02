# Security Model

This document describes the trust boundaries, authentication guarantees, process-identity checks, and consumer isolation enforced by **Antigravity-ESPRemoteSerial**.

## Trust Boundaries

- **Loopback-Only Sidecar & Broker Sockets**: The Node sidecar HTTP server and Python serial broker control/stream TCP sockets bind strictly to `127.0.0.1`. Neither component exposes network interfaces to LAN or external hosts; remote hardware communication goes outbound only to the configured RFC2217 host or local COM port.
- **No Administrator Privileges Required**: All runtime, flashing, RAMDisk cooperation, and plugin registration paths run entirely inside non-elevated Windows user space without kernel drivers or registry edits.

## Sidecar HTTP API Security

- **Zero JSON GET Routes**: Only the root HTML shell, stylesheet, and bundled classic UI script (`/`, `/styles.css`, and `/app.js`) are served via GET (internal UI modules return HTTP 404). Every JSON data and mutation endpoint (`/api/targets`, `/api/stream`, `/api/targets/save`, `/api/targets/delete`, `/api/targets/sort`, `/api/connect`, `/api/pin`, `/api/detach`, `/api/action`) is registered strictly for **POST**.
- **Per-Session Token Authentication**: Non-static API requests require a valid `x-sidecar-token` header managed by Antigravity `sidecar_sdk`, returning HTTP 401 when missing or mismatched and rejecting disallowed HTTP methods such as GET with HTTP 405 (`{ error: "Method Not Allowed" }`).
- **Standardized Error Schema & Input Bounds**: Handler-level 4xx/5xx API failures serialize through shared `jsonError` as `{ ok: false, error, code }` without leaking stack traces or filesystem internals. Target hostnames, RFC2217 ports (1..65535), baud rates (`parseValidBaud`), sort parameters, and actions are strictly validated before persisting state or spawning child processes.
- **Safe CLI Spawning**: Broker inspection, control, and process probes execute via `execFile` / `spawn` argument arrays without shell interpolation. Diagnostic PID probes and upload leases always resolve the bundled `tools/serial_monitor.py` path regardless of `SERIAL_MONITOR_SCRIPT`.

## Process Ownership & Port Safety

- **PID Reuse Protection**: Broker state files (mon_*.json), upload leases (upload_*.lock), and RAMDisk lock entries (<pid>-<startFileTimeUtc>-serial-broker-<nonce8>.json) record both OS PID and Win32 GetProcessTimes creation timestamps (`tools/_serial_monitor/win32_proc.py`). Sweeps verify exact `{ pid, startFileTimeUtc }` ownership (`remove_state_file_if_owned`, `remove_ram_lock_if_owned`) before unlinking files or signaling termination.
- **Upload Contention Prevention**: `pio_hub4com_rfc2217.py` acquires an exclusive `UploadPortLease` before invoking esptool and exits immediately with code 2 if port handoff fails, preventing corrupted concurrent access to single-client com2tcp-rfc2217 servers.

## Cached RAM Build Consumer Isolation

- **Strict Env & Path Validation**: `tools/_serial_monitor/ramdisk.py` delegates RAMDisk discovery to `shared/py/antigravity_common/data_dir.py`, honoring `CACHED_RAM_BUILD_DATA_DIR` overrides and ignoring unrelated `ANTIGRAVITY_EXECUTABLE_DATA_DIR` variables.
- **Subfolder Allowlist**: `validate_root_subfolder` rejects whitespace, path traversal, Windows reserved device names, invalid characters, and CRB reserved top-level folders (builds, cache, temp, plugins, tests), matching CRB Consumer Contract v3.0.0 before touching any RAMDisk path.
- **Standalone Disk Fallback**: When `Antigravity-CachedRAMBuild` is uninstalled, dormant, or holds a pending job, logs route transparently to local disk logs under the resolved sidecar data directory.
