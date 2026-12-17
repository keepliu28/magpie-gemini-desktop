"""Cross-platform helpers for Antigravity Turbo (macOS + Windows, stdlib only)."""
from __future__ import annotations

import ctypes
import os
import subprocess
import sys
import tempfile
from pathlib import Path

IS_WINDOWS = os.name == "nt"

if not IS_WINDOWS:
    import fcntl  # type: ignore[import-not-found]
else:
    import msvcrt  # type: ignore[import-not-found]


def default_state_dir() -> Path:
    env_dir = os.environ.get("GEMINI_APP_RUN_STATE_DIR", "").strip()
    if env_dir:
        return Path(env_dir)
    if IS_WINDOWS:
        base = os.environ.get("LOCALAPPDATA") or tempfile.gettempdir()
        return Path(base) / "antigravity-turbo" / "state"
    return Path("/tmp/gemini-app-run-state")


def norm_path_key(raw: str | Path) -> str:
    """Canonical path key for equality/prefix checks across macOS and Windows."""
    s = str(raw or "").strip()
    if not s:
        return ""
    try:
        resolved = os.path.realpath(s)
    except OSError:
        resolved = os.path.abspath(s)
    if IS_WINDOWS:
        resolved = os.path.normcase(os.path.normpath(resolved))
        # Preserve drive root like 'e:\\' while trimming trailing sep on subdirs
        if len(resolved) > 3 and resolved.endswith("\\"):
            resolved = resolved.rstrip("\\")
    else:
        resolved = os.path.normpath(resolved)
    return resolved


def is_subpath(child: str | Path, parent: str | Path) -> bool:
    c = norm_path_key(child)
    p = norm_path_key(parent)
    if not c or not p:
        return False
    if c == p:
        return True
    sep = "\\" if IS_WINDOWS else "/"
    prefix = p if p.endswith(sep) else p + sep
    return c.startswith(prefix)


def safe_relpath(target: str | Path, base: str | Path) -> str | None:
    try:
        return os.path.relpath(str(target), str(base))
    except ValueError:
        return None


def pid_alive(pid: int) -> bool:
    try:
        n = int(pid)
    except (TypeError, ValueError):
        return False
    if n <= 0:
        return False
    if IS_WINDOWS:
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        ERROR_ACCESS_DENIED = 5
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
        kernel32.OpenProcess.restype = ctypes.c_void_p
        kernel32.GetExitCodeProcess.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32)]
        kernel32.GetExitCodeProcess.restype = ctypes.c_int
        kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
        kernel32.CloseHandle.restype = ctypes.c_int
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, n)
        if not handle:
            err = ctypes.get_last_error()
            return err == ERROR_ACCESS_DENIED
        try:
            code = ctypes.c_uint32(0)
            if kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return code.value == STILL_ACTIVE
            return False
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(n, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def flock_exclusive(fh, *, nonblocking: bool = False) -> None:
    """Acquire an exclusive lock on an open file handle. Raises BlockingIOError if nonblocking and contended."""
    if not IS_WINDOWS:
        flags = fcntl.LOCK_EX | (fcntl.LOCK_NB if nonblocking else 0)
        fcntl.flock(fh.fileno(), flags)
        return
    # Ensure the file has at least 1 byte to lock at offset 0.
    fh.seek(0)
    try:
        size = os.fstat(fh.fileno()).st_size
    except OSError:
        size = 0
    if size == 0:
        try:
            fh.write(b"\0" if "b" in getattr(fh, "mode", "") else " ")
            fh.flush()
        except OSError:
            pass
    fh.seek(0)
    if nonblocking:
        try:
            msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError as exc:
            raise BlockingIOError(str(exc)) from exc
        return
    import time as _time
    while True:
        try:
            fh.seek(0)
            msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
            return
        except OSError:
            _time.sleep(0.05)


def flock_unlock(fh) -> None:
    if not IS_WINDOWS:
        try:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
        except OSError:
            pass
        return
    try:
        fh.seek(0)
        msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
    except OSError:
        pass


def build_cli_cmd(cli_bin: Path, extra_args: list[str]) -> list[str]:
    """Build subprocess argv capable of invoking extensionless Python scripts on Windows."""
    if IS_WINDOWS:
        suffix = cli_bin.suffix.lower()
        if suffix in (".exe", ".com"):
            return [str(cli_bin), *extra_args]
        if suffix in (".cmd", ".bat"):
            return ["cmd", "/c", str(cli_bin), *extra_args]
        # Extensionless python script (gemini-app-run) or .py
        return [sys.executable, str(cli_bin), *extra_args]
    if not os.access(cli_bin, os.X_OK):
        return [sys.executable, str(cli_bin), *extra_args]
    return [str(cli_bin), *extra_args]


def find_windows_gemini_exe() -> Path | None:
    if not IS_WINDOWS:
        return None
    local = Path(os.environ.get("LOCALAPPDATA") or (Path.home() / "AppData" / "Local"))
    candidates = [
        local / "Google" / "Gemini" / "Gemini.exe",
        local / "Programs" / "Gemini" / "Gemini.exe",
    ]
    for c in candidates:
        if c.is_file():
            return c
    base = local / "Google" / "Gemini"
    if base.is_dir():
        def _ver_key(p: Path) -> tuple[int, ...]:
            parts = p.name.removeprefix("app-").split(".")
            return tuple(int(x) if x.isdigit() else 0 for x in parts)
        for app_dir in sorted(base.glob("app-*"), key=_ver_key, reverse=True):
            exe = app_dir / "Gemini.exe"
            if exe.is_file():
                return exe
    return None


def is_gemini_app_running() -> bool:
    try:
        if IS_WINDOWS:
            proc = subprocess.run(
                ["tasklist", "/FI", "IMAGENAME eq Gemini.exe", "/FO", "CSV", "/NH"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=3,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            return "gemini.exe" in (proc.stdout or "").lower()
        proc = subprocess.run(["pgrep", "-x", "Gemini"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
        return proc.returncode == 0
    except Exception:
        return False


def configure_utf8_stdio() -> None:
    """Force UTF-8 on stdio streams on Windows to avoid GBK decode/encode failures."""
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            if hasattr(stream, "reconfigure"):
                stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
