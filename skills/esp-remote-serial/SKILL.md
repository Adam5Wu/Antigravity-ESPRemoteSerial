---
name: esp-remote-serial
description: Cooperative remote serial flashing (hub4com / RFC2217) and live multi-client 74880-baud UART monitoring for ESP8266 PlatformIO development in Antigravity on Windows. Activate when flashing ESP8266 firmware over rfc2217://, monitoring serial boot/runtime logs, rebooting boards over RTS, or opening the Serial Monitor side panel.
---

# ESP8266 Remote Serial Flashing & Monitoring (`serial-monitor`)

Provides high-speed ESP8266 serial flashing over hub4com (`com2tcp-rfc2217`), a cooperative multi-client serial monitor broker (`serial_monitor.py`), and the **Serial Monitor** Auxiliary Side Pane for Google Antigravity on Windows.

> For protocol internals, security boundaries, and module contracts, see [Architecture](../../docs/ARCHITECTURE.md), [Security](../../docs/SECURITY.md), and [README](../../README.md).

---

## 1. Opening the Side Panel & Resolving Saved Targets

### Open the Auxiliary Side Pane UI

Surface a clickable pill in chat to open or toggle the **Serial Monitor** panel:

```markdown
[Serial Monitor](sidecar://serial-monitor/monitor/)
```

### Resolve Saved Target Bookmarks & Nicknames

Sidecar state resolves under `ANTIGRAVITY_APP_DATA_DIR` (falling back to `$HOME\.gemini\antigravity` when unset):

```text
<ANTIGRAVITY_APP_DATA_DIR>\sidecar_data\serial-monitor\monitor\data\state.json
```

Read that file first whenever the user refers to a board by nickname (for example "Bench ESP01") without specifying an RFC2217 URL or COM port. Each saved entry provides `targetKey`, `portUrl`, `baud`, and `nickname`.

---

## 2. Bundled Tooling & Core Rules (Windows + PlatformIO)

Relative to this skill (`<plugin-root>\skills\esp-remote-serial\SKILL.md`), the helpers live in `<plugin-root>\tools\`:

- `tools\pio_hub4com_rfc2217.py`: PlatformIO SCons post-script and standalone esptool wrapper for hub4com.
- `tools\serial_monitor.py`: Cooperative multi-client 74880-baud serial broker CLI backed by `_serial_monitor`.

**Operational Rules**:
1. Never install kernel COM drivers like com0com or invoke raw esptool / pio device monitor against com2tcp-rfc2217 without the wrapper; non-admin Windows lacks driver privileges and raw clients corrupt or contend over the socket.
2. Always append `?ign_set_control` to remote URLs (`rfc2217://<host>:<port>?ign_set_control`).
3. Run both scripts with PlatformIO Python (which includes pyserial), or configure `SERIAL_MONITOR_PYTHON` if using a custom venv.
4. Optionally set `AGY_SERIAL_PORT` to omit `--port` on routine CLI invocations.

---

## 3. Live Serial Monitoring (74880 Baud)

ESP8266 ROM boot logs and RTOS SDK output default to 74880 baud. Always go through the broker CLI:

- Shared single-port owner fans output over loopback to multiple conversations and the UI sidecar, keeps IPC/locks in `<DATA_DIR>\runtime\`, routes logs to RAMDisk when `Antigravity-CachedRAMBuild` (`CACHED_RAM_BUILD_DATA_DIR`) is active and idle with automatic failover to `<DATA_DIR>\logs\`, and exits cleanly when Antigravity closes or after idle timeout.
- Start `watch` first as a background daemon (`IsDaemon = true`, `WaitMsBeforeAsync = 500`, `toolSummary = "Serial monitor (<host>:<port>)"`), or use `ensure` for detached monitoring.

```powershell
$py   = "$HOME\.platformio\penv\Scripts\python.exe"
$mon  = "$HOME\.gemini\config\plugins\serial-monitor\tools\serial_monitor.py"
$port = "rfc2217://<host>:<port>?ign_set_control"

# 1. Start live watcher daemon first (IsDaemon=true) or detached ensure
& $py $mon watch --port $port --label "my-project"
& $py $mon ensure --port $port

# 2. Bracket test output and inspect recent lines
& $py $mon mark "test-step" --port $port
& $py $mon tail --since-mark "test-step" --port $port
& $py $mon tail --lines 50 --port $port

# 3. Clean RTS reboot, pause/resume, status, stop
& $py $mon reboot --capture 4 --port $port
& $py $mon pause --port $port
& $py $mon resume --port $port
& $py $mon status
& $py $mon stop --port $port
```

---

## 4. High-Speed ESP8266 Flashing

The upload wrapper fixes pyserial/esptool RFC2217 bugs and acquires an exclusive upload lease from any running broker (deferring reset to a synchronized 74880-baud RTS pulse on lease release so byte-0 ROM boot logs are never dropped). If the lease fails or bundled imports break, it exits immediately with code 2 without invoking esptool.

Set `upload_speed = 2000000` in `platformio.ini` (verified `com2tcp-rfc2217` ceiling; fall back to 921600 for older USB-UART bridges) and pass `--disable-auto-clean` when setting `PLATFORMIO_EXTRA_SCRIPTS` only during upload:

```powershell
$env:PLATFORMIO_EXTRA_SCRIPTS = "post:$HOME\.gemini\config\plugins\serial-monitor\tools\pio_hub4com_rfc2217.py"

pio run --disable-auto-clean -t upload   --upload-port "rfc2217://<host>:<port>?ign_set_control"
pio run --disable-auto-clean -t uploadfs --upload-port "rfc2217://<host>:<port>?ign_set_control"
pio run --disable-auto-clean -t erase    --upload-port "rfc2217://<host>:<port>?ign_set_control"

& $py "$HOME\.gemini\config\plugins\serial-monitor\tools\pio_hub4com_rfc2217.py" `
    --chip esp8266 --port "rfc2217://<host>:<port>?ign_set_control" --baud 921600 flash_id
```

---

## 5. Connectivity Troubleshooting

- If opening the port fails immediately or times out, verify TCP reachability to `<host>:<port>` and check Windows Firewall / vSwitch rules on the `hub4com` host, and confirm no external serial terminal is holding the single-client socket.
- If a broker shows as unresponsive, stop it with `serial_monitor.py stop --port "<port>"` (or the UI's two-click Stop control) before re-attaching.
