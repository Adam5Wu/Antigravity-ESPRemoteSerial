#!/usr/bin/env python3
"""
Cooperative multi-client ESP8266 serial monitor broker & watcher for RFC2217 (hub4com) and COM ports on Windows.

Thin public facade over `tools/_serial_monitor/`. Re-exports `UploadPortLease` (for `pio_hub4com_rfc2217.py`
and external tooling) and `main` (CLI entrypoint).
"""

from __future__ import annotations

import os
import sys

_TOOLS_DIR = os.path.dirname(os.path.abspath(__file__))
if _TOOLS_DIR not in sys.path:
    sys.path.insert(0, _TOOLS_DIR)

from _serial_monitor import UploadPortLease, main  # noqa: E402

__all__ = ["UploadPortLease", "main"]

if __name__ == "__main__":
    sys.exit(main())
