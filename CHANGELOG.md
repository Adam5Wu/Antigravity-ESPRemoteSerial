# Changelog

All notable changes to **Antigravity-ESPRemoteSerial** (`serial-monitor`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

Major v3.0.0 ecosystem alignment integrating shared plugin infrastructure, strict POST-only sidecar API boundaries, Consumer Contract v3.0.0 alignment with Antigravity-CachedRAMBuild, modularized browser UI components, broker daemon concurrency hardening, and standalone release-zip packaging.

### Added
- **Shared Plugin Infrastructure & Headless Browser Verification**:
  - Mounted Antigravity-PluginCommon as a git submodule at `shared/` alongside root ESLint configuration and reusable CI/release GitHub Actions workflows (with explicit `shared_include: 'py/*.py'` in `.github/workflows/release.yml`).
  - Added [docs/SECURITY.md](docs/SECURITY.md) documenting the loopback trust boundary, authentication guarantees, Win32 PID ownership checks, and consumer isolation.
  - Added headless Chromium browser UI tests (`tests/Test-BrowserUi.mjs`), shared encoding/syntax/hygiene wrapper (`tests/Test-EncodingAndSyntax.ps1`), and standalone unpacked release-zip installation tests in `tests/Test-Registration.ps1`.
  - Added automated sidecar panel screenshot capture, deterministic mock fixtures, and zero-mutation browser dry-run verification in the programmatic test suite.
- **Modular Browser UI**:
  - Split `sidecars/monitor/app.js` into focused UI modules (`ui/api.js`, `ui/sort.js`, `ui/armControls.js`, `ui/logView.js`, `ui/render.js`) bundled into a single classic script served at `/app.js` for `plugin://` compatibility, with a header sidecar version badge (`#panel-version`) and zero inline handlers.
  - Adopted `TwoClickArmController`, `sidecarClient.js`, and `themeSync.js` from `shared/ui/` for destructive broker actions, HTTP calls, and host theme synchronization.
  - Adopted shared host theme token variables and combined stylesheet cache-busting across the sidecar web panel.

### Changed
- **Sidecar Auth, Lifecycle & Data Directory Alignment**:
  - Adopted shared `sidecarBootstrap.mjs` (`constructSidecarApp`, `createSidecarApp`, `registerClassicUiRoutes`, `readSidecarVersion`, `injectSidecarVersion`), `classicUiBundle.mjs` (`createClassicUiBundleServer`), `fsAtomic.mjs` (`writeJsonAtomicSync`), and data directory resolution helpers in `sidecars/monitor/main.mjs`, `uiApi.mjs`, `stateStore.mjs`, and `paths.mjs`, forwarding `registerSignalHandlers` on startup and aligning `package.json` (`private: true`) and `sidecar.json` (`env: {}`).
  - Fixed `buildCliChildEnv()` in `sidecars/monitor/paths.mjs` to propagate custom non-foreign `ANTIGRAVITY_EXECUTABLE_DATA_DIR` values consistently to Python children, and retired unused `resolveAppDataDir`, `writeAtomicJson`, private `BrokerStreamManager` cursor aliases, and unused `ui/api.js` re-exports.
  - Converted `/api/targets` and `/api/stream` from GET to **POST**-only endpoints (zero JSON data GET routes; HTTP 401 when unauthenticated, HTTP 405 on disallowed methods), standardized 4xx/5xx responses via `jsonError`, and folded merged target updates into POST `/api/stream`.
- **Python Path, RAMDisk & Broker Concurrency**:
  - Delegated CRB RAMDisk root discovery in `tools/_serial_monitor/ramdisk.py` to `shared/py/antigravity_common/data_dir.py` (`read_crb_ram_root`, `schemaVersion == 1`, reserved `tests` subfolder rejection), preserving standalone disk fallback when CRB is absent or dormant.
  - Hardened `tools/_serial_monitor/daemon.py`, `cli.py`, and `ipc.py` across concurrency, failover, and error boundaries: `BROKER_STOP_SENTINEL` broadcast in `_shutdown_cleanup`, overlapping `lease_port` rejection with synthetic-probe lease handoff and `lease_token` ownership, active-lease guards on `_cmd_pause` and `_cmd_resume`, pause-token rollback guard and `_connect_serial_if_needed` pause/stop state-clobber guard, `_handle_paused_state` expiry re-check, `_not_connecting_evt` wait and rollback in `_cmd_pause`, `_cmd_reboot` timeout clear and reset serialization, `_log_lock`-protected mark/ping/reboot failover consistency, stale-handle drop guard (`was_current_ser`), `--since-mark` offset clamping, dispatch-boundary CLI error handling, and RAMDisk-gated IPC stop notification.
- **Installer, Naming Harmonization & Verification Runner**:
  - Updated `Register-Plugin.ps1` to use `Sync-PluginBundleFiles` (including automatic optional-file pruning) and `Write-RegisteredSidecarManifest`, bundle required `shared/` runtime files (including `fsAtomic.mjs`, `sidecarClient.js`, and `themeSync.js`) and `LICENSE`, exclude dev screenshots, and prune stale Python bytecode caches.
  - Harmonized JS/PowerShell test names (`Test-*.mjs`, `tests/lib/`, `Test-Registration.ps1`), retired `mock_sidecar.mjs` in favor of `shared/test/mockSidecarLoader.mjs`, and adopted `shared/test/TestRunnerCore.ps1` (persistent PowerShell worker pool + CPU/SMT-aware `Resolve-AgyTestMaxWorkers`) and `shared/test/Invoke-RepoEncodingAndDocsCheck.ps1`.

### Fixed
- Fixed empty-key `ctrl.disarm()` timer leak in `sidecars/monitor/ui/armControls.js` by checking `ctrl.armed`.
- Updated `README.md` uninstall guidance to unlink `-LinkSource` junctions safely without recursing into source checkouts.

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
