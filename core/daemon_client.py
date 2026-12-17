#!/usr/bin/env python3
"""Cross-platform resident micro-kernel daemon client (macOS Unix Socket 0600 + Windows Named Pipe).

Zero external dependencies (Python stdlib only).
Provides transparent 100x fast-path RPC + single-TCC-authorization sharing across
Antigravity, Magpie, Claude Code, Codex, and CLI callers, with graceful fallback
to direct subprocess invocation whenever the daemon is unavailable.
"""

from __future__ import annotations

import hashlib
import json
import os
import socket
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

IS_WINDOWS = os.name == "nt"


def default_daemon_socket_path() -> Path:
    env_sock = os.environ.get("GEMINI_DESKTOP_SOCKET", "").strip()
    if env_sock:
        return Path(env_sock)
    return Path.home() / ".local" / "state" / "gemini-desktop" / "bridge.sock"


def default_windows_pipe_name() -> str:
    env_pipe = os.environ.get("GEMINI_DESKTOP_PIPE", "").strip()
    if env_pipe:
        return env_pipe
    user = os.environ.get("USERNAME", "user").strip() or "user"
    safe = "".join(ch if ch.isalnum() or ch in ("-", "_") else "_" for ch in user)
    return rf"\\.\pipe\gemini-desktop-bridge-{safe}"


def daemon_disabled() -> bool:
    return os.environ.get("GEMINI_DESKTOP_NO_DAEMON", "").strip().lower() in ("1", "true", "yes")


def _binary_sha256(path: Path) -> str:
    try:
        h = hashlib.sha256()
        with path.open("rb") as fh:
            for chunk in iter(lambda: fh.read(65536), b""):
                h.update(chunk)
        return h.hexdigest()[:16]
    except OSError:
        return ""


def _call_unix_socket(sock_path: Path, payload: dict[str, Any], timeout_sec: float) -> tuple[bool, int, str]:
    if not sock_path.exists():
        return False, 0, ""
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.settimeout(0.35)
        s.connect(str(sock_path))
        s.settimeout(max(2.0, timeout_sec + 2.0))
        wire = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
        s.sendall(wire)
        chunks: list[bytes] = []
        while True:
            b = s.recv(65536)
            if not b:
                break
            chunks.append(b)
            if b"\n" in b:
                break
        raw = b"".join(chunks).decode("utf-8", errors="replace").strip()
        if not raw:
            return False, 0, ""
        obj = json.loads(raw)
        return True, int(obj.get("exit_code", 0)), str(obj.get("stdout", ""))
    except Exception:
        return False, 0, ""
    finally:
        try:
            s.close()
        except Exception:
            pass


def _call_windows_pipe(pipe_name: str, payload: dict[str, Any], timeout_sec: float) -> tuple[bool, int, str]:
    """Connect to Windows Named Pipe using stdlib open() with short availability check."""
    if not IS_WINDOWS:
        return False, 0, ""
    try:
        import ctypes
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.WaitNamedPipeW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32]
        kernel32.WaitNamedPipeW.restype = ctypes.c_int
        if not kernel32.WaitNamedPipeW(pipe_name, 250):
            return False, 0, ""
        wire = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
        with open(pipe_name, "r+b", buffering=0) as fh:
            fh.write(wire)
            fh.flush()
            chunks: list[bytes] = []
            deadline = time.monotonic() + max(2.0, timeout_sec + 2.0)
            while time.monotonic() < deadline:
                chunk = fh.read(65536)
                if not chunk:
                    break
                chunks.append(chunk)
                if b"\n" in chunk:
                    break
        raw = b"".join(chunks).decode("utf-8", errors="replace").strip()
        if not raw:
            return False, 0, ""
        obj = json.loads(raw)
        return True, int(obj.get("exit_code", 0)), str(obj.get("stdout", ""))
    except Exception:
        return False, 0, ""


def call_daemon(cmd: str, args: list[str] | None = None, *, timeout_sec: float = 45.0) -> tuple[bool, int, str]:
    """Try invoking the resident desktop micro-kernel. Returns (handled, exit_code, stdout)."""
    if daemon_disabled():
        return False, 0, ""
    payload = {"cmd": cmd, "args": list(args or []), "timeout_sec": float(timeout_sec)}
    if IS_WINDOWS:
        return _call_windows_pipe(default_windows_pipe_name(), payload, timeout_sec)
    return _call_unix_socket(default_daemon_socket_path(), payload, timeout_sec)


def ping_daemon() -> dict[str, Any] | None:
    handled, code, out = call_daemon("ping", [], timeout_sec=2.0)
    if not handled or code != 0 or not out:
        return None
    try:
        data = json.loads(out)
        if isinstance(data, dict) and data.get("ok"):
            return data
    except Exception:
        pass
    return None


def ensure_daemon_running(helper_bin: Path, *, wait_sec: float = 1.5) -> dict[str, Any] | None:
    """Ensure the resident helper daemon is running and matches the current helper binary hash."""
    if daemon_disabled() or not helper_bin or not helper_bin.is_file():
        return None

    hash_file = (
        (Path(os.environ.get("LOCALAPPDATA") or Path.home()) / "antigravity-turbo" / "daemon.sha256")
        if IS_WINDOWS
        else Path(str(default_daemon_socket_path()) + ".sha256")
    )
    cur_hash = _binary_sha256(helper_bin)
    prev_hash = ""
    try:
        if hash_file.is_file():
            prev_hash = hash_file.read_text(encoding="utf-8").strip()
    except OSError:
        pass

    pong = ping_daemon()
    if pong is not None:
        if not cur_hash or cur_hash == prev_hash:
            return pong
        if not prev_hash:
            try:
                hash_file.parent.mkdir(parents=True, exist_ok=True)
                hash_file.write_text(cur_hash + "\n", encoding="utf-8")
            except OSError:
                pass
            return pong
        # Helper binary was upgraded — gracefully rotate daemon
        call_daemon("shutdown", [], timeout_sec=2.0)
        time.sleep(0.15)

    try:
        hash_file.parent.mkdir(parents=True, exist_ok=True)
        if cur_hash:
            hash_file.write_text(cur_hash + "\n", encoding="utf-8")
    except OSError:
        pass

    if IS_WINDOWS:
        cmd = [str(helper_bin), "daemon", "--pipe", default_windows_pipe_name()]
        flags = (
            getattr(subprocess, "CREATE_NO_WINDOW", 0)
            | getattr(subprocess, "DETACHED_PROCESS", 0)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        )
        try:
            subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=flags,
                close_fds=True,
            )
        except OSError:
            return None
    else:
        sock = default_daemon_socket_path()
        sock.parent.mkdir(parents=True, exist_ok=True)
        cmd = [str(helper_bin), "daemon", "--socket", str(sock)]
        try:
            subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
                close_fds=True,
            )
        except OSError:
            return None

    deadline = time.monotonic() + max(0.3, wait_sec)
    while time.monotonic() < deadline:
        pong = ping_daemon()
        if pong is not None:
            return pong
        time.sleep(0.04)
    return None
