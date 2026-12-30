# Serial Monitor Architecture

Technical reference for **Antigravity-ESPRemoteSerial** (`serial-monitor`). For user-facing installation and CLI quick-start examples, see the root [README](../README.md). For trust boundaries and API hardening, see [SECURITY](SECURITY.md).

---

## End-to-End Architecture

```mermaid
flowchart LR
    subgraph AGY["Google Antigravity (Windows User Space)"]
        UI["Auxiliary Side Pane UI\n(index.html + ui/*.js + app.js)"]
        SC["Node.js Sidecar\n(sidecars/monitor/*.mjs)"]
        PY["Python Broker & CLI\n(tools/_serial_monitor/*.py)"]
        CRB["Antigravity-CachedRAMBuild\n(Optional RAMDisk Consumer API)"]
    end

    HW["hub4com (com2tcp-rfc2217) / COMx -> ESP8266"]

    UI <-->|"POST /api/* (x-sidecar-token)"| SC
    SC <-->|"Loopback TCP + DATA_DIR\\runtime\\ IPC"| PY
    PY -.->|"Optional RAMDisk Logs & /ipc/notify"| CRB
    PY <-->|"Single-Owner UART @ 74880 baud"| HW
```

### Repository & Installed Bundle Layout

Source checkouts mount Antigravity-PluginCommon as a git submodule at `shared/`. The registrar script `Register-Plugin.ps1` uses `Sync-PluginBundleFiles` and `Write-RegisteredSidecarManifest` from shared PowerShell helpers to bundle plugin sources alongside the required runtime slices of shared JS, UI (`twoClickArm.js`, `sidecarClient.js`, `themeSync.js`, `themeTokens.css`), and Python packages, excluding development screenshots and Python bytecode caches. Unpacked release zips built with the shared release builder flatten those same runtime files (passing `-SharedInclude @('py/*.py')` or workflow `shared_include: 'py/*.py'` for Python helpers) so standalone installs run with zero git or submodule dependencies.

### Data Directory Resolution

Both the Node sidecar (`sidecars/monitor/paths.mjs`) and the Python CLI (`tools/_serial_monitor/paths.py`) share Antigravity-PluginCommon data-dir helpers so they resolve identical plugin data directories under the configured Antigravity app data root (`ANTIGRAVITY_APP_DATA_DIR`, defaulting to ~/.gemini/antigravity when unset). Both honor non-foreign `ANTIGRAVITY_EXECUTABLE_DATA_DIR` overrides for `serial-monitor`, while ignoring foreign executable data dirs pointing to another plugin's `sidecar_data` folder to prevent cross-plugin IPC split-brain. RAMDisk discovery (`tools/_serial_monitor/ramdisk.py`) ignores `ANTIGRAVITY_EXECUTABLE_DATA_DIR` and queries `CACHED_RAM_BUILD_DATA_DIR` or `ANTIGRAVITY_APP_DATA_DIR`.

---

## Python Broker & RFC2217 Flasher (`tools/`)

- **Facade Entrypoint** (`tools/serial_monitor.py`): Thin standalone entrypoint exporting the upload lease helper and CLI main function, delegating directly to the internal package.
- **CLI & Canonical Paths** (`tools/_serial_monitor/cli.py`, `paths.py`): Implements watch, ensure, mark, tail, reboot, pause, resume, status, stop, and the hidden stdlib-only process probe returning Win32 creation-time JSON without importing pyserial. Remote URLs and COM ports normalize consistently via canonical target keys.
- **Win32 Process Ownership** (`tools/_serial_monitor/win32_proc.py`): Provides Win32 process liveness checks, creation-time ownership tokens, and Antigravity IDE termination watchdog handles.
- **IPC & File Locking** (`tools/_serial_monitor/ipc.py`): Cross-process file locks with stale-owner sweeps, atomic JSON persistence with temp cleanup, and loopback control/stream client helpers.
- **Cached RAM Build Consumer** (`tools/_serial_monitor/ramdisk.py`): Integrates optional RAMDisk log placement honoring `CACHED_RAM_BUILD_DATA_DIR` overrides, rejecting reserved root folders and dot-only path segments per CRB Consumer Contract v3.0.0, performing post-lock rollback on pending jobs, failing over cleanly to disk on write errors, and notifying CRB over proxy-bypassed HTTP.
- **Broker Daemon** (`tools/_serial_monitor/daemon.py`): Single-owner serial loop emitting opt-in structured subscribe frames, rolling disk or RAMDisk logs (configured in paths constants), and upload port lease coordination.
- **RFC2217 Upload Wrapper** (`tools/pio_hub4com_rfc2217.py`): SCons post-script and standalone esptool wrapper fixing RFC2217 Telnet binary negotiation, redundant parameter reconfiguration, single-packet reset pulses, and zero-drop broker upload handoff.

---

## Node.js Sidecar & Modular Frontend (`sidecars/monitor/`)

- **Composition Root** (`main.mjs`): Uses shared sidecar bootstrap lifecycle and entrypoint guards while exposing dependency-injected `createSidecarApp` and `startSidecar` helpers for testing.
- **Paths & Validation** (`paths.mjs`, `targets.mjs`): Shared sidecar data-dir resolution, async Python/pyserial discovery, endpoint normalization, and `HttpError` input validation.
- **Broker Discovery & State** (`brokerIpc.mjs`, `stateStore.mjs`): Active broker indexing, Win32 process timestamp verification, bundled process-probe execution, atomic state persistence, and per-instance stores.
- **Stream Sessions** (`session.mjs`, `streamManager.mjs`): Manages persistent loopback broker subscriptions, out-of-band structured state transitions, pinned-tab unread tracking, and action dispatch with timing/buffer constants defined directly in `streamManager.mjs`.
- **HTTP API Surface** (`uiApi.mjs`): Registers static UI routes through shared `registerClassicUiRoutes` (bundling the modular frontend with `createClassicUiBundleServer`, prepending `shared/ui/themeTokens.css` into `/styles.css` with combined mtime cache-busting, and injecting the cached sidecar version) and exposes strict **POST**-only JSON endpoints (`/api/targets`, `/api/stream`, target CRUD, sort, connect, pin, detach, and action) with standardized error payloads (`{ ok: false, error, code }`). Target updates ride along inside `/api/stream` responses.
- **Modular Browser UI** (`app.js` + `ui/`):
  - Source modules under `ui/` and `shared/ui/` are bundled into a single classic script served at `/app.js` for `plugin://` compatibility, with zero inline handlers.
  - Transport and theme helpers (`ui/api.js`) wrap shared client/theme modules (`sidecarClient.js`, `themeSync.js`) alongside floating toast notifications.
  - Deterministic client-side sorter (`ui/sort.js`) handles IPv4 octet ordering, natural host collation, and nicknames.
  - Two-click destructive control registry (`ui/armControls.js`) delegates arm/confirm timers to `TwoClickArmController` in `shared/ui/twoClickArm.js`.
  - Log viewport (`ui/logView.js`) and header/drawer renderer (`ui/render.js`) manage bounded log buffers, incremental filter counters, pinned unread badges, and configuration forms, coordinated by `app.js` without periodic background polling while attached.

---

## Verification Architecture

`tests/Run-ProgrammaticChecks.ps1` delegates parallel orchestration to `TestRunnerCore.ps1` (persistent PowerShell worker pool for `.ps1` suites plus bounded parallel Node/Python workers) alongside shared RAMDisk scratch (`TestRamScratch.ps1`) and encoding/docs checks (`Invoke-RepoEncodingAndDocsCheck.ps1`), enforcing slowest-first budgets. Both `BrowserUi` (headless Chromium CDP) and the Python/Node suites support deterministic `-Order` (`shuffle`, `reverse`, `canonical`), `-OrderSeed`, and `-NoRamTemp` flags, while `-CiOnly` is reserved for GitHub Actions CI.
