---
name: esp-remote-serial
description: Cooperative remote serial flashing (hub4com / RFC2217) and live multi-client 74880-baud UART monitoring for ESP8266 PlatformIO development in Antigravity on Windows. Activate when flashing ESP8266 firmware over rfc2217://, monitoring serial boot/runtime logs, rebooting boards over RTS, or opening the Serial Monitor side panel.
---

# ESP8266 Remote Serial Flashing & Monitoring (`serial-monitor`)

Provides high-speed ESP8266 serial flashing over hub4com (`com2tcp-rfc2217`), a cooperative multi-client serial monitor broker (`serial_monitor.py`), and the **Serial Monitor** Auxiliary Side Pane for Google Antigravity on Windows.

> For protocol internals, security boundaries, and full install/testing reference, see [Architecture](../../docs/ARCHITECTURE.md), [Security](../../docs/SECURITY.md), and [README](../../README.md).

---

## Opening the Side Panel & Resolving Saved Targets

### Open the Auxiliary Side Pane UI

Surface a clickable pill in chat to open or toggle the **Serial Monitor** panel:

```markdown
[Serial Monitor](sidecar://serial-monitor/monitor/)
```

### Resolve Saved Target Bookmarks & Nicknames

Sidecar state resolves under `ANTIGRAVITY_APP_DATA_DIR` (falling back to `$HOME\.gemini\antigravity` when unset) or a non-foreign `ANTIGRAVITY_EXECUTABLE_DATA_DIR` (paths targeting other plugins are ignored):

```text
<ANTIGRAVITY_APP_DATA_DIR>\sidecar_data\serial-monitor\monitor\data\state.json
```

Read that file first whenever the user refers to a board by nickname (for example "Bench ESP01") without specifying an RFC2217 URL or COM port. Each saved entry provides `targetKey`, `portUrl`, `baud`, and `nickname`.

---

## Bundled Tooling & Core Rules (Windows + PlatformIO)

Relative to this skill (`<plugin-root>\skills\esp-remote-serial\SKILL.md`), the helpers live in `<plugin-root>\tools\`:

- `tools\pio_hub4com_rfc2217.py`: PlatformIO SCons post-script and standalone esptool wrapper for hub4com.
- `tools\serial_monitor.py`: Cooperative multi-client 74880-baud serial broker CLI backed by `_serial_monitor`.

Resolve `<plugin-root>` from the active Antigravity plugins directory (`$HOME\.gemini\config\plugins\serial-monitor` by default), and locate Python with `pyserial` via `SERIAL_MONITOR_PYTHON` or PlatformIO's environment (`$env:PLATFORMIO_CORE_DIR\penv\Scripts\python.exe`, falling back to `$HOME\.platformio\penv\Scripts\python.exe`, uv, or pipx).

**Operational Rules**:
1. Never install kernel COM drivers like com0com or invoke raw esptool / pio device monitor against com2tcp-rfc2217 without the wrapper; non-admin Windows lacks driver privileges and raw clients corrupt or contend over the socket.
2. Always append `?ign_set_control` to remote URLs (`rfc2217://<host>:<port>?ign_set_control`).
3. Optionally set `AGY_SERIAL_PORT` to omit `--port` on routine CLI invocations.

---

## Live Serial Monitoring (74880 Baud)

ESP8266 ROM boot logs and RTOS SDK output default to 74880 baud. Always go through the broker CLI (`tools\serial_monitor.py`):

- Shared single-port owner fans output over loopback to multiple conversations and the UI sidecar, keeps IPC/locks in the resolved runtime dir, routes logs to RAMDisk when Antigravity-CachedRAMBuild (`CACHED_RAM_BUILD_DATA_DIR`) is active and idle with automatic failover to disk logs, and exits cleanly when Antigravity closes or after idle timeout.
- Start `watch` first as a background daemon (`IsDaemon = true`, `WaitMsBeforeAsync = 500`, `toolSummary = "Serial monitor (<host>:<port>)"`), or use `ensure` for detached monitoring.
- Use `mark` / `tail --since-mark`, `reboot --capture`, `status`, `pause`, `resume`, and `stop` as documented in [README](../../README.md#usage).

---

## High-Speed ESP8266 Flashing

The upload wrapper (`tools\pio_hub4com_rfc2217.py`) fixes pyserial/esptool RFC2217 bugs and acquires an exclusive upload lease from any running broker (deferring reset to a synchronized 74880-baud RTS pulse on lease release so byte-0 ROM boot logs are never dropped). If the lease fails or bundled imports break, it exits immediately with code 2 without invoking esptool.

Set `upload_speed = 2000000` in `platformio.ini` (fall back to 921600 for older USB-UART bridges) and pass `--disable-auto-clean` when setting `PLATFORMIO_EXTRA_SCRIPTS` during upload; see [README](../../README.md#usage) for exact commands (or invoke `pio_hub4com_rfc2217.py` directly for standalone esptool operations such as `flash_id`).

---

## Connectivity Troubleshooting

- If opening the port fails immediately or times out, verify TCP reachability to the host/port, check Windows Firewall / vSwitch rules on the `hub4com` host, and confirm no external serial terminal is holding the single-client socket.
- If a broker shows as unresponsive, stop it via `serial_monitor.py stop --port "<port>"` (or the UI's two-click Stop control) before re-attaching.
