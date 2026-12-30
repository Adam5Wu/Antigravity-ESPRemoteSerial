# Antigravity-ESPRemoteSerial

Remote serial flashing (`hub4com` / RFC2217), a cooperative multi-client serial monitor broker, and an Auxiliary Side Pane terminal purpose-built for **agentic ESP8266 PlatformIO development in Google Antigravity on Windows**.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/panel-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="assets/panel-light.png">
    <img alt="Serial Monitor Auxiliary Side Pane in Google Antigravity" src="assets/panel-dark.png" width="656">
  </picture>
</p>

---

## Overview

Developing ESP8266 firmware with AI agents inside Google Antigravity on non-Administrator Windows workstations hits three friction points: stock pyserial fails to negotiate Telnet binary mode with com2tcp-rfc2217 and splits NodeMCU reset sequences, single-client COM/RFC2217 servers block flashing while a serial monitor is open, and Antigravity reaps child trees of short-lived tool commands.

**Antigravity-ESPRemoteSerial** solves all three cleanly:

1. **Remote Serial Flash Wrapper** (`tools/pio_hub4com_rfc2217.py`): PlatformIO SCons post-hook and standalone esptool wrapper fixing RFC2217 negotiation bugs, flashing reliably up to two megabaud with deferred hardware reset and exclusive upload leases.
2. **Cooperative Serial Broker & Skill** (`tools/serial_monitor.py`, `tools/_serial_monitor/`): Detached per-board Windows daemon owning the serial port, streaming live logs over loopback to multiple agents and the UI sidecar, supporting log marks and hardware RTS reboots, routing logs to RAMDisk when `Antigravity-CachedRAMBuild` is active and falling back cleanly to disk.
3. **Serial Monitor Side Pane** (`sidecars/monitor/`, `plugin.json`): Modular Auxiliary Side Pane UI with target bookmarks, client-side sorting, multi-tab pinning with unread indicators, two-click destructive action confirmation, Light/Dark theme synchronization, and `POST`-only JSON control endpoints.

For security guarantees, see [docs/SECURITY.md](docs/SECURITY.md). For deep module contracts and state transitions, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). For `hub4com` host setup, see [docs/HUB4COM_SERVER_SETUP.md](docs/HUB4COM_SERVER_SETUP.md). For release history, see [CHANGELOG.md](CHANGELOG.md).

---

## Quick Start / Install

**Prerequisites**: Windows 10 or 11 (non-Admin fully supported, no kernel drivers required), Google Antigravity, PlatformIO Core CLI on Windows (providing pyserial and esptool), and `hub4com` (`com2tcp-rfc2217`) on the serial host for remote boards.

### Option A: Install from Standalone Release Zip

Download and unpack the release zip (which flattens required `shared` helpers with zero git dependency) and run the bundled registrar:

```powershell
powershell -ExecutionPolicy Bypass -File .\Register-Plugin.ps1
```

### Option B: Clone with Submodules and Register

```powershell
git clone --recurse-submodules https://github.com/Adam5Wu/Antigravity-ESPRemoteSerial.git
cd Antigravity-ESPRemoteSerial
powershell -ExecutionPolicy Bypass -File .\Register-Plugin.ps1
```

Pass `-PluginRoot <path>` (alias `-PluginDir`) to target a custom plugin location, `-Force` to overwrite a non-empty directory, or `-LinkSource` during worktree development to mount the tools directory via an NTFS junction and point sidecar startup at your working copy.

---

## Usage

Open the **Serial Monitor** panel in Antigravity (`sidecar://serial-monitor/monitor/`) or spawn a live watcher daemon first with `IsDaemon = true`:

```powershell
$py   = "$HOME\.platformio\penv\Scripts\python.exe"
$mon  = "$HOME\.gemini\config\plugins\serial-monitor\tools\serial_monitor.py"
$port = "rfc2217://<host>:<port>?ign_set_control"

# Start live monitor or detached broker
& $py $mon watch --port $port --label "bench"
& $py $mon ensure --port $port

# Bracket test output and trigger clean RTS reboot
& $py $mon mark "step-1" --port $port
& $py $mon tail --since-mark "step-1" --port $port
& $py $mon reboot --capture 4 --port $port
& $py $mon status
& $py $mon stop --port $port
```

Flash ESP8266 firmware through PlatformIO with zero-drop port handoff:

```powershell
$env:PLATFORMIO_EXTRA_SCRIPTS = "post:$HOME\.gemini\config\plugins\serial-monitor\tools\pio_hub4com_rfc2217.py"
pio run --disable-auto-clean -t upload --upload-port "rfc2217://<host>:<port>?ign_set_control"
```

---

## Configuration / Env Vars

- **`ANTIGRAVITY_APP_DATA_DIR` / `ANTIGRAVITY_EXECUTABLE_DATA_DIR`**: Base Antigravity data directory (defaults to `~/.gemini/antigravity` when unset). Sidecar state, bookmarks, runtime locks, and disk logs resolve under `<ANTIGRAVITY_APP_DATA_DIR>/sidecar_data/serial-monitor/monitor/data`. Non-foreign `ANTIGRAVITY_EXECUTABLE_DATA_DIR` values are honored by the sidecar and Python CLI (foreign plugin directories are ignored), while RAMDisk discovery ignores it and uses `CACHED_RAM_BUILD_DATA_DIR` or `ANTIGRAVITY_APP_DATA_DIR`.
- **`CACHED_RAM_BUILD_DATA_DIR`**: Overrides the `Antigravity-CachedRAMBuild` data directory queried for RAMDisk log placement (defaults to `<ANTIGRAVITY_APP_DATA_DIR>/sidecar_data/cached-ram-build/manager/data`). Unrelated plugin data-dir variables never redirect this lookup, and absent or dormant RAMDisk setups fall back silently to disk logs.
- **`SERIAL_MONITOR_PYTHON`**: Overrides automatic PlatformIO/uv/pipx Python interpreter discovery for the Node sidecar and test runner.
- **`SERIAL_MONITOR_SCRIPT`**: Optional override for the sidecar when spawning `serial_monitor.py`; stripped from the installed sidecar manifest by `Register-Plugin.ps1` copy mode and left explicit when developers configure custom script locations. Diagnostic PID probes and upload leases ignore overrides and always resolve the bundled `tools/serial_monitor.py`.
- **`AGY_SERIAL_PORT`**: Default `--port` URL/COM target for CLI commands when `--port` is omitted.
- **`ORIG_ESPTOOL_PATH`**: Optional fallback path used by standalone esptool wrapper tests when PlatformIO packages are absent.

---

## Testing

Run the full programmatic suite (encoding/BOM checks, PowerShell AST, JS/Python syntax, registration + standalone release zip verification, Python core/IPC/RAMDisk suites, Node sidecar API/stream/UI/browser tests, and screenshot dry-run verification):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\Run-ProgrammaticChecks.ps1
```

Supported flags:

- `-Only <suites>`: Comma-separated list of sub-suites (EncodingAndSyntax, Registration, PythonCore, PythonIpcCli, PythonRamdisk, SidecarApi, StreamManager, UiApp, BrowserUi, ScreenshotCheck, or aliases Python, Sidecar).
- `-Order <mode>` / `-OrderSeed <int>`: Controls intra-file test ordering (shuffle, reverse, or canonical; defaults to shuffle with an auto-generated replay seed).
- `-NoRamTemp`: Disables automatic CRB RAMDisk scratch redirection and keeps system temporary directories.
- `-MaxWorkers <int>` (or `AGY_TEST_MAX_WORKERS`): Overrides automatic CPU/SMT-aware parallel worker sizing.
- `-Sequential` (alias `-Serial`): Disables parallel sub-suite execution; reserved strictly for triaging or reproducing failures rather than routine verification.
- `-CiOnly`: Reserved for GitHub Actions CI (`windows-latest`) to restrict execution to host-independent suites; local development runs the full suite by default.
- `-QuietPass` / `-JsonReport <path>`: Suppresses verbose logs on passing suites and writes structured timing telemetry.

Performance targets enforce at most 60 s per sub-suite in parallel (45 s when timed in isolation during optimization) and a 180 s soft total limit (exempt when average parallel utilization exceeds 85%). See [TESTING_STANDARDS.md](https://github.com/Adam5Wu/Antigravity-PluginCommon/blob/main/TESTING_STANDARDS.md) for shared runner, scratch isolation, and GitHub Actions lint conventions.

---

## Troubleshooting

- **Missing shared submodule error on repo clone**: Run `git submodule update --init --recursive` before running tests or registering from a source checkout. Release zip installs bundle needed runtime modules directly and do not require git submodules.
- **TCP connection refused or timed out**: Verify `hub4com` is listening on the target port and Windows Firewall allows inbound LAN traffic to that port. Always append `?ign_set_control` to RFC2217 URLs.
- **Broker shows Unresponsive**: Stop the stale broker via the two-click Stop button in the UI or `serial_monitor.py stop --port "<port>"`, then re-attach.
- **Upload returns exit code 2 (`Failed to acquire exclusive upload lease`)**: Ensure no direct terminal is holding the port outside the broker, and check `serial_monitor.py status`.

---

## Uninstall

Stop any active serial monitor brokers first. If you registered with `-LinkSource`, unlink the `tools` directory junction safely before deleting the plugin directory (or re-run `Register-Plugin.ps1` in copy mode first) so PowerShell never recurses into your source checkout:

```powershell
$pluginRoot = "$HOME\.gemini\config\plugins\serial-monitor"
$mon = Join-Path $pluginRoot 'tools\serial_monitor.py'
if (Test-Path -LiteralPath $mon) { & "$HOME\.platformio\penv\Scripts\python.exe" $mon stop --all }
$tools = Join-Path $pluginRoot 'tools'
if ((Test-Path -LiteralPath $tools) -and ((Get-Item -LiteralPath $tools -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    [IO.Directory]::Delete($tools, $false)
}
if (Test-Path -LiteralPath $pluginRoot) { Remove-Item -LiteralPath $pluginRoot -Recurse -Force }
```

---

## License

Licensed under the MIT License — see [LICENSE](LICENSE).
