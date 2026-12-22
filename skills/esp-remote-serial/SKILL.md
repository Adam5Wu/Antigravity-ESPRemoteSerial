---
name: esp-remote-serial
description: Cooperative remote serial flashing (hub4com / RFC2217) and live multi-client 74880-baud UART monitoring for ESP8266 PlatformIO development in Antigravity on Windows. Activate when flashing ESP8266 firmware over rfc2217://, monitoring serial boot/runtime logs, rebooting boards over RTS, or opening the Serial Monitor side panel.
---

# ESP8266 Remote Serial Flashing & Monitoring (`serial-monitor`)

Provides high-speed ESP8266 serial flashing over `hub4com` (`com2tcp-rfc2217`), a cooperative multi-client serial monitor broker (`serial_monitor.py`), and the **Serial Monitor** Auxiliary Side Pane for Google Antigravity on Windows.

> For deep protocol/IPC internals and module contracts, see [`docs/ARCHITECTURE.md`](../../docs/ARCHITECTURE.md) and [`README.md`](../../README.md).

---

## 1. Opening the Side Panel & Resolving Saved Targets

### Open the Auxiliary Side Pane UI
Surface a clickable pill in chat to open or toggle the **Serial Monitor** panel:

```markdown
[Serial Monitor](sidecar://serial-monitor/monitor/)
```

### Resolve Saved Target Bookmarks & Nicknames
The sidecar persists saved board endpoints and nicknames in:

`$HOME\.gemini\antigravity\sidecar_data\serial-monitor\monitor\data\state.json`

Read this file first whenever the user refers to a board by nickname (e.g., `"Bench ESP01"`) without specifying an `rfc2217://` URL or `COM` port. Each `.targets` entry has `{ "targetKey", "portUrl", "baud", "nickname" }`.

---

## 2. Bundled Tooling & Core Rules (Windows + PlatformIO)

Relative to this `SKILL.md` (`<plugin-root>\skills\esp-remote-serial\SKILL.md`), the helpers live in `<plugin-root>\tools\`:

- `<plugin-root>\tools\pio_hub4com_rfc2217.py` — PlatformIO SCons post-script & standalone `esptool.py` wrapper for `hub4com`.
- `<plugin-root>\tools\serial_monitor.py` — Cooperative multi-client `74880`-baud serial broker CLI (backed by `tools\_serial_monitor\`).

**Operational Rules**:
1. **Never install `com0com` or use vanilla `esptool` / `pio device monitor`**: Non-admin Windows workstations cannot install kernel COM drivers, and `com2tcp-rfc2217` is single-client exclusive in 7-bit NVT mode without `pio_hub4com_rfc2217.py`.
2. **Always append `?ign_set_control`** to `rfc2217://<host>:<port>` URLs (`rfc2217://<host>:<port>?ign_set_control`).
3. **Python interpreter**: Run both scripts with PlatformIO's Python (includes `pyserial`), e.g. `$HOME\.platformio\penv\Scripts\python.exe` (or `$HOME\scoop\persist\uv\tools\versions\platformio\Scripts\python.exe` / `%APPDATA%\uv\tools\platformio\Scripts\python.exe`).
4. **Optional `AGY_SERIAL_PORT`**: Set `$env:AGY_SERIAL_PORT = "rfc2217://<host>:<port>?ign_set_control"` to provide a default `--port` when `--port` / `-p` is omitted on `serial_monitor.py` subcommands.

---

## 3. Live Serial Monitoring (`74880` Baud)

ESP8266 ROM boot logs (`boot: (3,6)`, `(1,7)`, crash backtraces) and `ESP8266_RTOS_SDK` output default to **`74880` baud**. Always go through `serial_monitor.py`:

- **Shared single-port owner**: Fans logs out over loopback to multiple conversations + the UI sidecar, stores IPC state/locks invariantly in `<DATA_DIR>\runtime\`, routes logs to `<RamRoot>\plugins\serial-monitor\logs\` (`· RAM`) when `cached-ram-build` is active & idle (with automatic failover to `<DATA_DIR>\logs\`, `· Disk`), and exits cleanly when Antigravity closes or after `60s` idle.
- **Mid-upload & unresponsive semantics**: If started while an upload holds `upload_*.lock`, the broker waits passively in `leased` state until flashing completes. If a broker fails `ping` and shows as `unresponsive` in `status` / UI, commands fail fast — run `serial_monitor.py stop --port ...` (or click 2-click **Stop** in the UI) to clean it up.
- **Start `watch` FIRST as a Daemon**: Antigravity terminates child process trees of short-lived (`IsDaemon = false`) tool commands when they exit. Start `watch` first with `IsDaemon = true`, `WaitMsBeforeAsync = 500`, and `toolSummary = "Serial monitor (<host>:<port>)"` (or use `ensure` if you only need a non-streaming detached broker).

```powershell
$py   = "$HOME\.platformio\penv\Scripts\python.exe"
$mon  = "$HOME\.gemini\config\plugins\serial-monitor\tools\serial_monitor.py"
$port = "rfc2217://<host>:<port>?ign_set_control"

# 1. Start live watcher daemon FIRST (IsDaemon=true, WaitMsBeforeAsync=500)
& $py $mon watch --port $port --label "my-project"
# Or ensure detached broker is running without streaming stdout:
& $py $mon ensure --port $port

# 2. Bracket a test action to inspect only newly emitted logs
& $py $mon mark "test-step" --port $port
# ... trigger device or HTTP action ...
& $py $mon tail --since-mark "test-step" --port $port

# 3. Common control & inspection subcommands
& $py $mon tail --lines 50 --port $port       # Read recent lines
& $py $mon reboot --capture 4 --port $port    # Clean RTS reboot into (3,6) + capture 4s boot log
& $py $mon pause --port $port                 # Temporarily release serial port (default 300s timeout)
& $py $mon resume --port $port                # Re-acquire paused serial port immediately
& $py $mon status                             # Inspect active brokers, watchers, and marks
& $py $mon stop --port $port                  # Stop broker (`--all` stops all active brokers)
```

---

## 4. High-Speed ESP8266 Flashing (`pio_hub4com_rfc2217.py`)

`pio_hub4com_rfc2217.py` patches `pyserial`/`esptool` RFC 2217 bugs and acquires an exclusive `UploadPortLease` from any running `serial_monitor.py` broker (deferring `--after hard_reset` to `no_reset` and triggering a `74880`-baud `RTS` reset on lease release so ROM boot logs are captured from byte 0). If the lease fails or bundled `serial_monitor.py` cannot be imported, it **fails fast with exit code `2`** without invoking `esptool` — check `serial_monitor.py status` or run `serial_monitor.py stop --port "<port>"` and retry.

- **Upload Baud**: Configure `upload_speed = 2000000` in `platformio.ini` (verified `com2tcp-rfc2217` ceiling with `0.00%` divisor error on ESP8266's `80 MHz` UART clock; `>= 2,048,000` is rejected by Windows UART drivers; fall back to `921600` for older USB-UART bridges). PlatformIO has no `PLATFORMIO_UPLOAD_SPEED` env override or CLI flag.
- **Pass `--disable-auto-clean`**: Prevents PlatformIO's config checksum from wiping `.pio\build\<env>\` when `PLATFORMIO_EXTRA_SCRIPTS` is set only for upload.

```powershell
$env:PLATFORMIO_EXTRA_SCRIPTS = "post:$HOME\.gemini\config\plugins\serial-monitor\tools\pio_hub4com_rfc2217.py"

pio run --disable-auto-clean -t upload   --upload-port "rfc2217://<host>:<port>?ign_set_control"
pio run --disable-auto-clean -t uploadfs --upload-port "rfc2217://<host>:<port>?ign_set_control"
pio run --disable-auto-clean -t erase    --upload-port "rfc2217://<host>:<port>?ign_set_control"

# Direct esptool commands (flash_id, read_mac, etc.)
& $py "$HOME\.gemini\config\plugins\serial-monitor\tools\pio_hub4com_rfc2217.py" `
    --chip esp8266 --port "rfc2217://<host>:<port>?ign_set_control" --baud 921600 flash_id
```

---

## 5. Connectivity Troubleshooting

- **`Could not open ..., the port doesn't exist`**:
  - Test TCP reachability: `& $py -c "import socket; socket.create_connection(('<host>', <port>), timeout=3)"`.
  - Silent TCP SYN timeouts from a Windows VM or dev host typically indicate a Windows Firewall inbound rule / vSwitch ACL blocking TCP `<port>` on the `hub4com` host, or another raw terminal holding single-client `com2tcp-rfc2217`.
