# Setting Up `hub4com` (`com2tcp-rfc2217`) on the USB Host (Windows)

When running Google Antigravity inside a non-Administrator Windows VM (Hyper-V, VMware, Windows Sandbox) or a separate Windows workstation while physical ESP8266 boards attach to another Windows host, [hub4com](https://sourceforge.net/projects/com0com/files/hub4com/) exposes physical COM ports over TCP using **RFC 2217** (including dynamic baud switching and DTR/RTS auto-reset control lines).

Unlike kernel-mode virtual COM port drivers such as com0com, **no Administrator privileges or drivers are required on the Antigravity client machine** — the bundled Python helpers speak RFC 2217 directly in user space over TCP.

---

## Prerequisites on the USB Host

1. Download **hub4com** from the [com0com / hub4com project](https://sourceforge.net/projects/com0com/files/hub4com/) (runs purely in user space with no signed kernel driver needed to bridge a physical COM port to TCP).
2. Plug in your ESP8266 board / USB-UART adapter (CH340, CP2102N, FT232, etc.) and note its port name in **Device Manager** (for example COM4).

---

## Starting the RFC 2217 Bridge

Use `com2tcp-rfc2217.bat` (shipped alongside hub4com) to expose the physical COM port on a TCP port (for example 3030):

```bat
com2tcp-rfc2217.bat \\.\COM4 3030
```

> [!TIP]
> Always use the `\\.\COM<N>` Windows device namespace (required for COM10 and above, and works identically for COM1–COM9).

To host multiple ESP8266 boards on the same USB host, launch one bridge instance per board on separate TCP ports:

```bat
start "ESP8266-1 (COM4)" com2tcp-rfc2217.bat \\.\COM4 3030
start "ESP8266-2 (COM7)" com2tcp-rfc2217.bat \\.\COM7 3031
```

---

## Windows Firewall / Hyper-V vSwitch Access

Allow inbound TCP connections for your chosen port(s) on the **USB host**:

```powershell
# Run in an elevated PowerShell on the USB host machine
New-NetFirewallRule `
    -DisplayName "hub4com RFC2217 (TCP 3030-3035)" `
    -Direction Inbound `
    -Protocol TCP `
    -LocalPort 3030-3035 `
    -Action Allow `
    -Profile Private
```

Verify TCP reachability from your Antigravity Windows client:

```powershell
python -c "import socket; s = socket.create_connection(('192.168.1.50', 3030), timeout=3); print('OK:', s.getpeername()); s.close()"
```

---

## Client-Side RFC 2217 Compatibility (`pio_hub4com_rfc2217.py`)

Stock pyserial and PlatformIO esptool hit four protocol and timing issues against the hub4com bridge: DTR/RTS handshake locking (`?ign_set_control`), Telnet binary mode negotiation, redundant port reconfiguration round-trips on timeout changes, and split NodeMCU reset packets. `tools/pio_hub4com_rfc2217.py` and `tools/serial_monitor.py` handle all four transparently on the Antigravity client side — see [ARCHITECTURE.md](ARCHITECTURE.md) for the full technical breakdown.

---

## ESP8266 Baud Rates (`74880` Monitor / `2000000` Upload)

- **Boot & Console Monitoring (`74880` baud)**:
  - With a standard 26 MHz crystal, the ESP8266 ROM bootloader emits reset reason and boot mode diagnostics at **74880 baud** (also the default console rate in ESP8266 RTOS SDK). The bridge forwards arbitrary non-standard Win32 baud rates like 74880 cleanly.
- **High-Speed Flashing (`2,000,000` baud)**:
  - Hardware stress-testing over the bridge confirmed zero-error flashing up to **2,000,000 baud** (`921600`, `1000000`, `1152000`, `1500000`, `1843200`, `2000000`).
  - Both ESP8266's 80 MHz UART clock and modern USB-UART bridges (CH340, CP2102N, FT232H) have zero divisor error at 2,000,000 baud (rates at or above 2,048,000 are rejected by common Windows USB-UART drivers on tested adapters). Set `upload_speed = 2000000` in your project `platformio.ini` (or fall back to `921600` on older USB-UART bridges).
