# Changelog

All notable changes to **Antigravity-ESPRemoteSerial** (`serial-monitor`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

## [3.0.0] - Unreleased

Major v3.0.0 ecosystem alignment release integrating shared plugin infrastructure, strict POST-only sidecar API boundaries, Consumer Contract v3.0.0 alignment with Antigravity-CachedRAMBuild, modularized browser UI components, and standalone release-zip packaging.

### Added
- **Shared Plugin Infrastructure**:
  - Mounted Antigravity-PluginCommon as a git submodule at `shared/` alongside root ESLint configuration and reusable CI/release GitHub Actions workflows.
  - Added [docs/SECURITY.md](docs/SECURITY.md) documenting the loopback trust boundary, authentication guarantees, Win32 PID ownership checks, and consumer isolation.
  - Added encoding/syntax/hygiene checks (`tests/Test-EncodingAndSyntax.ps1`) and standalone unpacked release-zip installation tests in `tests/Test-RegisterPlugin.ps1`.
- **Modular Browser UI**:
  - Split `sidecars/monitor/app.js` into focused ES modules (`ui/api.js`, `ui/sort.js`, `ui/armControls.js`, `ui/logView.js`, `ui/render.js`) loaded via native module scripts in `index.html` with zero inline handlers.
  - Adopted `TwoClickArmController` from `shared/ui/twoClickArm.js` for destructive broker actions.

### Changed
- **Sidecar Auth & Data Directory Alignment**:
  - Adopted shared sidecar bootstrap and data directory resolution helpers in `sidecars/monitor/main.mjs` and `paths.mjs`.
  - Converted `/api/targets` and `/api/stream` from GET to **POST**-only endpoints (zero JSON data GET routes; HTTP 401 when unauthenticated, HTTP 405 on disallowed methods).
  - Standardized 4xx/5xx responses via shared `jsonError` emitting `{ ok: false, error, code }`.
  - Folded merged target updates into POST `/api/stream` responses and eliminated the legacy 2.5s targets polling timer.
- **Python Path & Cached RAM Build Consumer Alignment**:
  - Adopted shared data-dir helpers in `tools/_serial_monitor/paths.py` and `ramdisk.py`, honoring `CACHED_RAM_BUILD_DATA_DIR` overrides without reading foreign plugin executable data dirs and preserving standalone disk fallback when CRB is absent or dormant.
  - Aligned subfolder validation with CRB Consumer Contract v3.0.0 (rejecting reserved names `builds`, `cache`, `temp`, `plugins` and dot-only segments).
  - Updated Python sources and tests to pass strict ruff and ESLint verification.
- **Installer & Verification Runner**:
  - Updated `Register-Plugin.ps1` to use shared mirror helpers, bundle required `shared/` runtime files and `LICENSE` for standalone operation, exclude dev screenshots, and prune stale Python bytecode caches.
  - Upgraded `tests/Run-ProgrammaticChecks.ps1` with parallel sub-suite execution, standard runner flags, shared env resolvers, and slowest-first performance budget reporting.

### Breaking Changes
- **HTTP POST Required for `/api/targets` and `/api/stream`**: Direct GET requests to JSON API routes return HTTP 405 (`METHOD_NOT_ALLOWED`). Clients must POST JSON bodies with valid token headers.
- **Standardized Error Schema**: Error payloads serialize as `{ ok: false, error, code }` across all API endpoints.

---

## [2.0.0] - 2026-12-22

Clean breaking v2.0.0 release delivering architectural modularization, protocol/IPC hardening, UI correctness fixes, and comprehensive programmatic test coverage across Python, Node.js, and PowerShell.

### Added
- **Target Sorting & Tab Pinning / Unread Model**:
  - User-selectable persistent target sort order (IP/Hostname or Nickname, ascending or descending) with numeric IPv4 octet ordering and natural collation.
  - Multi-tab pinning keeping background stream sessions alive across tab switches, per-tab unread badge pills, in-stream unread dividers, and pane hide/reopen restore.
  - Generalized two-click Stop confirmation control with double-click guard and progress fill.
- **Modular Architecture**:
  - Split sidecar backend into focused ESM modules (paths, targets, brokerIpc, session, streamManager, stateStore, uiApi, and dependency-injected main).
  - Split CLI facade into the `tools/_serial_monitor/` package (paths, win32_proc, ramdisk, ipc, daemon, cli) plus stdlib-only process probing.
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

## [1.0.0] - 2026-12-10

Initial release of **Antigravity-ESPRemoteSerial**:
- PlatformIO RFC2217 flashing patch (`tools/pio_hub4com_rfc2217.py`) with Telnet binary negotiation, parameter dedup, single-packet reset, and deferred upload reset.
- Detached multi-client loopback serial broker (`tools/serial_monitor.py`) supporting watch, ensure, mark, tail, reboot, pause, resume, status, and stop.
- Antigravity Auxiliary Side Pane web UI, agent skill guide, and Windows installer.
