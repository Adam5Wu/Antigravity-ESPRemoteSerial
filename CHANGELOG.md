# Changelog

All notable changes to **Antigravity-ESPRemoteSerial** (`serial-monitor`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

Major v3.0.0 ecosystem alignment integrating shared plugin infrastructure, strict POST-only sidecar API boundaries, Consumer Contract v3.0.0 alignment with Antigravity-CachedRAMBuild, modularized browser UI components, broker daemon concurrency hardening, and standalone release-zip packaging.

### Added
- **Shared Plugin Infrastructure & Documentation**:
  - Mounted Antigravity-PluginCommon at `shared/` alongside ESLint configuration, reusable CI/release GitHub Actions workflows, repository SLoC tracking (`SLoC.md` and `sloc.config.json`), contributor workflows in repo-only `DEVELOPMENT.md`, and [docs/SECURITY.md](docs/SECURITY.md).
  - Added headless Chromium browser UI verification, deterministic dark/light screenshot capture and zero-mutation dry-run validation (`ScreenshotCheck`), encoding and documentation hygiene checks, and standalone unpacked release-zip smoke tests.
- **Modular Classic Browser UI**:
  - Split `sidecars/monitor/app.js` into focused UI modules (`ui/sort.js`, `ui/logView.js`, `ui/render.js`) bundled into a single classic script served at `/app.js` for `plugin://` compatibility, with a header sidecar version badge and zero inline handlers.
  - Adopted shared two-click confirmation controls, toast banners, client transport, and unified Light/Dark theme tokens and stylesheets from `shared/ui/`.

### Changed
- **Sidecar Auth, Lifecycle & Data Directory Alignment**:
  - Adopted shared sidecar bootstrap, classic UI bundle serving (prepending theme tokens and appending shared component styles), atomic JSON persistence, and foreign-directory guards (`isForeignSidecarDataDir`, `resolveOwnSidecarDataDir`, `is_foreign_sidecar_data_dir`, `resolve_own_sidecar_data_dir`) across Node and Python path helpers so `ANTIGRAVITY_EXECUTABLE_DATA_DIR` is honored unless it points to another plugin's `sidecar_data` folder, while propagating custom paths cleanly in `buildCliChildEnv()`.
  - Converted `/api/targets` and `/api/stream` into strict POST-only endpoints with merged target updates returned inside stream responses, and standardized handler-level 4xx/5xx responses through `jsonError`.
- **Python Path, RAMDisk & Broker Concurrency**:
  - Delegated Cached RAM Build discovery to shared `read_crb_ram_root` (`schemaVersion == 1`, reserved subfolder validation), preserving standalone disk fallback when CRB is absent or dormant and notifying CRB over proxy-bypassed HTTP.
  - Hardened broker daemon concurrency, failover, and error boundaries across `daemon.py`, `cli.py`, and `ipc.py` (`BROKER_STOP_SENTINEL` broadcast, lease-token ownership and active-lease guards, pause/stop state-clobber protection, `_log_lock`-protected mark/ping/reboot failover, `--since-mark` offset clamping, and dispatch-boundary CLI error handling).
- **Packaging, Registration & Test Orchestration**:
  - Simplified `Register-Plugin.ps1` onto `Invoke-AgyPluginRegistration` and updated `Build-PluginRelease.ps1` integration so `assets/*.png` panel screenshots ship in release zips and installed plugin bundles while omitting `DEVELOPMENT.md`, `SLoC.md`, capture scripts, tests, and Python bytecode caches.
  - Adopted the shared parallel PowerShell test runner with RAMDisk scratch retention (10-minute keep-on-failure TTL and `-AlwaysClean` opt-out) and aligned suite naming.

### Fixed
- Eliminated legacy two-click timer leak paths and synchronized the hover/confirm cue with shared `twoClickArm.js` controls.
- Updated `README.md` uninstall and legacy `git clone` upgrade guidance for standalone release-zip installations.

### Breaking Changes
- **POST-Only `/api/targets` and `/api/stream`**: Disallowed HTTP methods such as GET are rejected by `sidecar_sdk` with HTTP 405 (`{ error: "Method Not Allowed" }`); clients must POST JSON bodies with valid session token headers.
- **Standardized Error Schema**: Handler-level 4xx/5xx API errors serialize uniformly as `{ ok: false, error, code }` across all endpoints.
- **Canonical CRB Plugin Lock Format**: RAMDisk locks require `<pid>-<startFileTimeUtc>-serial-broker-<nonce8>.json` filenames per CRB Consumer Contract v3.0.0 and fail closed on legacy lock filenames.
- **Retired CLI & Test Aliases**: Removed `-PluginDir` and `-Serial` (replaced by `-PluginRoot` and `-Sequential`), retired v2 test aliases (`mock_sidecar.mjs`, `Test-EncodingAndSyntax.ps1`), and removed the undocumented `"start"` CLI alias.

---

## [2.0.0] - 2026-12-22

Clean breaking v2.0.0 release delivering architectural modularization, protocol/IPC hardening, UI correctness fixes, and comprehensive programmatic test coverage across Python, Node.js, and PowerShell.

### Added
- **Target Sorting & Tab Pinning / Unread Model**:
  - User-selectable persistent target sort order (IP/Hostname or Nickname, ascending or descending) with numeric IPv4 octet ordering and natural collation.
  - Multi-tab pinning keeping background stream sessions alive across tab switches, per-tab unread badge pills, in-stream unread dividers, and pane hide/reopen restore.
  - Generalized two-click Stop confirmation control with double-click guard and progress fill.
- **Modular Architecture**:
  - Split sidecar backend into focused ESM modules (`paths`, `targets`, `brokerIpc`, `session`, `streamManager`, `stateStore`, `uiApi`, and dependency-injected `main`).
  - Split CLI facade into the `tools/_serial_monitor/` package (`paths`, `win32_proc`, `ramdisk`, `ipc`, `daemon`, `cli`) plus stdlib-only process probing.
  - Added architectural documentation, CHANGELOG, and split Node/Python/PowerShell test suites.

### Changed
- **Protocol, Schema & Reliability Hardening**:
  - Added opt-in structured subscribe frames (`BROKER_REPLAY_END`, `BROKER_STATE`) so log files remain clean plain text.
  - Standardized canonical camelCase broker payloads and moved target sorting strictly client-side.
  - Enforced unresponsive-broker fail-fast, atomic JSON state persistence, upload port lease fail-fast with exit code 2, Win32 creation-time ownership checks, and hardened SCons upload hooks.
  - Upgraded `Register-Plugin.ps1` with `-PluginRoot`, NTFS tools junction in `-LinkSource` mode, screenshot exclusion, and bottom-up stale pruning.

### Breaking Changes
- Deleted legacy `broker_client.mjs` barrel and zero-argument `main.mjs:buildMergedTargets()`.
- Canonical camelCase HTTP wire payloads, client-only target sorting, and opt-in structured subscribe frames.

---

## [1.2.0] - 2026-12-14

Maintenance release refining RFC2217 serial monitoring reliability, upload lease handoff, and sidecar packaging prior to the v2.0.0 modularization.

---

## [1.1.0] - 2026-11-16

Incremental update expanding multi-client serial monitor controls, upload wrapper diagnostics, and Windows installation support.

---

## [1.0.0] - 2026-11-15

Initial release of **Antigravity-ESPRemoteSerial**:
- PlatformIO RFC2217 flashing patch (`tools/pio_hub4com_rfc2217.py`) with Telnet binary negotiation, parameter dedup, single-packet reset, and deferred upload reset.
- Detached multi-client loopback serial broker (`tools/serial_monitor.py`) supporting watch, ensure, mark, tail, reboot, pause, resume, status, and stop.
- Antigravity Auxiliary Side Pane web UI, agent skill guide, and Windows installer.
