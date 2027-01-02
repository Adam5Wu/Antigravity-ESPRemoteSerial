# Antigravity ESP Remote Serial (`serial-monitor`)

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

Download and unpack the standalone release zip from GitHub Releases (which flattens required shared runtime helpers with zero git dependency), optionally verify the archive checksum against `SHA256SUMS.txt`, and run the bundled registrar:

```powershell
Get-FileHash .\Antigravity-ESPRemoteSerial-v*.zip -Algorithm SHA256
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Register-Plugin.ps1
```

**Upgrading from an earlier `git clone` install**: Because `Register-Plugin.ps1` preserves `.git` folders, users who previously cloned directly into `$HOME\.gemini\config\plugins\serial-monitor` must stop active brokers (`serial_monitor.py stop --all`), delete that legacy clone directory first, and then run `Register-Plugin.ps1` from the unpacked release zip.

Pass `-PluginRoot <path>` to target a custom plugin location or `-Force` to overwrite a non-empty directory. For source checkouts, `-LinkSource` development mode, and automated verification, see `DEVELOPMENT.md` in the [source repository](https://github.com/Adam5Wu/Antigravity-ESPRemoteSerial/blob/main/DEVELOPMENT.md).

---

## Usage

Open the **Serial Monitor** panel in Antigravity (`sidecar://serial-monitor/monitor/`), or manage brokers from PowerShell.

Foreground live monitor (`watch` streams output continuously and blocks in the terminal until stopped or interrupted):

```powershell
$py   = "$HOME\.platformio\penv\Scripts\python.exe"
$mon  = "$HOME\.gemini\config\plugins\serial-monitor\tools\serial_monitor.py"
$port = "rfc2217://<host>:<port>?ign_set_control"

& $py $mon watch --port $port --label "bench"
```

Detached broker commands (return immediately while the background broker keeps owning the serial port):

```powershell
& $py $mon ensure --port $port
& $py $mon mark "step-1" --port $port
& $py $mon tail --since-mark "step-1" --port $port
& $py $mon reboot --capture 4 --port $port
& $py $mon pause --seconds 60 --port $port
& $py $mon resume --port $port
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

- **`ANTIGRAVITY_APP_DATA_DIR` / `ANTIGRAVITY_EXECUTABLE_DATA_DIR`**: Base Antigravity data directory (defaults to `~/.gemini/antigravity` when unset). Sidecar state, bookmarks, runtime locks, and disk logs resolve under `<ANTIGRAVITY_APP_DATA_DIR>/sidecar_data/serial-monitor/monitor/data`. `ANTIGRAVITY_EXECUTABLE_DATA_DIR` is honored unless it points to another plugin's `sidecar_data` directory, while RAMDisk discovery ignores it and queries `ANTIGRAVITY_APP_DATA_DIR` directly.
- **`SERIAL_MONITOR_PYTHON`**: Overrides automatic PlatformIO, uv, or pipx Python interpreter discovery for the Node sidecar.
- **`SERIAL_MONITOR_SCRIPT`**: Optional override for the sidecar when spawning `serial_monitor.py` when custom script locations are configured. Diagnostic PID probes and upload leases ignore overrides and always resolve the bundled `tools/serial_monitor.py`.
- **`AGY_SERIAL_PORT`**: Default `--port` URL/COM target for CLI commands when `--port` is omitted.

---

## Troubleshooting

- **TCP connection refused or timed out**: Verify `hub4com` is listening on the target port and Windows Firewall allows inbound LAN traffic to that port. Always append `?ign_set_control` to RFC2217 URLs.
- **Broker shows Unresponsive**: Stop the stale broker via the two-click Stop button in the UI or `serial_monitor.py stop --port "<port>"`, then re-attach.
- **Upload returns exit code 2 (`Failed to acquire exclusive upload lease`)**: Ensure no direct terminal is holding the port outside the broker, and check `serial_monitor.py status`.

---

## Uninstall

Stop any active serial monitor brokers first, then remove the installed plugin directory cleanly (and optionally delete saved state and logs under your Antigravity `sidecar_data\serial-monitor` folder):

```powershell
$pluginRoot = "$HOME\.gemini\config\plugins\serial-monitor"
$mon = Join-Path $pluginRoot 'tools\serial_monitor.py'
if (Test-Path -LiteralPath $mon) { & "$HOME\.platformio\penv\Scripts\python.exe" $mon stop --all }
if (Test-Path -LiteralPath $pluginRoot) { Remove-Item -LiteralPath $pluginRoot -Recurse -Force }
```

---

## License

Licensed under the MIT License — see [LICENSE](LICENSE).
