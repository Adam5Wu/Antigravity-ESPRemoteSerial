"""Win32 process identity, GetProcessTimes liveness verification, and IDE host watchdog helpers."""

from __future__ import annotations

import ctypes
import os
from contextlib import suppress
from ctypes import wintypes

from .paths import normalize_start_ft


class _FILETIME(ctypes.Structure):
    _fields_ = [
        ("dwLowDateTime", wintypes.DWORD),
        ("dwHighDateTime", wintypes.DWORD),
    ]


def _kernel32():
    k32 = ctypes.windll.kernel32
    if not getattr(k32, "_agy_configured", False):
        k32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
        k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
        k32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.c_void_p]
        k32.Process32FirstW.restype = wintypes.BOOL
        k32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.c_void_p]
        k32.Process32NextW.restype = wintypes.BOOL
        k32.GetCurrentProcess.argtypes = []
        k32.GetCurrentProcess.restype = wintypes.HANDLE
        k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        k32.OpenProcess.restype = wintypes.HANDLE
        k32.GetProcessTimes.argtypes = [
            wintypes.HANDLE,
            ctypes.POINTER(_FILETIME),
            ctypes.POINTER(_FILETIME),
            ctypes.POINTER(_FILETIME),
            ctypes.POINTER(_FILETIME),
        ]
        k32.GetProcessTimes.restype = wintypes.BOOL
        k32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        k32.WaitForSingleObject.restype = wintypes.DWORD
        k32.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
        k32.TerminateProcess.restype = wintypes.BOOL
        k32.CloseHandle.argtypes = [wintypes.HANDLE]
        k32.CloseHandle.restype = wintypes.BOOL
        k32._agy_configured = True
    return k32


def _parse_valid_pid(pid: object) -> int | None:
    if isinstance(pid, (bool, float)):
        return None
    try:
        pid_int = int(pid)
    except (TypeError, ValueError):
        return None
    return pid_int if pid_int > 0 else None


def _read_handle_start_filetime_utc(k32, handle: int) -> str | None:
    ct = _FILETIME()
    et = _FILETIME()
    kt = _FILETIME()
    ut = _FILETIME()
    if not k32.GetProcessTimes(handle, ctypes.byref(ct), ctypes.byref(et), ctypes.byref(kt), ctypes.byref(ut)):
        return None
    ticks = (int(ct.dwHighDateTime) << 32) | int(ct.dwLowDateTime)
    return str(ticks)


def get_process_start_filetime_utc(pid: object = None) -> str | None:
    """Return Win32 GetProcessTimes creation timestamp as an exact decimal-string FILETIME, or None if dead."""
    if os.name != "nt":
        return None
    k32 = _kernel32()
    if pid is None:
        return _read_handle_start_filetime_utc(k32, k32.GetCurrentProcess())
    pid_int = _parse_valid_pid(pid)
    if pid_int is None:
        return None
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    SYNCHRONIZE = 0x00100000
    handle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, False, pid_int)
    if not handle:
        return None
    try:
        if k32.WaitForSingleObject(handle, 0) == 0:
            return None
        return _read_handle_start_filetime_utc(k32, handle)
    finally:
        k32.CloseHandle(handle)


def is_verified_process_alive(pid: object, expected_start_ft: object) -> bool:
    """Return True iff `pid` is currently running and matches non-empty `expected_start_ft` on Windows."""
    pid_int = _parse_valid_pid(pid)
    if pid_int is None:
        return False
    if os.name != "nt":
        try:
            os.kill(pid_int, 0)
            return True
        except OSError:
            return False
    expected = normalize_start_ft(expected_start_ft)
    if not expected:
        return False
    actual = get_process_start_filetime_utc(pid_int)
    return actual is not None and actual == expected


def terminate_verified_process(pid: object, expected_start_ft: object, wait_sec: float = 2.0) -> bool:
    """
    Zero-TOCTOU termination: open ONE handle with QUERY | TERMINATE | SYNCHRONIZE,
    verify GetProcessTimes on that exact handle against non-empty `expected_start_ft`, then TerminateProcess.
    """
    if os.name != "nt":
        return False
    pid_int = _parse_valid_pid(pid)
    if pid_int is None:
        return False
    expected = normalize_start_ft(expected_start_ft)
    if not expected:
        return False
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    PROCESS_TERMINATE = 0x0001
    SYNCHRONIZE = 0x00100000
    k32 = _kernel32()
    handle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, False, pid_int)
    if not handle:
        return False
    try:
        if k32.WaitForSingleObject(handle, 0) == 0:
            return True
        actual = _read_handle_start_filetime_utc(k32, handle)
        if actual is None or actual != expected:
            return False
        k32.TerminateProcess(handle, 1)
        rc = k32.WaitForSingleObject(handle, max(0, int(wait_sec * 1000)))
        return rc == 0
    finally:
        k32.CloseHandle(handle)


def find_antigravity_host_process() -> tuple[int | None, str | None]:
    """
    Walk the Win32 ancestor chain of the current process to locate the owning Antigravity IDE/LS process.
    Prefers the outermost `antigravity.exe` ancestor, falling back to `language_server*.exe`.
    """
    if os.name != "nt":
        return None, None
    with suppress(Exception):
        TH32CS_SNAPPROCESS = 0x00000002

        class PROCESSENTRY32W(ctypes.Structure):
            _fields_ = [
                ("dwSize", wintypes.DWORD),
                ("cntUsage", wintypes.DWORD),
                ("th32ProcessID", wintypes.DWORD),
                ("th32DefaultHeapID", ctypes.c_size_t),
                ("th32ModuleID", wintypes.DWORD),
                ("cntThreads", wintypes.DWORD),
                ("th32ParentProcessID", wintypes.DWORD),
                ("pcPriClassBase", ctypes.c_long),
                ("dwFlags", wintypes.DWORD),
                ("szExeFile", wintypes.WCHAR * 260),
            ]

        k32 = _kernel32()
        snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
        if not snap or snap == wintypes.HANDLE(-1).value:
            return None, None
        try:
            procs: dict[int, tuple[int, str]] = {}
            pe = PROCESSENTRY32W()
            pe.dwSize = ctypes.sizeof(PROCESSENTRY32W)
            if k32.Process32FirstW(snap, ctypes.byref(pe)):
                while True:
                    procs[int(pe.th32ProcessID)] = (int(pe.th32ParentProcessID), pe.szExeFile)
                    if not k32.Process32NextW(snap, ctypes.byref(pe)):
                        break
        finally:
            k32.CloseHandle(snap)

        cur = os.getpid()
        visited: set[int] = set()
        agy_match: tuple[int, str] | None = None
        ls_match: tuple[int, str] | None = None
        while cur and cur not in visited and cur in procs:
            visited.add(cur)
            ppid, exe = procs[cur]
            low = exe.lower()
            if low == "antigravity.exe":
                agy_match = (cur, exe)
            elif low.startswith("language_server") and ls_match is None:
                ls_match = (cur, exe)
            cur = ppid

        if agy_match:
            return agy_match
        if ls_match:
            return ls_match
    return None, None


def open_process_synchronize_handle(pid: int) -> int | None:
    """Open a Win32 SYNCHRONIZE handle to `pid` (returns None if process already exited or inaccessible)."""
    pid_int = _parse_valid_pid(pid)
    if os.name != "nt" or pid_int is None:
        return None
    SYNCHRONIZE = 0x00100000
    k32 = _kernel32()
    handle = k32.OpenProcess(SYNCHRONIZE, False, pid_int)
    if not handle:
        return None
    if k32.WaitForSingleObject(handle, 0) == 0:
        k32.CloseHandle(handle)
        return None
    return int(handle)


def probe_pid_json(pid: object) -> dict:
    """Probe `pid` and return strict JSON-serializable result for `_probe-pid`."""
    pid_int = _parse_valid_pid(pid)
    if pid_int is None:
        return {"ok": False, "startFileTimeUtc": None}
    ft = get_process_start_filetime_utc(pid_int)
    if ft:
        return {"ok": True, "startFileTimeUtc": ft}
    return {"ok": False, "startFileTimeUtc": None}
