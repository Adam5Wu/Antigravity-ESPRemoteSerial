# Antigravity-ESPRemoteSerial

Remote serial flashing (`hub4com` / `RFC2217`), a cooperative multi-client serial monitor broker, and an Auxiliary Side Pane terminal purpose-built for **agentic ESP8266 PlatformIO development in Google Antigravity on Windows**.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/panel-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="assets/panel-light.png">
    <img alt="Serial Monitor Auxiliary Side Pane in Google Antigravity" src="assets/panel-dark.png" width="656">
  </picture>
</p>

---

## Why This Exists

Developing ESP8266 firmware with AI agents inside **Google Antigravity** (especially inside a non-Administrator Windows VM where boards attach over LAN via `hub4com`) hits three friction points:

1. **Broken / Slow `hub4com` Flashing in `pyserial` & `esptool`**: Stock `pyserial` fails to negotiate Telnet binary mode with `com2tcp-rfc2217` (corrupting SLIP packets on `0x0D`), wastes ~27 seconds per upload re-negotiating port parameters whenever `esptool` modifies read `timeout`, and splits NodeMCU `DTR`/`RTS` auto-reset across two TCP packets (booting into normal flash `(3,6)` instead of UART bootloader `(1,7)`).
2. **Exclusive Serial Port Contention**: `com2tcp-rfc2217` (and Windows `COMx`) allows only **one** open client. A live serial monitor blocks `pio run -t upload`, parallel Antigravity conversations fight over the port, and closing a monitor after `esptool --after hard_reset` drops the `74880`-baud ROM boot header.
3. **Antigravity Process & Lifecycle Semantics**: Antigravity reaps child processes of short-lived (`IsDaemon = false`) tool calls, yet long-lived background daemons must exit promptly when the IDE closes or when idle so remote ports are never held indefinitely.

**Antigravity-ESPRemoteSerial** solves all three as one integrated plugin + PlatformIO helper suite:

- **1. Remote Serial Flash Patch ([`tools/pio_hub4com_rfc2217.py`](tools/pio_hub4com_rfc2217.py))**:
  - Drop-in PlatformIO `extra_scripts` post-hook and standalone `esptool.py` wrapper fixing all four `hub4com` RFC 2217 client issues.
  - Flashes reliably up to **`2,000,000` baud** (~3.4× faster) and coordinates zero-drop `UploadPortLease` handoff + deferred `RTS` reset so **100% of `74880`-baud ROM boot logs are captured from byte 0**.
- **2. Cooperative Serial Broker & Agent Skill ([`tools/serial_monitor.py`](tools/serial_monitor.py) + [`skills/esp-remote-serial/SKILL.md`](skills/esp-remote-serial/SKILL.md))**:
  - Detached per-board Windows daemon owning the single `rfc2217://` or `COMx` connection at `74880` baud, fanning live output over `127.0.0.1` to multiple conversations and the UI simultaneously.
  - Supports `mark` / `tail --since-mark`, `pause` / `resume`, `ensure`, and hardware `RTS` `reboot`, while waiting passively if spawned mid-upload.
  - Binds to `Antigravity.exe` via a Win32 `SYNCHRONIZE` handle for immediate exit on IDE close and auto-exits after `60s` idle.
- **3. Serial Monitor Extension Panel ([`sidecars/monitor/`](sidecars/monitor/main.mjs) + [`plugin.json`](plugin.json))**:
  - Antigravity Auxiliary Side Pane terminal that launches or attaches to brokers, displays `Flashing (esptool)` handoff status, `· RAM` / `· Disk` log telemetry, and `Unresponsive` broker recovery (`Stop`).
  - Supports saved target bookmarks/nicknames, multi-tab pinning with per-tab unread badges and in-stream unread dividers, client-side target sorting, ANSI / `ESP_LOG*` coloring synced with Light & Dark themes, and safe lease release on tab close or collapse.

---

## Architecture Summary

```mermaid
flowchart LR
    subgraph AGY["Google Antigravity (Windows)"]
        UI["Serial Monitor Aux Pane\n(8 ESM sidecar modules + Web UI)"]
        A1["Agent Conversation A\n(serial_monitor.py watch / mark / tail)"]
        A2["Agent Conversation B\n(pio run -t upload via pio_hub4com_rfc2217.py)"]
        B["serial_monitor.py (_serial_monitor.daemon)\n<DATA_DIR>\\runtime\\ IPC + RAMDisk/Disk log\nUploadPortLease + Win32 IDE watchdog"]
    end

    subgraph HW["Hardware Host (Remote LAN or Local USB)"]
        H["hub4com (com2tcp-rfc2217)\nor Local Windows COMx"]
        ESP["ESP8266 Board\n(74880 boot / 2Mbd flash)"]
        H <-->|"UART + NodeMCU DTR/RTS"| ESP
    end

    UI <-->|"subscribe (structured_events) / action"| B
    A1 <-->|"subscribe / mark / tail"| B
    A2 <-->|"1. UploadPortLease (defer hard_reset)"| B
    B <-->|"Passive UART @ 74880 bd\n+ post-upload RTS reset"| H
    A2 -.->|"2. Patched RFC2217 Flash @ 2,000,000 bd"| H
```

- **Invariant IPC & Locking (`<DATA_DIR>\runtime\`)**: Broker discovery files (`mon_*.json`) and mutexes (`spawn_*.lock`, `upload_*.lock`) always live in `$HOME\.gemini\antigravity\sidecar_data\serial-monitor\monitor\data\runtime\`, isolated from `TEMP`/`TMP` redirections. If `UploadPortLease` fails to acquire, `pio_hub4com_rfc2217.py` fails fast with **exit code `2`** instead of risking a single-client `com2tcp-rfc2217` collision.
- **Automatic RAMDisk / Disk Failover**: Rolling UART logs route to `<RamRoot>\plugins\serial-monitor\logs\` (`· RAM`) when `cached-ram-build` is active and idle, automatically failing over to `<DATA_DIR>\logs\` (`· Disk`) if the RAMDisk becomes unavailable.
- **Clean `v2.0.0` Protocol & Modular Design**: `.log` files and CLI `watch`/`tail` stay clean text while the 8-module sidecar opts into `"structured_events": true` (`[BROKER_REPLAY_END]` / `[BROKER_STATE]`) and emits canonical `camelCase` payloads.

> For deep technical specifications—including the 4 RFC 2217 fixes, state transitions, Win32 `GetProcessTimes` verification, and module contracts—see [**`docs/ARCHITECTURE.md`**](docs/ARCHITECTURE.md). For release history and `v2.0.0` migration notes, see [**`CHANGELOG.md`**](CHANGELOG.md).

---

## Prerequisites

- **Windows 10 / 11** (standard non-Admin user accounts and VMs fully supported — no `com0com` driver required).
- **Google Antigravity** (provides the Auxiliary Side Pane host and built-in Node sidecar runtime).
- **PlatformIO Core CLI (`pio`)** on Windows (e.g. installed via `uv tool install --python 3.13 platformio` or the official PlatformIO installer, providing `pyserial` and `tool-esptoolpy`).
- *(For remote serial boards)* **`hub4com` (`com2tcp-rfc2217.bat`)** running on the Windows machine with the physical USB-UART dongle — see [**`docs/HUB4COM_SERVER_SETUP.md`**](docs/HUB4COM_SERVER_SETUP.md).

---

## Installation

### Option A: Clone Directly into Antigravity Plugins (Recommended)

```powershell
git clone https://github.com/Adam5Wu/Antigravity-ESPRemoteSerial.git "$HOME\.gemini\config\plugins\serial-monitor"
```

Antigravity automatically loads `plugin.json`, starts the **Serial Monitor** sidecar (`sidecars/monitor/`), and exposes the **`esp-remote-serial`** skill (`skills/esp-remote-serial/SKILL.md`) to your agents.

### Option B: Checkout Elsewhere + Install via `Register-Plugin.ps1`

If you keep the repository in a separate directory (e.g. `Documents\GitHub\Antigravity-ESPRemoteSerial`), sync it into `~/.gemini/config/plugins/serial-monitor`:

```powershell
powershell -ExecutionPolicy Bypass -File .\Register-Plugin.ps1
```

*(Pass `-LinkSource` during active development in a worktree to link `sidecars/monitor/main.mjs` directly and mount `tools/` via an NTFS directory junction; pass `-PluginRoot <path>` / `-Force` to target a custom plugin directory.)*

---

## Usage in Antigravity & PowerShell

### 1. Opening the Serial Monitor Side Panel

- Click **`+`** in the Antigravity **Auxiliary Side Pane** header → **Serial Monitor** (or ask the agent to *"Open the Serial Monitor side panel"*, which surfaces a clickable `[Serial Monitor](sidecar://serial-monitor/monitor/)` pill).
- Enter a remote `hub4com` host & port (e.g. `192.168.1.50` : `3030` at `74880` baud — `?ign_set_control` is appended automatically) or a local `COM4` port, optionally assign a nickname (e.g. `Bench ESP01`), and click **Connect**.

| UI Control | Behavior |
| :--- | :--- |
| **Target Chips & Sort** | Switch between active brokers and saved bookmarks (`Green` = Streaming, `Amber` = Flashing / Paused, `Pulsing Amber` = Reconnecting, `Red` = Unresponsive, `Gray` = Saved / Idle). Client-side sorting (`IP / Hostname` or `Nickname`, `↑` / `↓`) persists without reordering on connect. |
| **Tab Pinning & Unread** | Click a chip's **Pin** status button (or right-click the chip) to keep its background stream attached across tab switches. Background tabs display unread count pills (`chip-unread-pill`), and switching back inserts an in-stream unread divider at the first new device line. |
| **`+ Target` / Pencil (`✎`)** | Add, edit, rename, or delete a `host:port @ baud` or `COMx` bookmark and nickname (persisted atomically in `<DATA_DIR>\state.json`). |
| **`Start` / `Attach` / `Detach`** | **Start** spawns a detached broker and attaches; **Attach** subscribes to an active broker; **Detach** drops the active UI watch lease without stopping the broker. |
| **`Reboot`** | Pulses serial `RTS` (`DTR=0`, `RTS=1` for `100ms` → `RTS=0`) directly over RFC 2217 / UART to boot cleanly into normal flash mode `(3,6)`. |
| **`Pause` / `Resume`** | Temporarily releases (`5m` safety timeout) or re-acquires the serial port for external tools. |
| **`Mark`** | Inserts `=== [MARK] <label> ===` into the shared log (visible to UI and `tail --since-mark`); **`Shift+Click`** for a custom label. |
| **`Stop` (2-Click `1.5s`)** | Requires two clicks within `1.5s` (`250ms` accidental double-click guard, animated fill) to stop the background broker daemon (including unresponsive brokers) and release the port. |
| **Search + `Filter` Toggle** | Plain text or `/regex/i` search with live match counter. **`Filter` off** highlights matches in context; **`Filter` on** hides non-matching rows. |
| **`TS` / `Wrap` / `Clear`** | Toggle `[HH:MM:SS.mmm]` timestamps, line wrapping, or clear the local viewport without erasing the shared log file. |

---

### 2. PlatformIO Flashing & Direct `esptool` (`pio_hub4com_rfc2217.py`)

> [!IMPORTANT]
> Always append `?ign_set_control` to `rfc2217://<host>:<port>` URLs when targeting `hub4com` (`com2tcp-rfc2217`).

```powershell
$tools = "$HOME\.gemini\config\plugins\serial-monitor\tools"
$env:PLATFORMIO_EXTRA_SCRIPTS = "post:$tools\pio_hub4com_rfc2217.py"

pio run --disable-auto-clean -t upload   --upload-port "rfc2217://192.168.1.50:3030?ign_set_control"  # Bootloader + partitions + app
pio run --disable-auto-clean -t uploadfs --upload-port "rfc2217://192.168.1.50:3030?ign_set_control"  # LittleFS / SPIFFS image
pio run --disable-auto-clean -t erase    --upload-port "rfc2217://192.168.1.50:3030?ign_set_control"  # Full flash erase
```

- **Upload baud**: Set `upload_speed = 2000000` in `platformio.ini` (or `921600` if the remote USB-UART adapter caps lower). PlatformIO has no `PLATFORMIO_UPLOAD_SPEED` env override or `pio run` CLI flag.
- **`--disable-auto-clean`**: PlatformIO hashes `PLATFORMIO_EXTRA_SCRIPTS` into `.pio/build/<env>/project.checksum`; pass `--disable-auto-clean` so adding the post-script only for uploads does not trigger a full rebuild.

For standalone `esptool` commands (`flash_id`, `read_mac`, etc.):

```powershell
$py = "$HOME\.platformio\penv\Scripts\python.exe"
& $py "$tools\pio_hub4com_rfc2217.py" `
    --chip esp8266 --port "rfc2217://192.168.1.50:3030?ign_set_control" --baud 921600 flash_id
```

---

### 3. Agentic Serial Monitoring Workflow (`serial_monitor.py`)

With the plugin enabled, Antigravity agents automatically discover [`skills/esp-remote-serial/SKILL.md`](skills/esp-remote-serial/SKILL.md) and follow this cooperative workflow:

```powershell
$py   = "$HOME\.platformio\penv\Scripts\python.exe"
$mon  = "$HOME\.gemini\config\plugins\serial-monitor\tools\serial_monitor.py"
$port = "rfc2217://192.168.1.50:3030?ign_set_control"

# 1. Start live watcher daemon FIRST (in Antigravity: IsDaemon=true, WaitMsBeforeAsync=500)
& $py $mon watch --port $port --label "esp8266-dev"

# 2. Bracket an edit-flash-test or HTTP test action with a named mark
& $py $mon mark "before-test" --port $port
# ... flash firmware or trigger device action ...
& $py $mon tail --since-mark "before-test" --port $port

# 3. Other common operations
& $py $mon ensure --port $port                # Ensure detached broker is running & print JSON
& $py $mon tail --lines 50 --port $port       # Inspect recent lines
& $py $mon reboot --capture 4 --port $port    # Clean RTS pulse into (3,6) + capture 4s boot output
& $py $mon pause --port $port                 # Temporarily release serial port (5m timeout)
& $py $mon resume --port $port                # Re-acquire paused serial port
& $py $mon status                             # Inspect active brokers, watchers, RX bytes, and marks
& $py $mon stop --port $port                  # Stop broker (or `--all` to stop all brokers)
```

#### Optional Environment Overrides

| Variable | Purpose | Default |
| :--- | :--- | :--- |
| `AGY_SERIAL_PORT` | Default `--port` when omitted on `serial_monitor.py` CLI | *(none)* |
| `SERIAL_MONITOR_PYTHON` | Explicit Python `.exe` override for the UI sidecar | Auto-detected (`pio penv` / `uv` / `python`) |

---

## Running Tests

Run the full programmatic check suite (encoding/BOM policy, PowerShell AST, `agy-node --check`, Python `py_compile`, Python `unittest`, all 3 Node sidecar/UI suites, and `Register-Plugin.ps1` verification):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\Run-ProgrammaticChecks.ps1
```

Pass `-Only EncodingAndSyntax` (or `Python`, `Sidecar`, `Registration`) to run individual suites.

---

## Repository Layout

```text
Antigravity-ESPRemoteSerial/
├── plugin.json                        # Antigravity plugin manifest (`serial-monitor` v2.0.0)
├── Register-Plugin.ps1                # PowerShell installer (copy mode or `-LinkSource` junction)
├── CHANGELOG.md                       # Release history & v2.0.0 migration notes
├── LICENSE                            # MIT License
├── assets/
│   ├── logo.svg                       # Plugin icon
│   ├── panel-dark.png                 # Side panel screenshot (dark theme, repo-only)
│   └── panel-light.png                # Side panel screenshot (light theme, repo-only)
├── docs/
│   ├── ARCHITECTURE.md                # Technical architecture, IPC, protocol & module contracts
│   └── HUB4COM_SERVER_SETUP.md        # Windows USB host setup guide for hub4com (com2tcp-rfc2217)
├── skills/
│   └── esp-remote-serial/
│       └── SKILL.md                   # Bundled Antigravity skill for agentic ESP8266 workflows
├── tools/
│   ├── pio_hub4com_rfc2217.py         # PlatformIO SCons post-hook & esptool RFC 2217 patch
│   ├── serial_monitor.py              # CLI facade & UploadPortLease entrypoint (`74880` baud)
│   └── _serial_monitor/               # Modular Python broker package
│       ├── __init__.py
│       ├── paths.py                   # Data/runtime/log path resolution & constants
│       ├── win32_proc.py              # GetProcessTimes, SYNCHRONIZE watchdog & _probe-pid
│       ├── ramdisk.py                 # Cached-RAM-Build RAMDisk discovery & .locks ownership
│       ├── ipc.py                     # FileLock, TCP RPC, discovery, spawn & UploadPortLease
│       ├── daemon.py                  # SerialBrokerDaemon, RAMDisk failover & structured frames
│       └── cli.py                     # Subcommand parser & stdlib-only _probe-pid handler
├── sidecars/
│   └── monitor/                       # Antigravity Auxiliary Side Pane web UI & 8-module ESM backend
│       ├── package.json
│       ├── sidecar.json
│       ├── paths.mjs                  # Path resolution & async Python discovery
│       ├── targets.mjs                # Target normalization, HttpError & baud validation
│       ├── brokerIpc.mjs              # Broker TCP RPC, discovery, _probe-pid & spawn
│       ├── session.mjs                # StreamSession, structured frames & serializeBrokerInfo()
│       ├── streamManager.mjs          # Multi-client sessions, pin/unread cursors & TTL eviction
│       ├── stateStore.mjs             # Atomic state.json persistence & bookmark CRUD
│       ├── uiApi.mjs                  # Static UI serving & /api/* HTTP routes
│       ├── main.mjs                   # Thin sidecar composition root & DI entrypoint
│       ├── index.html
│       ├── styles.css
│       └── app.js
└── tests/
    ├── Run-ProgrammaticChecks.ps1     # Master non-elevated static + unit test runner
    ├── Test-RegisterPlugin.ps1        # Installer safety, junction & bundle verification tests
    ├── test_serial_monitor.py         # Python broker, UploadPortLease & _probe-pid unit tests
    ├── test_sidecar_api.test.mjs      # Sidecar HTTP API, targets, paths & stateStore tests
    ├── test_stream_manager.test.mjs   # StreamSession, BrokerStreamManager & frame tests
    ├── test_ui_app.test.mjs           # Frontend UI, client sorter, pin/unread, SVG & CSS tests
    └── helpers/
        └── app_harness.mjs            # Shared fake DOM + vm harness for app.js tests
```

---

## License

Released under the [MIT License](LICENSE).
