# Antigravity-ESPRemoteSerial Architecture (`v2.0.0`)

This document is the single technical reference for **Antigravity-ESPRemoteSerial**: its RFC 2217 flashing fixes, cooperative multi-client serial broker, IPC and RAMDisk storage layout, Win32 process lifecycle checks, and Auxiliary Side Pane UI sidecar.

---

## 1. End-to-End System Topology

```mermaid
flowchart LR
    subgraph AGY["Google Antigravity (Windows, Non-Admin)"]
        UI["Serial Monitor Aux Pane\n(app.js / styles.css)"]
        SC["Node.js Sidecar (8 ESM modules)\nuiApi.mjs / streamManager.mjs / session.mjs / brokerIpc.mjs"]
        A1["Agent Conversation A\n(serial_monitor.py watch / mark / tail)"]
        A2["Agent Conversation B\n(pio run -t upload via pio_hub4com_rfc2217.py)"]
        B["Detached Broker Daemon\n(serial_monitor.py -> _serial_monitor.daemon)"]
    end

    subgraph IPC["Invariant Runtime & Logs"]
        RT["<DATA_DIR>\\runtime\\\nmon_<sha1>.json, spawn_<sha1>.lock, upload_<sha1>.lock"]
        RAM["<RamRoot>\\plugins\\serial-monitor\\\nlogs/*.log (· RAM) + .locks/<pid>-<ft>.json"]
        DISK["<DATA_DIR>\\logs\\*.log (· Disk)"]
    end

    subgraph HW["Hardware Host (Remote LAN or Local USB)"]
        H["hub4com (com2tcp-rfc2217)\nor Local Windows COMx"]
        ESP["ESP8266 Board\n(74880 boot / up to 2,000,000 flash)"]
        H <-->|"UART + NodeMCU DTR/RTS"| ESP
    end

    UI <-->|"HTTP /api/* + long-poll /api/stream"| SC
    SC <-->|"TCP 127.0.0.1 (structured_events: true)"| B
    A1 <-->|"TCP 127.0.0.1 (plain text stream)"| B
    A2 <-->|"1. UploadPortLease (upload_*.lock + lease_port)"| B
    B --- RT
    B --- RAM
    B -.->|"Automatic failover"| DISK
    B <-->|"Passive UART @ 74880 bd + deferred RTS reset"| H
    A2 -.->|"2. Patched RFC 2217 Flash @ up to 2,000,000 bd"| H
```

---

## 2. The Four `hub4com` RFC 2217 Client-Side Fixes (`tools/pio_hub4com_rfc2217.py`)

Stock `pyserial` (`3.5`) and PlatformIO's `esptool.py` encounter four protocol and timing bugs when speaking to `hub4com`'s `com2tcp-rfc2217.bat` bridge. `pio_hub4com_rfc2217.py` acts both as a PlatformIO SCons post-script (`Import("env"); pio_env = globals()["env"]`, redirecting `$ESPTOOL` and `$ERASETOOL`) and as a direct `esptool.py` wrapper to solve all four in user space:

| # | Bug in Vanilla `pyserial` / `esptool` | Symptom Against `hub4com` | Client-Side Fix in `pio_hub4com_rfc2217.py` |
| :--- | :--- | :--- | :--- |
| **1** | **Missing `?ign_set_control` URL flag** | `pyserial` stalls waiting for `SET-CONTROL` acknowledgments omitted by `hub4com` on line-state queries. | Standardizes `rfc2217://<host>:<port>?ign_set_control` everywhere (auto-appended by `targets.mjs:ensureIgnSetControl()` in the UI/sidecar). |
| **2** | **Unnegotiated Telnet `TRANSMIT-BINARY` (Option `0`)** | `pyserial` initializes `we-BINARY` and `they-BINARY` as `INACTIVE`, leaving `com2tcp-rfc2217` in 7-bit NVT ASCII mode where `0x0D` (`CR`) bytes in SLIP packets are translated to `0x0D 0x00`, causing `Invalid head of packet (0x72)` right after stub upload. | Patches `rfc2217.Serial.open()` to actively request bidirectional Telnet `BINARY` (`Option 0`), wait up to `2.0s` for activation, and set a `0.2s` socket timeout for prompt `close()`. Also applied passively in `_serial_monitor/daemon.py:open_serial_passive()`. |
| **3** | **Redundant `_reconfigure_port()` on `timeout` edits** | `esptool.py` reassigns `port.timeout` twice per SLIP command, triggering `pyserial`'s `_reconfigure_port()` to re-send 5 RFC 2217 control packets with `150ms` waits even though read `timeout` is client-side (`Queue.get`) — adding ~27s overhead on a 512 KB upload (~39.4s vs. ~11.6s). | Patches `rfc2217.Serial._reconfigure_port()` to cache `(baudrate, bytesize, parity, stopbits, rtscts, xonxoff)` in `_cached_rfc2217_hw_cfg` and return immediately when only client read `timeout` changes. |
| **4** | **Split TCP packets during NodeMCU `DTR`/`RTS` auto-reset** | `ClassicReset` calls `_setDTR(True)` then `_setRTS(False)`. Over network RTT, both signals are asserted simultaneously across two TCP segments, turning off both NPN transistors so `RST` releases `HIGH` while `GPIO0` is `HIGH` — booting normal flash `(3,6)` instead of UART bootloader `(1,7)`. | Patches `esptool.reset.ClassicReset.__call__()` to fuse `SET_CONTROL_DTR_ON` and `SET_CONTROL_RTS_OFF` Telnet subnegotiations into a single `socket.sendall()` TCP segment. |

---

## 3. Cooperative Broker & `UploadPortLease` Architecture (`tools/serial_monitor.py` + `tools/_serial_monitor/`)

### 3.1 Package Layout

`tools/serial_monitor.py` is a thin ~45-line CLI facade that prepends `tools/` to `sys.path`, re-exports `UploadPortLease` for `pio_hub4com_rfc2217.py`, and delegates to `tools/_serial_monitor/`. The underscore prefix prevents shadowing `import serial_monitor` when `pio_hub4com_rfc2217.py` or external scripts place `tools/` on `sys.path`:

| Module | Layer | Responsibilities |
| :--- | :--- | :--- |
| `tools/serial_monitor.py` | Entrypoint facade | Re-exports `UploadPortLease`, exposes CLI `main()`. |
| `_serial_monitor/__init__.py` | Package init | Exports `FACADE_SCRIPT_PATH`, `UploadPortLease`, `main`. |
| `_serial_monitor/paths.py` | Stdlib only | Resolves `<DATA_DIR>`, `<DATA_DIR>\runtime\`, `<DATA_DIR>\logs\`, canonical target keys, SHA-1 digests (`16` hex chars), `FACADE_SCRIPT_PATH`, and protocol sentinels. |
| `_serial_monitor/win32_proc.py` | Stdlib only | `GetProcessTimes` (`startFileTimeUtc`) verification, zero-TOCTOU `terminate_verified_process()`, `find_antigravity_host_process()`, `open_process_synchronize_handle()`, and `probe_pid_json()`. |
| `_serial_monitor/ramdisk.py` | Stdlib only | Discovers `cached-ram-build` `config.json`, validates RAMDisk eligibility, manages owner-verified `.locks/<pid>-<ft>.json` files, sweeps dead locks, and sends `/ipc/notify`. |
| `_serial_monitor/ipc.py` | Stdlib only | Win32 `msvcrt.locking` `FileLock`, TCP keepalive/JSON helpers, `list_active_monitors()`, `ensure_broker()` (spawns `FACADE_SCRIPT_PATH`), `resolve_running_monitor()`, `stop_monitor_entry()`, `UploadPortLease`, and `remove_state_file_if_owned()`. |
| `_serial_monitor/daemon.py` | Lazy `pyserial` | `SerialBrokerDaemon`, `Subscriber`, `open_serial_passive()`, `pulse_rts_reset()`, rolling log writer, RAMDisk-to-disk failover, and opt-in structured event framing. |
| `_serial_monitor/cli.py` | Stdlib + lazy daemon | Subcommands (`watch`/`start`, `ensure`, `status`, `mark`, `tail`, `reboot`, `pause`, `resume`, `stop`, `_broker`, and hidden stdlib-only `_probe-pid`). `cmd_reboot` imports `open_serial_passive` lazily only when no broker is active, so `_probe-pid` never imports `pyserial`. |

### 3.2 `UploadPortLease` Handoff & Exit Code `2` Fail-Fast Semantics

Because `hub4com` (`com2tcp-rfc2217`) and Windows `COMx` ports allow only one open client, `pio_hub4com_rfc2217.py` wraps every `esptool` invocation in `UploadPortLease`:

1. **Cross-upload mutex**: `UploadPortLease.acquire()` takes an OS-level non-blocking file lock (`msvcrt.locking`) on `<DATA_DIR>\runtime\upload_<sha1>.lock` (default timeout `300s`), serializing concurrent uploads across conversations.
2. **Broker state probe**: Under `spawn_<sha1>.lock`, it reads `mon_<sha1>.json`:
   - `FileNotFoundError`: No broker is active; upload proceeds under `upload_<sha1>.lock` alone (`broker_active = False`). (If a broker is spawned *during* the upload, `SerialBrokerDaemon._connect_serial_if_needed()` probes `upload_<sha1>.lock` and waits passively in `leased` state until the upload completes.)
   - `(json.JSONDecodeError, ValueError)` or verified-dead PID: Cleans up the stale state file safely and proceeds.
   - **Transient `PermissionError` / `OSError`**: Retries up to 4 times (`3 × 50ms`), then raises `RuntimeError` — **never** unlinking a potentially live broker's state file.
3. **Connection-tied `lease_port` + deferred reset**:
   - Opens a TCP connection to the broker's loopback control port and sends `{"cmd": "lease_port", "reason": "esptool", "pid": ..., "timeout": 300.0}`.
   - The broker closes its serial handle, transitions to `state: "leased"`, emits a `[BROKER_STATE]` event to opted-in UI subscribers, and holds the lease open on that TCP socket. If the uploader crashes (`EOF`), the broker detects socket close and re-acquires the port immediately.
   - While `broker_active` is `True`, `_defer_after_reset_arg()` rewrites `--after hard_reset` (or implicit default) to `--after no_reset` so `esptool` does not pulse `RTS` at upload baud (`2,000,000`).
   - On `release(reset=True)` (when `esptool` succeeded and reset was deferred), the uploader sends `{"cmd": "release_port", "reset": true}`. The broker transitions to `resuming`, re-opens the port passively at `74880` baud, and pulses `RTS` (`DTR=False, RTS=True` for `100ms` -> `RTS=False`) — capturing `100%` of the ESP8266 ROM boot header from byte 0.
4. **Exit code `2` fail-fast**: If bundled `serial_monitor.py` fails to import, `mon_*.json` hits a persistent `OSError`, or `lease_port` fails/rejects (for example on an unresponsive broker), `pio_hub4com_rfc2217.py` exits immediately with **exit code `2`** without invoking `esptool`, preventing single-client port collisions.

### 3.3 Unresponsive Broker Handling

When `list_active_monitors()` / `listActiveBrokers()` finds a `mon_*.json` whose loopback `ping` (`350ms` timeout) fails or times out, it verifies whether `(pid, startFileTimeUtc)` is still alive:
- **Dead process**: Unlinks `mon_*.json` (and matching `ram_lock_file` if owned) cleanly.
- **Alive process**: Preserves the entry with `"state": "unresponsive"` and `"unresponsive": true`.
- `ensure_broker()`, `resolve_running_monitor(allow_unresponsive=False)` (`mark`, `pause`, `resume`, `reboot`), `cmd_watch`, and sidecar `connect()` / `ensureBroker()` all **fail fast** on unresponsive brokers instead of spinning or timing out. Only `stop` and `tail` (and the UI **Stop** control) operate on unresponsive entries.

---

## 4. Invariant IPC Layout, `v2.0.0` `subscribe` Protocol & RAMDisk Failover

### 4.1 `<DATA_DIR>\runtime\` Invariant Layout

All cross-process discovery and locking files resolve strictly from `ANTIGRAVITY_APP_DATA_DIR` (default `~/.gemini/antigravity`) to:

```text
<ANTIGRAVITY_APP_DATA_DIR>\sidecar_data\serial-monitor\monitor\data\
├── state.json                    # UI target bookmarks, nicknames, lastSelectedTargetKey, sortBy/sortDir
├── logs\
│   └── <target>_<sha1[:8]>.log   # Disk fallback / default rolling UART logs (16 MB cap, .1 backup)
└── runtime\
    ├── mon_<sha1[:16]>.json      # Active broker descriptor (pid, startFileTimeUtc, ctrl_host, ctrl_port, ...)
    ├── spawn_<sha1[:16]>.lock    # Mutex serializing broker startup & UploadPortLease state lookup
    └── upload_<sha1[:16]>.lock   # Mutex serializing concurrent esptool uploads per target
```

`paths.py:resolve_data_dir()` intentionally ignores `ANTIGRAVITY_EXECUTABLE_DATA_DIR`, and `paths.mjs:buildCliChildEnv()` strips `ANTIGRAVITY_EXECUTABLE_DATA_DIR` when spawning Python CLIs so cross-plugin sidecar environments or build-wrapper `TEMP`/`TMP` redirections cannot split IPC state across directories.

### 4.2 `v2.0.0` Opt-In Structured `subscribe` Protocol

The broker control socket speaks newline-delimited JSON for short commands (`ping`, `pause`, `resume`, `mark`, `reboot`, `stop`) and long-lived streams (`subscribe`, `lease_port`).

In `v2.0.0`, human-readable `.log` files and CLI `watch`/`tail` streams stay completely clean while UI sidecar sessions receive deterministic state transitions:

1. **Client opt-in**:
   - CLI `watch` omits `structured_events` (`false`): receives JSON ack, replayed log lines, live log lines, and `=== [BROKER_STOPPED] ===` on intentional stop.
   - Sidecar `StreamSession` (`session.mjs`) sends `"structured_events": true` in its `subscribe` request (with an explicit `ackTimeoutMs = 5000` connect/ack guard).
2. **Broker out-of-band frames (sent only to `structured_events == True` subscribers, never written to `.log`)**:
   - `=== [BROKER_REPLAY_END] ===`: Emitted immediately after historical `tail_lines` replay finishes and **before** `Subscriber` is appended to `_subscribers`, preventing live lines or state changes from interleaving during replay. If state changed during replay, a catching-up `[BROKER_STATE]` frame is emitted immediately afterward.
   - `=== [BROKER_STATE] {"state": "...", "log_storage": "...", "log_file": "...", "lease_holder": ...} ===`: Emitted on every actual transition of `(state, log_storage, log_file, lease_holder)` (`starting`, `streaming`, `reconnecting`, `leased`, `paused`, `resuming`) and on RAMDisk-to-disk failover.
3. **Zero replay state-clobber**: `session.mjs` never guesses broker state from log text regexes and never overwrites `brokerInfo.state` when receiving `device` lines.

### 4.3 Automatic RAMDisk (`· RAM`) / Disk (`· Disk`) Log Failover

When starting a broker, `_serial_monitor/ramdisk.py` checks `<ANTIGRAVITY_APP_DATA_DIR>\sidecar_data\cached-ram-build\manager\data\config.json`:
- If `cached-ram-build` has `state === "active"`, `pendingJob === null`, a valid non-`C:` `volume.driveLetter`, and valid `build.rootSubfolder`, the broker routes its rolling log (`16 MB` max with `.1` rotation) to `<RamRoot>\plugins\serial-monitor\logs\<target>_<sha1[:8]>.log` (`log_storage = "ramdisk"`, UI suffix `· RAM`).
- It writes an owner-tagged lock file `<RamRoot>\plugins\serial-monitor\.locks\<pid>-<startFileTimeUtc>.json` (atomically via `.tmp.<pid>.<tid>`), re-verifies eligibility against TOCTOU races (`verify_ramdisk_still_eligible`), sweeps dead locks, and notifies `cached-ram-build` via loopback `POST /ipc/notify`.
- If the RAMDisk is unmounted, removed, or throws an `OSError`/`ValueError` on write/flush/probe (`_handle_ramdisk_idle_probe` checks every `2.0s`), `_failover_to_disk_locked()` closes the RAM handle, unlinks the lock via `remove_ram_lock_if_owned()`, opens `<DATA_DIR>\logs\<target>.log` (`log_storage = "disk"`, UI suffix `· Disk`), updates `mon_*.json`, and emits `_emit_failover_notifications()` (`_broadcast` + `_broadcast_structured_state` + `notify_cached_ram_build`) strictly outside `self._log_lock` and `self._lock`.
- `remove_ram_lock_if_owned()` enforces both the strict path regex `[\\/]plugins[\\/]serial-monitor[\\/]\.locks[\\/](\d+)-(\d+)\.json$` and `{pid, startFileTimeUtc}` ownership before unlinking.

---

## 5. Win32 `SYNCHRONIZE` IDE Watchdog & `_probe-pid` Ownership Verification

1. **IDE Host Watchdog**: When `ensure_broker()` spawns a broker, `find_antigravity_host_process()` walks the Win32 `CreateToolhelp32Snapshot` ancestor chain preferring the outermost `antigravity.exe` (falling back to `language_server*.exe`). The daemon opens a `SYNCHRONIZE` handle (`open_process_synchronize_handle(host_pid)`) and monitors it on a daemon thread (`WaitForSingleObject(h_proc, 250)`), shutting down immediately when the IDE exits while preserving the broker across transient conversation/subagent exits.
2. **PID-Reuse Protection (`startFileTimeUtc`)**: Brokers record their exact 64-bit Win32 `GetProcessTimes` creation timestamp (`startFileTimeUtc`) in both `mon_<sha1>.json` and `.locks/<pid>-<ft>.json`.
   - Python checks `is_verified_process_alive()` and performs zero-TOCTOU `terminate_verified_process()` on a single handle (`QUERY_LIMITED_INFORMATION | TERMINATE | SYNCHRONIZE`) verifying `GetProcessTimes` before calling `TerminateProcess`.
   - The Node.js sidecar (`brokerIpc.mjs`) probes PIDs by spawning `[BUNDLED_SCRIPT_PATH, '_probe-pid', String(pid)]` (always `BUNDLED_SCRIPT_PATH`, stdlib-only without `pyserial`, expecting strict `{"ok": true, "startFileTimeUtc": "..."}`), falling back to PowerShell `Process.StartTime.ToFileTimeUtc()` only if `_probe-pid` fails or returns non-`ok` JSON.

---

## 6. Sidecar 8-Module ESM Layout, Wire Schema & UI Model

### 6.1 Sidecar Module Responsibilities (`sidecars/monitor/`)

| Module | Responsibilities & Key Exports |
| :--- | :--- |
| `paths.mjs` | `BUNDLED_SCRIPT_PATH`, `resolveAppDataDir()`, `resolveDataDir()`, `buildCliChildEnv()`, async deduplicated `discoverPythonExecutable()` (honors `SERIAL_MONITOR_PYTHON` before cache/in-flight promise), synchronous `resolveBrokerPaths()`. |
| `targets.mjs` | `DEFAULT_BAUD` (`74880`), `HttpError` (`status`), `parseValidBaud()` (`300..12,000,000`), `canonicalTargetKey()`, `ensureIgnSetControl()`, `describeEndpoint()`, `normalizeTargetInput()`, `normalizeSortConfig()`. |
| `brokerIpc.mjs` | `sendCtrlRequest()`, `listActiveBrokers()` (returns internal `snake_case` descriptors, preserves live unresponsive brokers), `findActiveBroker()`, `indexActiveBrokersByKey()`, `ensureBroker()` (reuses `ensure` JSON directly, rejects unresponsive brokers). |
| `session.mjs` | `StreamSession`, `parseBrokerLogLine()`, `serializeBrokerInfo()`, `[BROKER_REPLAY_END]` / `[BROKER_STATE]` / `[BROKER_STOPPED]` frame handling, `ackTimeoutMs` (`5000ms`), client lease map. |
| `streamManager.mjs` | `BrokerStreamManager` — unified `_snapshotActiveViewCursors()` and `_attachClientSession()` (validates broker before detaching previous active view), table-driven `executeAction()` (`stop`, `reboot`, `mark`, `pause`, `resume`), `_markClientSeen()` + TTL eviction (`15s` active lease, `15m` `knownClients` eviction), `closeAll()`. |
| `stateStore.mjs` | `writeAtomicJson()` (temp-file + `renameSync` + `catch` unlink), `createStateStore(stateFile)` with per-instance state, `upsertSavedTarget()` (`createdAt` preserved on rename; explicit `""` clears nickname), `deleteSavedTarget()`. |
| `uiApi.mjs` | Serves `/`, `/styles.css`, `/app.js` (`Cache-Control: no-store`, `?v=<mtimeMs>` cache-busting), `buildMergedTargets()`, and `/api/*` routes (`HttpError` -> `400`, broker failures -> `502`). |
| `main.mjs` | Thin composition root exporting `createSidecarApp()` and `startSidecar(options)` returning `{ app, server, webPort, streamManager, stateStore, close }`, with `loadSidecarSdk()` fallback. |

### 6.2 Canonical `camelCase` Wire Schema & Client-Only Sorting

- Raw `snake_case` broker fields (`ctrl_host`, `ctrl_port`, `watcher_count`, `lease_holder`, `lines_logged`, `bytes_rx`, `idle_seconds_remaining`, `started_at`, `log_file`, `log_storage`) stay internal to `brokerIpc.mjs`, `session.mjs`, and `streamManager.mjs`.
- At every HTTP/UI wire boundary (`/api/targets`, `/api/connect`, `/api/pin`, `/api/detach`, `/api/action`, `/api/stream`), `serializeBrokerInfo()` emits canonical `camelCase` only:
  `{ pid, state, unresponsive, baud, watcherCount, watchers, leaseHolder, linesLogged, bytesRx, idleSecondsRemaining, startedAt, logFile, logStorage }`.
- **Client-only sorting**: `POST /api/targets/sort` validates and persists `{ sortBy, sortDir }` (`'endpoint' | 'nickname'`, `'asc' | 'desc'`) and returns `{ ok: true, sortBy, sortDir }`. `app.js` sorts targets client-side (IPv4 numeric octets -> hostnames -> local `COM` ports, natural collator on nicknames).

### 6.3 UI State, Pinning, Unread Tracking & 2-Click Controls (`app.js` / `styles.css`)

- **Tab pinning & unread tracking**:
  - Each `clientId` holds at most one `activeView` tab plus any number of `pinned` background tabs (`Pin` button or chip right-click).
  - Switching tabs snapshots the previous `activeView` cursor (`lines_logged`, `seenDeviceCount`, `seenSeq`) before attaching to the new tab (`keepPinned: true`).
  - Background pinned (and unattached running) tabs show unread message pills (`chip-unread-pill`); re-attaching inserts an in-stream unread divider (`unreadDivider`) at the first unread device line and tracks scrollback unread count separately in `state.scrolledUnreadCount`.
  - Unresponsive chips detach any currently attached unpinned tab (`keepPinned: true`), reset the viewport, keep **Stop** enabled, and surface a recovery toast without issuing a doomed `/api/connect`.
- **Incremental filter counter & safe DOM/SVG**:
  - `enqueueLines()` updates `entry._matched`, `state.filterMatchCount`, and `state.filterTotalPool` incrementally on push and `MAX_CLIENT_LINES` (`5000`) eviction (respecting `clearedUpToSeq`); `renderFullViewport()` recomputes in one pass on filter/clear/session resets.
  - `h()` builds HTML nodes and `createPinSvg()` builds `<svg>` via `document.createElementNS('http://www.w3.org/2000/svg', ...)` + `setAttribute('class', ...)`.
- **2-click `Stop` confirmation & theme CSS**:
  - `createTwoClickControl()` arms **Stop** for `1.5s` (`250ms` accidental double-click guard, animated via `--two-click-ms`), disarming automatically on tab switch, disable, or when another confirm control arms.
  - `styles.css` drives chip/dot/pill colors from a shared `--state-color` custom property while preserving `.chip-dot.streaming`/`.unresponsive` halos and `.status-pill.state-idle` badge styling, synced automatically with Antigravity Light & Dark themes.
