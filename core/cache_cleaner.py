#!/usr/bin/env python3
"""Cross-platform age-ordered cache cleaner for Gemini App's 100,000-file backup limit.

Automatically keeps mounted workspace roots below Gemini App's 100,000-file backup
circuit breaker by pruning ONLY deterministically regenerable dependency/build caches
(e.g., node_modules with package.json, .next, __pycache__, .pytest_cache, .turbo),
strictly ordered from OLDEST inactive project to newest, while protecting:
  1. Source code, user assets, databases, .git, .ga-brain, and any non-cache folders
  2. Currently active workspace / target directory
  3. Any project directory referenced by a live running OS process
  4. Any directory marked with .ag-turbo-keep or .keep-cache
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import shutil
import stat
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from platform_utils import (
    IS_WINDOWS,
    configure_utf8_stdio,
    default_state_dir,
    flock_exclusive,
    flock_unlock,
    is_subpath,
    norm_path_key,
)

GEMINI_BACKUP_HARD_LIMIT = 100_000
DEFAULT_HIGH_WATER_FILES = 85_000
DEFAULT_LOW_WATER_FILES = 68_000
DEFAULT_COUNT_TTL_SEC = 600
STALE_PASS1_DAYS = 7.0
COOL_PASS2_DAYS = 1.0
EMERGENCY_MIN_DAYS = 0.5  # 12h absolute floor even above 98k files
MIN_CANDIDATE_FILES = 50

FILE_ATTRIBUTE_REPARSE_POINT = 0x0400

# Pure regenerable tool caches (safe anywhere outside protected dirs)
PURE_CACHE_DIRS = frozenset(
    {
        "__pycache__",
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
        ".parcel-cache",
        ".turbo",
        ".vite",
        ".nuxt",
        ".svelte-kit",
        ".astro",
        ".pnpm-store",
    }
)

# Project-scoped dependency/build directories requiring a sibling project manifest
MARKER_CACHE_SPECS: dict[str, tuple[str, ...]] = {
    "node_modules": ("package.json",),
    ".next": ("package.json", "next.config.js", "next.config.mjs", "next.config.ts"),
    "target": ("Cargo.toml",),
    ".gradle": ("build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"),
}

ALL_CANDIDATE_NAMES = PURE_CACHE_DIRS | frozenset(MARKER_CACHE_SPECS.keys())

# Directories never pruned internally (though their files still count toward Gemini App's 100k limit)
NEVER_PRUNE_INSIDE = frozenset(
    {
        ".git",
        ".hg",
        ".svn",
        ".ga-brain",
        ".gemini",
        ".agents",
        ".claude",
        ".venv",
        "venv",
    }
)

KEEP_MARKERS = (".ag-turbo-keep", ".keep-cache")


def _is_link_or_reparse(entry: os.DirEntry[str]) -> bool:
    try:
        if entry.is_symlink():
            return True
        if IS_WINDOWS:
            st = entry.stat(follow_symlinks=False)
            attrs = getattr(st, "st_file_attributes", 0)
            if attrs & FILE_ATTRIBUTE_REPARSE_POINT:
                return True
    except OSError:
        return True
    return False


def _is_path_link_or_reparse(path: Path) -> bool:
    try:
        if path.is_symlink():
            return True
        if IS_WINDOWS:
            st = path.lstat()
            attrs = getattr(st, "st_file_attributes", 0)
            if attrs & FILE_ATTRIBUTE_REPARSE_POINT:
                return True
    except OSError:
        return True
    return False


def _count_tree_files_and_bytes(root: Path) -> tuple[int, int, float]:
    """Fast non-symlink-following file & byte counter. Returns (files, bytes, max_mtime)."""
    files = 0
    total_bytes = 0
    try:
        max_mtime = root.lstat().st_mtime
    except OSError:
        max_mtime = 0.0

    stack = [str(root)]
    while stack:
        cur = stack.pop()
        try:
            with os.scandir(cur) as it:
                for entry in it:
                    if _is_link_or_reparse(entry):
                        files += 1
                        continue
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(entry.path)
                        else:
                            files += 1
                            st = entry.stat(follow_symlinks=False)
                            total_bytes += st.st_size
                            if st.st_mtime > max_mtime:
                                max_mtime = st.st_mtime
                    except OSError:
                        continue
        except OSError:
            continue
    return files, total_bytes, max_mtime


def _estimate_project_last_active_ts(project_dir: Path, cache_dir: Path, cache_mtime: float) -> float:
    """Estimate when a developer/agent last actively worked on project_dir."""
    latest = cache_mtime
    try:
        st_self = cache_dir.lstat()
        if st_self.st_mtime > latest:
            latest = st_self.st_mtime
    except OSError:
        pass

    def _scan_shallow(folder: Path, max_entries: int = 80) -> None:
        nonlocal latest
        count = 0
        try:
            with os.scandir(str(folder)) as it:
                for entry in it:
                    if entry.name in ALL_CANDIDATE_NAMES or entry.name in NEVER_PRUNE_INSIDE:
                        continue
                    count += 1
                    if count > max_entries:
                        break
                    try:
                        st = entry.stat(follow_symlinks=False)
                        if st.st_mtime > latest:
                            latest = st.st_mtime
                    except OSError:
                        continue
        except OSError:
            return

    _scan_shallow(project_dir, max_entries=80)
    for sub_name in ("src", "app", "lib", "pages", "components", "server", "scripts", "core"):
        sub = project_dir / sub_name
        if sub.is_dir() and not _is_path_link_or_reparse(sub):
            _scan_shallow(sub, max_entries=50)
    return latest


def _has_keep_marker(cache_dir: Path, project_dir: Path) -> bool:
    for folder in (cache_dir, project_dir):
        for marker in KEEP_MARKERS:
            if (folder / marker).exists():
                return True
    return False


def _is_eligible_cache_dir(name: str, parent_dir: Path) -> bool:
    if name in PURE_CACHE_DIRS:
        return True
    markers = MARKER_CACHE_SPECS.get(name)
    if not markers:
        return False
    return any((parent_dir / m).is_file() for m in markers)


def _collect_running_process_command_lines() -> str:
    """Best-effort snapshot of active OS process command lines to avoid pruning live services."""
    try:
        if IS_WINDOWS:
            proc = subprocess.run(
                [
                    "powershell",
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    "Get-CimInstance Win32_Process | Select-Object -ExpandProperty CommandLine",
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=3,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            return (proc.stdout or "").lower()
        proc = subprocess.run(
            ["ps", "-axo", "command"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=2,
        )
        return proc.stdout or ""
    except Exception:
        return ""


def _project_used_by_live_process(project_dir: Path, proc_blob: str) -> bool:
    if not proc_blob:
        return False
    raw = str(project_dir)
    canon = norm_path_key(project_dir)
    if IS_WINDOWS:
        candidates = {
            raw.lower(),
            canon.lower(),
            raw.lower().replace("\\", "/"),
            canon.lower().replace("\\", "/"),
        }
        return any(c and c in proc_blob for c in candidates)
    return (raw and raw in proc_blob) or (canon and canon in proc_blob)


def scan_mount_and_candidates(mount_root: Path, *, now_ts: float | None = None) -> dict[str, Any]:
    """Single-pass scan of mount_root: counts ALL files (matching Gemini App backup scope)
    and collects eligible regenerable cache candidates with file counts & project age.
    """
    now = now_ts if now_ts is not None else time.time()
    total_files = 0
    candidates: list[dict[str, Any]] = []

    stack: list[tuple[str, bool]] = [(str(mount_root), True)]
    while stack:
        cur_str, allow_prune = stack.pop()
        cur_path = Path(cur_str)
        if allow_prune and any((cur_path / m).exists() for m in KEEP_MARKERS):
            allow_prune = False
        try:
            with os.scandir(cur_str) as it:
                for entry in it:
                    if _is_link_or_reparse(entry):
                        total_files += 1
                        continue
                    try:
                        is_dir = entry.is_dir(follow_symlinks=False)
                    except OSError:
                        continue
                    if not is_dir:
                        total_files += 1
                        continue

                    name = entry.name
                    sub_path = Path(entry.path)
                    if (
                        name in NEVER_PRUNE_INSIDE
                        or (sub_path / "pyvenv.cfg").is_file()
                        or (sub_path / "conda-meta").is_dir()
                    ):
                        # Still count files inside .git / virtualenvs because Gemini App backs up the whole folder
                        fc, _, _ = _count_tree_files_and_bytes(sub_path)
                        total_files += fc
                        continue

                    if allow_prune and name in ALL_CANDIDATE_NAMES and _is_eligible_cache_dir(name, cur_path):
                        cand_path = Path(entry.path)
                        fc, sz, cache_mtime = _count_tree_files_and_bytes(cand_path)
                        total_files += fc
                        if fc >= MIN_CANDIDATE_FILES and not _has_keep_marker(cand_path, cur_path):
                            last_active = _estimate_project_last_active_ts(cur_path, cand_path, cache_mtime)
                            idle_days = round(max(0.0, (now - last_active) / 86400.0), 2)
                            candidates.append(
                                {
                                    "path": str(cand_path),
                                    "project_dir": str(cur_path),
                                    "kind": name,
                                    "files": fc,
                                    "bytes": sz,
                                    "last_active_ts": round(last_active, 2),
                                    "idle_days": idle_days,
                                }
                            )
                        continue

                    stack.append((entry.path, allow_prune))
        except OSError:
            continue

    # Strictly oldest inactive project first; tie-break by largest file count
    candidates.sort(key=lambda c: (-float(c["idle_days"]), -int(c["files"]), c["path"]))
    return {
        "mount_dir": str(mount_root),
        "total_files": total_files,
        "candidates": candidates,
    }


def safe_rmtree_cache(target: Path) -> tuple[bool, str]:
    """Cross-platform safe removal that never follows Windows junctions and clears read-only bits."""
    if not target.exists() and not target.is_symlink():
        return True, ""
    if _is_path_link_or_reparse(target):
        try:
            if IS_WINDOWS and target.is_dir():
                os.rmdir(target)
            else:
                target.unlink()
            return True, ""
        except OSError as exc:
            return False, str(exc)

    def _onerror(func, path_str, exc_info):
        try:
            p = Path(path_str)
            if IS_WINDOWS and _is_path_link_or_reparse(p):
                try:
                    os.rmdir(path_str)
                    return
                except OSError:
                    os.unlink(path_str)
                    return
            os.chmod(path_str, stat.S_IWRITE | stat.S_IREAD | stat.S_IEXEC)
            func(path_str)
        except Exception:
            pass

    try:
        # Unlink any nested Windows junctions before rmtree so targets outside node_modules stay untouched
        if IS_WINDOWS:
            for root_s, dirs, _ in os.walk(str(target), topdown=True):
                for d in list(dirs):
                    dp = Path(root_s) / d
                    if _is_path_link_or_reparse(dp):
                        dirs.remove(d)
                        try:
                            os.rmdir(str(dp))
                        except OSError:
                            try:
                                os.unlink(str(dp))
                            except OSError:
                                pass
        shutil.rmtree(str(target), onerror=_onerror)
        return (not target.exists()), ("" if not target.exists() else f"Directory still exists: {target}")
    except Exception as exc:
        return False, str(exc)


def resolve_mount_for_dir(target_dir: str | Path, mounts: list[str] | None = None, state_dir: Path | None = None) -> Path | None:
    """Find the mounted parent root covering target_dir from explicit mounts or conv_pool.json."""
    st_dir = state_dir or default_state_dir()
    mount_list = list(mounts or [])
    if not mount_list:
        pool_file = st_dir / "conv_pool.json"
        if pool_file.is_file():
            try:
                raw = json.loads(pool_file.read_text(encoding="utf-8"))
                for entry in (raw.get("conversations") or {}).values():
                    if isinstance(entry, dict) and entry.get("mount_dir"):
                        m = str(entry["mount_dir"]).strip()
                        if m and m != "*":
                            mount_list.append(m)
            except Exception:
                pass
        if not mount_list:
            for bname in ("bridge_roots.json", "windows_bridge_roots.json"):
                bridge_file = st_dir / bname
                if not bridge_file.is_file():
                    continue
                try:
                    raw_b = json.loads(bridge_file.read_text(encoding="utf-8"))
                    items = raw_b.get("roots") if isinstance(raw_b, dict) else (raw_b if isinstance(raw_b, list) else [])
                    for m in (items or []):
                        if m and str(m).strip() != "*":
                            mount_list.append(str(m).strip())
                except Exception:
                    pass

    best: Path | None = None
    best_len = -1
    for m in set(mount_list):
        mp = Path(m)
        if mp.is_dir() and is_subpath(target_dir, mp):
            klen = len(norm_path_key(mp))
            if klen > best_len:
                best = mp
                best_len = klen
    return best


def _load_count_cache(cache_file: Path) -> dict[str, Any]:
    if not cache_file.is_file():
        return {}
    try:
        data = json.loads(cache_file.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _save_count_cache(cache_file: Path, data: dict[str, Any]) -> None:
    try:
        cache_file.parent.mkdir(parents=True, exist_ok=True)
        tmp = cache_file.with_name(f"{cache_file.name}.{os.getpid()}.tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        tmp.replace(cache_file)
    except OSError:
        pass


def _append_cleanup_log(state_dir: Path, record: dict[str, Any]) -> None:
    try:
        state_dir.mkdir(parents=True, exist_ok=True)
        log_path = state_dir / "cache_cleanup.jsonl"
        with log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(record, ensure_ascii=False) + "\n")
    except OSError:
        pass


def compute_mount_fingerprint(mount_root: Path) -> str:
    """O(1)-ish shallow fingerprint (<2ms) of mount_root + 1-level subdirs to avoid redundant 500ms+ os.walk."""
    parts: list[str] = []
    try:
        st_root = mount_root.lstat()
        parts.append(f"r:{st_root.st_mtime_ns}:{st_root.st_nlink}")
    except OSError:
        return ""
    try:
        with os.scandir(str(mount_root)) as it:
            entries = sorted(it, key=lambda e: e.name)
        parts.append(f"n:{len(entries)}")
        for entry in entries[:64]:
            if entry.name in NEVER_PRUNE_INSIDE or _is_link_or_reparse(entry):
                continue
            try:
                if entry.is_dir(follow_symlinks=False):
                    st = entry.stat(follow_symlinks=False)
                    parts.append(f"{entry.name}:{st.st_mtime_ns}")
            except OSError:
                continue
    except OSError:
        return ""
    return "|".join(parts)


def ensure_mount_under_limit(
    target_dir: str | Path,
    *,
    active_dir: str | Path | None = None,
    mounts: list[str] | None = None,
    mount_override: str | Path | None = None,
    high_water: int | None = None,
    low_water: int | None = None,
    ttl_sec: int | None = None,
    dry_run: bool = False,
    force_scan: bool = False,
    now_ts: float | None = None,
    check_processes: bool = True,
    state_dir: Path | None = None,
) -> dict[str, Any]:
    """Ensure the Gemini App mounted root containing target_dir stays safely under 100k files.

    Fast path: returns in <1ms if mount_file_counts.json was verified safe within ttl_sec.
    """
    st_dir = state_dir or default_state_dir()
    hw = int(high_water if high_water is not None else os.environ.get("AG_TURBO_CACHE_MAX_FILES", DEFAULT_HIGH_WATER_FILES))
    lw = int(low_water if low_water is not None else os.environ.get("AG_TURBO_CACHE_TARGET_FILES", DEFAULT_LOW_WATER_FILES))
    if lw >= hw:
        lw = max(1, int(hw * 0.8))
    ttl = int(ttl_sec if ttl_sec is not None else os.environ.get("AG_TURBO_CACHE_TTL_SEC", DEFAULT_COUNT_TTL_SEC))
    now = now_ts if now_ts is not None else time.time()

    mount_root = Path(mount_override) if mount_override else resolve_mount_for_dir(target_dir, mounts=mounts, state_dir=st_dir)
    if mount_root is None or not mount_root.is_dir():
        return {
            "ok": True,
            "action": "skipped_unmounted",
            "mount_dir": "",
            "before_files": 0,
            "after_files": 0,
            "pruned": [],
        }

    mount_key = norm_path_key(mount_root)
    count_cache_file = st_dir / "mount_file_counts.json"
    cur_fp = "" if force_scan else compute_mount_fingerprint(mount_root)
    if not force_scan and not dry_run and ttl > 0:
        cached = _load_count_cache(count_cache_file).get(mount_key)
        if isinstance(cached, dict):
            checked_at = float(cached.get("checked_ts") or 0.0)
            cached_files = int(cached.get("total_files") or 0)
            cached_fp = str(cached.get("fingerprint") or "")
            age = now - checked_at
            ttl_ok = (age < ttl) and (0 < cached_files <= hw)
            fp_ok = bool(cur_fp and cached_fp and cur_fp == cached_fp and 0 < cached_files <= int(hw * 0.85) and age < max(ttl * 3, 1800))
            if ttl_ok or fp_ok:
                return {
                    "ok": True,
                    "action": "cached_healthy",
                    "mount_dir": str(mount_root),
                    "before_files": cached_files,
                    "after_files": cached_files,
                    "high_water": hw,
                    "low_water": lw,
                    "pruned": [],
                }

    st_dir.mkdir(parents=True, exist_ok=True)
    lock_path = st_dir / "cache_cleaner.lock"
    with lock_path.open("a+", encoding="utf-8") as lock_fh:
        flock_exclusive(lock_fh)
        try:
            scan = scan_mount_and_candidates(mount_root, now_ts=now)
            before_files = int(scan["total_files"])
            remaining = before_files
            candidates = scan["candidates"]

            if before_files <= hw:
                if not dry_run:
                    all_counts = _load_count_cache(count_cache_file)
                    all_counts[mount_key] = {
                        "mount_dir": str(mount_root),
                        "total_files": before_files,
                        "fingerprint": cur_fp or compute_mount_fingerprint(mount_root),
                        "checked_ts": round(now, 2),
                        "checked_at": datetime.datetime.now().isoformat(timespec="seconds"),
                    }
                    _save_count_cache(count_cache_file, all_counts)
                return {
                    "ok": True,
                    "action": "healthy",
                    "mount_dir": str(mount_root),
                    "before_files": before_files,
                    "after_files": before_files,
                    "high_water": hw,
                    "low_water": lw,
                    "candidates_found": len(candidates),
                    "pruned": [],
                }

            active_target = Path(active_dir) if active_dir else (Path(target_dir) if target_dir else None)
            # Do not treat mount_root itself or any ancestor of mount_root (e.g., $HOME) as a narrow project lock
            if active_target and is_subpath(mount_root, active_target):
                active_target = None

            proc_blob = _collect_running_process_command_lines() if check_processes else ""
            pruned: list[dict[str, Any]] = []
            skipped_protected: list[dict[str, Any]] = []
            already_handled: set[str] = set()

            # Pass 1: stale projects (>= 7 days idle), Pass 2: cool projects (>= 24h idle, or >=12h if >98k emergency)
            pass2_floor = EMERGENCY_MIN_DAYS if before_files >= 98_000 else COOL_PASS2_DAYS
            age_floors = (STALE_PASS1_DAYS, pass2_floor)

            for pass_idx, min_idle_days in enumerate(age_floors, start=1):
                if remaining <= (lw if pass_idx == 1 else hw):
                    break
                for cand in candidates:
                    if remaining <= lw:
                        break
                    cpath_str = cand["path"]
                    if cpath_str in already_handled:
                        continue
                    if float(cand["idle_days"]) < min_idle_days:
                        continue

                    proj_path = Path(cand["project_dir"])
                    cand_path = Path(cpath_str)

                    if active_target and (is_subpath(active_target, proj_path) or is_subpath(proj_path, active_target)):
                        already_handled.add(cpath_str)
                        skipped_protected.append({"path": cpath_str, "reason": "active_workspace"})
                        continue

                    if _project_used_by_live_process(proj_path, proc_blob):
                        already_handled.add(cpath_str)
                        skipped_protected.append({"path": cpath_str, "reason": "running_process"})
                        continue

                    already_handled.add(cpath_str)
                    if dry_run:
                        remaining = max(0, remaining - int(cand["files"]))
                        pruned.append({**cand, "pass": pass_idx, "dry_run": True})
                    else:
                        ok_rm, err_rm = safe_rmtree_cache(cand_path)
                        if ok_rm:
                            remaining = max(0, remaining - int(cand["files"]))
                            pruned.append({**cand, "pass": pass_idx})
                        else:
                            skipped_protected.append({"path": cpath_str, "reason": f"rmtree_error: {err_rm}"})

            action = "dry_run_pruned" if (dry_run and pruned) else ("pruned" if pruned else "over_limit_no_eligible_cache")
            record = {
                "ts": round(now, 2),
                "iso": datetime.datetime.now().isoformat(timespec="seconds"),
                "ok": remaining < GEMINI_BACKUP_HARD_LIMIT,
                "action": action,
                "mount_dir": str(mount_root),
                "before_files": before_files,
                "after_files": remaining,
                "files_freed": before_files - remaining,
                "bytes_freed": sum(int(p.get("bytes") or 0) for p in pruned),
                "high_water": hw,
                "low_water": lw,
                "pruned": pruned,
                "skipped_protected": skipped_protected,
            }

            if not dry_run:
                all_counts = _load_count_cache(count_cache_file)
                all_counts[mount_key] = {
                    "mount_dir": str(mount_root),
                    "total_files": remaining,
                    "fingerprint": compute_mount_fingerprint(mount_root),
                    "checked_ts": round(now, 2),
                    "checked_at": record["iso"],
                    "last_action": action,
                }
                _save_count_cache(count_cache_file, all_counts)
                if pruned or remaining >= GEMINI_BACKUP_HARD_LIMIT:
                    _append_cleanup_log(st_dir, record)
            return record
        finally:
            flock_unlock(lock_fh)


def read_cleanup_summary(days: float = 7.0, state_dir: Path | None = None) -> dict[str, Any]:
    st_dir = state_dir or default_state_dir()
    cutoff = (time.time() - days * 86400.0) if days and days > 0 else 0.0
    log_path = st_dir / "cache_cleanup.jsonl"
    runs = 0
    files_freed = 0
    bytes_freed = 0
    last_event: dict[str, Any] | None = None
    if log_path.is_file():
        for ln in log_path.read_text(encoding="utf-8", errors="replace").splitlines():
            ln = ln.strip()
            if not ln:
                continue
            try:
                row = json.loads(ln)
                if float(row.get("ts") or 0.0) >= cutoff:
                    runs += 1
                    files_freed += int(row.get("files_freed") or 0)
                    bytes_freed += int(row.get("bytes_freed") or 0)
                    last_event = row
            except Exception:
                continue
    counts = _load_count_cache(st_dir / "mount_file_counts.json")
    return {
        "cleanup_runs": runs,
        "files_freed": files_freed,
        "mb_freed": round(bytes_freed / 1_048_576.0, 1),
        "mounts": list(counts.values()),
        "last_cleanup": last_event,
    }


def main(argv: list[str] | None = None) -> int:
    configure_utf8_stdio()
    parser = argparse.ArgumentParser(description="Age-ordered regenerable cache auto-cleaner for Gemini App 100k backup limit.")
    parser.add_argument("--dir", default=os.getcwd(), help="Mounted root or project directory inside mount.")
    parser.add_argument("--active-dir", default="", help="Currently active project directory to protect.")
    parser.add_argument("--mount-root", default="", help="Explicit mount root override (skips conv_pool lookup).")
    parser.add_argument("--high-water", type=int, default=DEFAULT_HIGH_WATER_FILES, help="File count trigger threshold (default 85000).")
    parser.add_argument("--low-water", type=int, default=DEFAULT_LOW_WATER_FILES, help="Target file count after pruning (default 68000).")
    parser.add_argument("--dry-run", action="store_true", help="Preview oldest caches that would be pruned without deleting.")
    parser.add_argument("--force", action="store_true", help="Bypass 10-minute healthy count cache and rescan now.")
    parser.add_argument("--json", action="store_true", help="Output structured JSON.")
    args = parser.parse_args(argv)

    mount_override = args.mount_root or ""
    if not mount_override:
        resolved = resolve_mount_for_dir(args.dir)
        if resolved is None and Path(args.dir).is_dir():
            mount_override = args.dir

    res = ensure_mount_under_limit(
        args.dir,
        active_dir=args.active_dir or None,
        mount_override=mount_override or None,
        high_water=args.high_water,
        low_water=args.low_water,
        dry_run=args.dry_run,
        force_scan=args.force or args.dry_run,
    )

    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0 if res.get("ok") else 1

    print(f"=== Antigravity Turbo · 挂载目录缓存巡检 ({res.get('mount_dir') or '未挂载'}) ===")
    print(f"总文件数 : 清理前 {res.get('before_files', 0):,} -> 当前 {res.get('after_files', 0):,} (GA 备份硬上限 100,000 / 触发水位 {res.get('high_water', DEFAULT_HIGH_WATER_FILES):,})")
    pruned = res.get("pruned") or []
    if pruned:
        tag = "[预览 Dry-Run]" if args.dry_run else "[已自动清理]"
        mb = round(sum(int(p.get("bytes") or 0) for p in pruned) / 1_048_576.0, 1)
        print(f"{tag} 按最久未动优先释放 {len(pruned)} 处纯缓存，共减少 {res.get('before_files', 0) - res.get('after_files', 0):,} 个文件 (~{mb} MB)：")
        for p in pruned:
            print(f"  - 闲置 {p['idle_days']} 天 | {p['files']:,} 文件 | {p['path']}")
    else:
        print("无需清理：当前文件总数安全低于触发水位。")
    return 0 if res.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
