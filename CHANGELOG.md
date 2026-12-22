# Changelog

All notable changes to **Antigravity-ESPRemoteSerial** (`serial-monitor`) are documented in this file.

---

## [2.0.0] - 2026-12-22

Clean breaking `v2.0.0` release delivering architectural modularization, protocol/IPC hardening, UI correctness fixes, and comprehensive programmatic test coverage across Python, Node.js, and PowerShell.

### Added
- **Target Sorting & Tab Pinning / Unread Model** *(includes `bd2859f` & `0739a3c`)*:
  - User-selectable persistent target sort order (`IP / Hostname` or `Nickname`, `↑` / `↓`) with numeric IPv4 octet ordering and natural collation.
  - Multi-tab pinning (`Pin` status icon / chip right-click) keeping background `StreamSession` leases alive across tab switches, per-tab unread badge pills, in-stream unread dividers, and pane hide/reopen restore.
  - Generalized 2-click `1.5s` **Stop** confirmation control (`createTwoClickControl()` with `250ms` double-click guard and progress fill).
- **Modular Architecture**:
  - Split `sidecars/monitor/` into 8 focused ESM modules: `paths.mjs`, `targets.mjs`, `brokerIpc.mjs`, `session.mjs`, `streamManager.mjs`, `stateStore.mjs`, `uiApi.mjs`, and thin `main.mjs` (`createSidecarApp` / `startSidecar` dependency injection).
  - Split `tools/serial_monitor.py` into a thin facade + 6-module `tools/_serial_monitor/` package (`__init__.py`, `paths.py`, `win32_proc.py`, `ramdisk.py`, `ipc.py`, `daemon.py`, `cli.py`).
  - Added hidden stdlib-only `_probe-pid <pid>` subcommand returning strict JSON `{"ok": ..., "startFileTimeUtc": ...}` without importing `pyserial`.
- **Documentation & Verification Suite**:
  - Added [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) as the single technical reference and `CHANGELOG.md`.
  - Added `tests/Run-ProgrammaticChecks.ps1`, `tests/helpers/app_harness.mjs`, `tests/Test-RegisterPlugin.ps1`, and split Node sidecar tests into `tests/test_sidecar_api.test.mjs`, `tests/test_stream_manager.test.mjs`, and `tests/test_ui_app.test.mjs`.

### Changed
- **Protocol, Schema & Wire Cleanup**:
  - Added opt-in `"structured_events": true` `subscribe` mode emitting out-of-band `=== [BROKER_REPLAY_END] ===` and `=== [BROKER_STATE] {...} ===` frames so `.log` files and CLI `watch`/`tail` stay clean text and historical log replay never overwrites live broker state.
  - Standardized canonical `camelCase` broker wire schema via `serializeBrokerInfo()` across all HTTP endpoints and UI snapshots (`watcherCount`, `leaseHolder`, `linesLogged`, `bytesRx`, `idleSecondsRemaining`, `startedAt`, `logFile`, `logStorage`).
  - Moved target sorting strictly client-side in `sidecars/monitor/app.js`; `POST /api/targets/sort` validates, persists, and returns `{ ok: true, sortBy, sortDir }` only.
- **Reliability & Concurrency Fixes**:
  - Enforced unresponsive-broker fail-fast in Python (`ensure_broker()`, `cmd_watch`, `resolve_running_monitor()`) and JS (`ensureBroker()`, `_attachClientSession()`, `StreamSession._connectLoop()`, `handleTargetChipClick()`), plus an explicit `ackTimeoutMs` (`5000ms`) on subscribe connect/ack.
  - Hardened `UploadPortLease.acquire()` to retry transient `PermissionError`/`OSError` and fail fast with exit code `2` instead of unlinking a live broker's `mon_*.json`.
  - Enforced strict regex + `{pid, startFileTimeUtc}` ownership checks in `remove_ram_lock_if_owned()` and `remove_state_file_if_owned()`, and guaranteed `.tmp.<pid>.<tid>` cleanup on write/lock errors.
  - Kept `_broadcast()`, `_broadcast_structured_state()`, and `notify_cached_ram_build()` strictly outside `_log_lock` and `_lock`; used `collections.deque(fh, maxlen=...)` for bounded tailing.
  - Unified `connect()` / `setPin()` session attachment (`_attachClientSession()` + `_snapshotActiveViewCursors()`), fixed live-session `setPin({ activeView: false })` unread wiping, preserved unread counts across sort/save/delete (passing closure `clientId`), preserved `createdAt` on bookmark rename, allowed explicit `""` nickname clearing, and enforced HTTP `400` validation (`HttpError`, `parseValidBaud()`).
  - Added atomic `writeAtomicJson()` for `state.json` and TTL eviction for `knownClients` / `clientReadState` (`clientLastSeen`).
  - Replaced `eval("env")` with `Import("env"); pio_env = globals()["env"]` in `tools/pio_hub4com_rfc2217.py`.
- **Frontend UI & Installer Polish**:
  - Deduplicated `applyAttachedSnapshot()` and line-matching/unread-divider helpers; renamed `state.unreadCount` to `state.scrolledUnreadCount`; moved filter counter updates into incremental `enqueueLines()` tracking; replaced `innerHTML` pin SVG with `createPinSvg()` (`createElementNS`); collapsed `styles.css` state colors onto `--state-color`.
  - Upgraded `Register-Plugin.ps1` with `#Requires -Version 5.1`, `Set-StrictMode -Version Latest`, `-LiteralPath`, `-PluginRoot` (`[Alias('PluginDir')]`), `-Force`, `Assert-SafePluginRoot`, NTFS `tools/` directory junction in `-LinkSource` mode (safe switch-back to copy mode), dynamic `.mjs`/`docs/*.md`/`_serial_monitor/*.py` globs, `CHANGELOG.md` bundling, PNG screenshot exclusion, atomic `sidecar.json` patching, and bottom-up empty subdirectory pruning (including `tools\__pycache__\`).

### Breaking Changes
- **Deleted `sidecars/monitor/broker_client.mjs`** (no legacy re-export barrel) and removed zero-argument `main.mjs:buildMergedTargets()`. Downstream consumers (such as `Antigravity-CachedRAMBuild/tests/Test-CrossPluginSynergy.ps1`) must import from `brokerIpc.mjs`, `stateStore.mjs`, `streamManager.mjs`, and `uiApi.mjs` (or call `startSidecar()`).
- **Canonical `camelCase` HTTP wire schema**: `broker` objects in `/api/targets`, `/api/connect`, `/api/pin`, `/api/detach`, `/api/action`, and `/api/stream` no longer emit `snake_case` fields.
- **Client-only target sorting**: `POST /api/targets/sort` no longer rescans brokers or returns `targets`.
- **Opt-in structured subscribe frames**: Broker `[BROKER_STATE]` / `[BROKER_REPLAY_END]` control frames require `"structured_events": true` in `subscribe`, replacing `v1.2.0` log-line regex heuristics.
- **`tools/_serial_monitor/` package layout & `Register-Plugin.ps1` parameters**: Renamed `-PluginDir` to `-PluginRoot` (keeping `[Alias('PluginDir')]`), excluded repo screenshot PNGs from installed bundles, and omitted `SERIAL_MONITOR_SCRIPT` in `-LinkSource` mode (using an NTFS `tools/` junction instead).

### Upgrade Migration Note
- **Stop any running `v1.2.0` serial monitor brokers before upgrading** so new `v2.0.0` sidecar sessions and `structured_events` framing attach cleanly:
  ```powershell
  python "$HOME\.gemini\config\plugins\serial-monitor\tools\serial_monitor.py" stop --all
  ```
- Re-run `.\Register-Plugin.ps1` and restart the `serial-monitor` sidecar in Antigravity.

---

## [1.2.0] - 2026-12-13

- **Cooperative Serial Broker & Upload Lease (`tools/serial_monitor.py`, `tools/pio_hub4com_rfc2217.py`)**:
  - Unified runtime IPC state and upload port locks under `<DATA_DIR>\runtime\` (isolated from `TEMP`/`TMP` redirections and `ANTIGRAVITY_EXECUTABLE_DATA_DIR`), guarded by Win32 `GetProcessTimes` `startFileTimeUtc` identity checks.
  - Added cooperative RAMDisk rolling log routing (`<RamRoot>\plugins\serial-monitor\logs\`) when `cached-ram-build` is active and idle, with `.locks\` consumer locks, stale-lock sweeping, and seamless live failover to `<DATA_DIR>\logs\`.
  - Hardened `UploadPortLease` and CLI reliability with passive mid-upload waiting, fail-fast rejected/connecting-timeout lease handling, serialized `cmd_reboot` fallback, and fixed `cmd_tail --lines 0`.
- **`Serial Monitor` Extension Panel & Sidecar (`sidecars/monitor/`)**:
  - Added `· RAM` / `· Disk` log storage telemetry, immediate long-poll wakeup on storage failover, and `Unresponsive` broker detection (`Red` target dot & status pill with verified `Stop` CLI fallback).
  - Simplified nicknamed target chips, refined preset baud options, and added `Cache-Control: no-store` + `?v=` asset cache-busting.
- **Docs, Tests & Manifests**:
  - Corrected `platformio.ini` `upload_speed` and `--disable-auto-clean` flashing guidance across `README.md`, `docs/HUB4COM_SERVER_SETUP.md`, and `skills/esp-remote-serial/SKILL.md`.
  - Refreshed Dark/Light screenshots (`assets/panel-dark.png`, `assets/panel-light.png`) and added initial Python (`tests/test_serial_monitor.py`) and Node.js (`tests/test_sidecar.test.mjs`) test suites.

---

## [1.1.0] - 2026-11-16

- **`Serial Monitor` Extension Panel (`sidecars/monitor/`)**:
  - Redesigned the inline notification toast into a floating bottom overlay banner with backdrop blur, slide/fade transitions, click-to-dismiss, `aria-live`/`aria-hidden` tracking, and dark-theme `--sm-error` contrast tuning.
- **Docs, Assets & Installer**:
  - Added theme-aware Dark & Light Auxiliary Side Pane screenshots (`assets/panel-dark.png`, `assets/panel-light.png`) in `README.md`.
  - Updated `Register-Plugin.ps1` to bundle `assets/*` during self-contained plugin registration.

---

## [1.0.0] - 2026-11-15

- **Initial release of Antigravity-ESPRemoteSerial**:
  - **Remote Serial Flash Patch (`tools/pio_hub4com_rfc2217.py`)**: PlatformIO `extra_scripts` post-hook and standalone `esptool.py` wrapper fixing `hub4com` Telnet `TRANSMIT-BINARY`, redundant `_reconfigure_port()`, fused NodeMCU `DTR+RTS` reset, and zero-drop `UploadPortLease` handoff up to `2,000,000` baud.
  - **Cooperative Serial Broker & Skill (`tools/serial_monitor.py`, `skills/esp-remote-serial/SKILL.md`)**: Detached multi-client Windows serial broker at `74880` baud with shared rolling logs, `mark` / `tail --since-mark`, `RTS` reboot, `Antigravity.exe` Win32 `SYNCHRONIZE` lifecycle binding, and `60s` idle auto-shutdown.
  - **Serial Monitor Extension Panel (`sidecars/monitor/`, `plugin.json`, `Register-Plugin.ps1`, `docs/HUB4COM_SERVER_SETUP.md`)**: Auxiliary Side Pane web terminal with symmetric broker attach/launch, target bookmarks/nicknames, ANSI/ESP-IDF log coloring, regex highlight/filter search, and reconnect recovery.
