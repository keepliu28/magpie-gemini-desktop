#!/usr/bin/env python3
"""Cross-platform GA Watchdog & Self-Healing Engine (macOS + Windows, stdlib only).

Automatically detects and heals common causes of 'GA triggered but did not run':
  1. Reaps dead-PID busy leases & clears stale transient states in conv_pool.json
  2. Clears stale gemini-app-paused circuit-breaker files after recovery cooldown
  3. Dismisses stuck 'Backup can't be completed (100,000-file limit)' cards via helper
  4. Runs age-ordered cache_cleaner.py so mounted folders stay safely under 100k files
  5. Summarizes trigger-vs-dispatch hit rates, miss reasons, and self-heal actions
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from cache_cleaner import ensure_mount_under_limit, read_cleanup_summary
from daemon_client import call_daemon
from platform_utils import (
    IS_WINDOWS,
    build_cli_cmd,
    configure_utf8_stdio,
    default_state_dir,
    flock_exclusive,
    flock_unlock,
    is_gemini_app_running,
    is_subpath,
    norm_path_key,
    pid_alive,
)

PAUSE_COOLDOWN_SEC = 600  # Auto-clear pause circuit breaker after 10 min if app is alive


def _default_cli_bin() -> Path:
    env_bin = os.environ.get("GEMINI_APP_RUN_BIN", "").strip()
    if env_bin:
        return Path(env_bin)
    return SCRIPT_DIR / "gemini-app-run"


def reap_stale_pool_state(state_dir: Path | None = None) -> dict[str, Any]:
    """Reap dead-PID busy leases and reset stale transient needs_attention markers.

    Uses the canonical dispatch.lock in nonblocking mode so it never races with
    an active gemini-app-run lease update.
    """
    st_dir = state_dir or default_state_dir()
    pool_file = st_dir / "conv_pool.json"
    if not pool_file.is_file():
        return {"reaped_leases": 0, "cleared_attention": 0, "mounts": [], "lock_skipped": False}

    st_dir.mkdir(parents=True, exist_ok=True)
    lock_file = st_dir / "dispatch.lock"
    reaped = 0
    cleared_attn = 0
    mounts: set[str] = set()
    now = time.time()

    with lock_file.open("a+", encoding="utf-8") as lfh:
        try:
            flock_exclusive(lfh, nonblocking=True)
        except BlockingIOError:
            # Active gemini-app-run holds dispatch.lock and reaps dead leases itself; read mounts best-effort
            try:
                raw_ro = json.loads(pool_file.read_text(encoding="utf-8"))
                for entry in (raw_ro.get("conversations") or {}).values():
                    if isinstance(entry, dict):
                        mdir = str(entry.get("mount_dir") or "").strip()
                        if mdir and mdir != "*":
                            mounts.add(mdir)
            except Exception:
                pass
            return {"reaped_leases": 0, "cleared_attention": 0, "mounts": sorted(mounts), "lock_skipped": True}

        try:
            try:
                pool = json.loads(pool_file.read_text(encoding="utf-8"))
            except Exception:
                return {"reaped_leases": 0, "cleared_attention": 0, "mounts": [], "lock_skipped": False}

            convs = pool.get("conversations")
            if not isinstance(convs, dict):
                return {"reaped_leases": 0, "cleared_attention": 0, "mounts": [], "lock_skipped": False}

            dirty = False
            for entry in convs.values():
                if not isinstance(entry, dict):
                    continue
                mdir = str(entry.get("mount_dir") or "").strip()
                if mdir and mdir != "*":
                    mounts.add(mdir)
                is_busy = entry.get("status") == "busy"
                if is_busy:
                    bpid = int(entry.get("busy_pid") or 0)
                    if not pid_alive(bpid):
                        entry["status"] = "idle"
                        entry["busy_pid"] = 0
                        entry["task_id"] = ""
                        if entry.get("last_outcome") == "running":
                            entry["last_outcome"] = ""
                        is_busy = False
                        reaped += 1
                        dirty = True
                if not is_busy and entry.get("last_outcome") == "needs_attention":
                    last_used = float(entry.get("last_used_ts") or 0.0)
                    if now - last_used >= 60.0:
                        # Reset to empty/None so pool_candidates_for_mount allows live precheck reuse
                        entry["last_outcome"] = ""
                        if entry.get("last_done") is False:
                            entry["last_done"] = None
                        cleared_attn += 1
                        dirty = True

            if dirty:
                tmp = pool_file.with_name(f"{pool_file.name}.{os.getpid()}.tmp")
                tmp.write_text(json.dumps(pool, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
                tmp.replace(pool_file)
        finally:
            flock_unlock(lfh)

    return {
        "reaped_leases": reaped,
        "cleared_attention": cleared_attn,
        "mounts": sorted(mounts),
        "lock_skipped": False,
    }


def maybe_clear_stale_pause(state_dir: Path | None = None, *, force: bool = False) -> bool:
    st_dir = state_dir or default_state_dir()
    pause_file = st_dir / "gemini-app-paused"
    if not pause_file.is_file():
        return False
    try:
        age = time.time() - pause_file.stat().st_mtime
        if force or (age >= PAUSE_COOLDOWN_SEC and is_gemini_app_running()):
            pause_file.unlink()
            return True
    except OSError:
        pass
    return False


def try_dismiss_backup_prompt(cli_bin: Path | None = None) -> bool:
    if not is_gemini_app_running():
        return False
    cbin = cli_bin or _default_cli_bin()
    if not cbin.is_file():
        return False
    try:
        cmd = build_cli_cmd(cbin, ["dismiss-backup-prompt"])
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=6,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0) if IS_WINDOWS else 0,
        )
        out = (proc.stdout or "") + "\n" + (proc.stderr or "")
        return bool(re.search(r'"backup_skipped"\s*:\s*true', out, re.I)) or "dismissed backup" in out.lower()
    except Exception:
        return False


def _fetch_live_sidebar_snapshot(cli_bin: Path | None = None) -> dict[str, Any] | None:
    """Query resident daemon or helper binary for live active_user_alias, connected_folders & sidebar_ids."""
    if not is_gemini_app_running():
        return None
    handled, code, out = call_daemon("list-sidebar", [], timeout_sec=4.0)
    if handled and code == 0 and out:
        try:
            data = json.loads(out.strip().splitlines()[-1])
            if isinstance(data, dict) and data.get("ok"):
                return data
        except Exception:
            pass
    cbin = cli_bin or _default_cli_bin()
    helper = cbin.parent / ("gemini-uia-helper.exe" if IS_WINDOWS else "gemini-ax-helper")
    if not helper.is_file():
        return None
    try:
        proc = subprocess.run(
            [str(helper), "list-sidebar"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=4,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0) if IS_WINDOWS else 0,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            data = json.loads(proc.stdout.strip().splitlines()[-1])
            if isinstance(data, dict) and data.get("ok"):
                return data
    except Exception:
        pass
    return None


def evict_ghost_pool_slots(
    live_sidebar_ids: list[str],
    active_user_alias: str = "",
    state_dir: Path | None = None,
) -> dict[str, Any]:
    """Remove ghost conv_pool.json entries that no longer exist in Gemini.app's live sidebar."""
    st_dir = state_dir or default_state_dir()
    pool_file = st_dir / "conv_pool.json"
    if not pool_file.is_file() or not live_sidebar_ids:
        return {"evicted": 0, "live_idle_mounts": []}
    live_set = set(live_sidebar_ids)
    lock_file = st_dir / "dispatch.lock"
    evicted = 0
    live_idle_mounts: set[str] = set()
    with lock_file.open("a+", encoding="utf-8") as lfh:
        try:
            flock_exclusive(lfh, nonblocking=True)
        except BlockingIOError:
            return {"evicted": 0, "live_idle_mounts": []}
        try:
            try:
                pool = json.loads(pool_file.read_text(encoding="utf-8"))
            except Exception:
                return {"evicted": 0, "live_idle_mounts": []}
            convs = pool.get("conversations")
            if not isinstance(convs, dict):
                return {"evicted": 0, "live_idle_mounts": []}
            to_delete: list[str] = []
            for cid, entry in convs.items():
                if not isinstance(entry, dict):
                    to_delete.append(cid)
                    continue
                if entry.get("status") == "busy" and pid_alive(int(entry.get("busy_pid") or 0)):
                    continue
                entry_alias = str(entry.get("user_alias") or "").strip()
                # Evict entries belonging to the active account (or legacy un-aliased) that vanished from sidebar
                if (not active_user_alias or not entry_alias or entry_alias == active_user_alias) and cid not in live_set:
                    to_delete.append(cid)
                    continue
                if cid in live_set and entry.get("status", "idle") == "idle":
                    mdir = str(entry.get("mount_dir") or "").strip()
                    if mdir:
                        live_idle_mounts.add(norm_path_key(mdir))
            for cid in to_delete:
                convs.pop(cid, None)
                evicted += 1
            if evicted > 0:
                tmp = pool_file.with_name(f"{pool_file.name}.{os.getpid()}.tmp")
                tmp.write_text(json.dumps(pool, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
                tmp.replace(pool_file)
        finally:
            flock_unlock(lfh)
    return {"evicted": evicted, "live_idle_mounts": sorted(live_idle_mounts)}


def try_restart_corrupted_gemini_app(state_dir: Path | None = None) -> bool:
    """Safely restart macOS Gemini.app when its AX window tree self-corrupts (AXWindows[0] == AXApplication) and 0 tasks are busy."""
    if IS_WINDOWS or not is_gemini_app_running():
        return False
    st_dir = state_dir or default_state_dir()
    pool_file = st_dir / "conv_pool.json"
    if pool_file.is_file():
        try:
            pool = json.loads(pool_file.read_text(encoding="utf-8"))
            for entry in (pool.get("conversations") or {}).values():
                if isinstance(entry, dict) and entry.get("status") == "busy" and pid_alive(int(entry.get("busy_pid") or 0)):
                    return False
        except Exception:
            pass
    try:
        subprocess.run(["osascript", "-e", 'tell application "Gemini" to quit'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline and is_gemini_app_running():
            time.sleep(0.2)
        if is_gemini_app_running():
            subprocess.run(["pkill", "-x", "Gemini"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            time.sleep(0.6)
        subprocess.run(["open", "-g", "-a", "/Applications/Gemini.app"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
        deadline2 = time.monotonic() + 8.0
        while time.monotonic() < deadline2:
            if is_gemini_app_running():
                time.sleep(1.2)
                return True
            time.sleep(0.25)
    except Exception:
        return False
    return False


def try_auto_prepare_pool_slot(mount_dir: str, cli_bin: Path | None = None) -> bool:
    """When mount_dir is already connected but has 0 valid reusable slots, auto-prepare 1 fresh slot."""
    if not mount_dir or not is_gemini_app_running():
        return False
    cbin = cli_bin or _default_cli_bin()
    if not cbin.is_file():
        return False
    try:
        cmd = build_cli_cmd(cbin, ["prepare-pool", "--dir", str(mount_dir), "--count", "1"])
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=25,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0) if IS_WINDOWS else 0,
        )
        return proc.returncode == 0
    except Exception:
        return False


def run_auto_heal(
    target_dir: str | Path = "",
    *,
    reason: str = "manual",
    force_cache_scan: bool = False,
    force_unpause: bool = False,
    state_dir: Path | None = None,
    cli_bin: Path | None = None,
) -> dict[str, Any]:
    """Execute full non-destructive GA self-healing pass and record audit log."""
    st_dir = state_dir or default_state_dir()
    t0 = time.monotonic()
    actions: list[str] = []

    pool_res = reap_stale_pool_state(st_dir)
    if pool_res["reaped_leases"] > 0:
        actions.append(f"reaped_dead_leases:{pool_res['reaped_leases']}")
    if pool_res["cleared_attention"] > 0:
        actions.append(f"cleared_needs_attention:{pool_res['cleared_attention']}")

    if maybe_clear_stale_pause(st_dir, force=force_unpause):
        actions.append("cleared_stale_pause")

    backup_dismissed = try_dismiss_backup_prompt(cli_bin)
    if backup_dismissed:
        actions.append("dismissed_backup_limit_card")

    # Evict ghost conv_pool IDs, recover corrupted Gemini.app AX tree (code 11, NEVER when screen locked!), & auto-rebuild a fresh slot on code-13 retry
    evicted_ghosts = 0
    prepared_slot = False
    sidebar_snap = _fetch_live_sidebar_snapshot(cli_bin)
    screen_locked = bool(sidebar_snap and sidebar_snap.get("screen_locked"))
    ax_corrupted = bool(sidebar_snap and sidebar_snap.get("ax_corrupted")) and not screen_locked
    if not screen_locked and (ax_corrupted or str(reason).startswith("retry_code11")) and try_restart_corrupted_gemini_app(st_dir):
        actions.append("restarted_corrupted_gemini_app")
        sidebar_snap = _fetch_live_sidebar_snapshot(cli_bin)
    if sidebar_snap:
        live_ids = list(sidebar_snap.get("sidebar_ids") or [])
        active_alias = str(sidebar_snap.get("active_user_alias") or "")
        connected_roots = [str(r) for r in (sidebar_snap.get("connected_folders") or []) if r]
        if live_ids:
            ev = evict_ghost_pool_slots(live_ids, active_user_alias=active_alias, state_dir=st_dir)
            evicted_ghosts = int(ev.get("evicted") or 0)
            if evicted_ghosts > 0:
                actions.append(f"evicted_ghost_slots:{evicted_ghosts}")
        if (str(reason).startswith("retry_code13") or "restarted_corrupted_gemini_app" in actions) and target_dir and connected_roots:
            best_mount = ""
            for root in sorted(connected_roots, key=len, reverse=True):
                if is_subpath(target_dir, root):
                    best_mount = root
                    break
            if best_mount and try_auto_prepare_pool_slot(best_mount, cli_bin=cli_bin):
                prepared_slot = True
                actions.append(f"prepared_pool_slot:{Path(best_mount).name}")

    # Clean oldest regenerable caches on target mount or all registered mounts
    cache_results: list[dict[str, Any]] = []
    dirs_to_check: list[str] = []
    if target_dir and Path(target_dir).exists():
        dirs_to_check.append(str(target_dir))
    for m in pool_res["mounts"]:
        if m not in dirs_to_check and Path(m).is_dir():
            dirs_to_check.append(m)

    seen_mounts: set[str] = set()
    for d in dirs_to_check:
        cres = ensure_mount_under_limit(
            d,
            active_dir=target_dir or None,
            mounts=pool_res["mounts"] or None,
            force_scan=force_cache_scan or backup_dismissed,
            state_dir=st_dir,
        )
        mdir = str(cres.get("mount_dir") or "")
        if mdir and mdir in seen_mounts:
            continue
        if mdir:
            seen_mounts.add(mdir)
        cache_results.append(
            {
                "mount_dir": mdir,
                "action": cres.get("action"),
                "before_files": cres.get("before_files", 0),
                "after_files": cres.get("after_files", 0),
                "files_freed": cres.get("files_freed", 0),
            }
        )
        if int(cres.get("files_freed") or 0) > 0:
            actions.append(f"pruned_old_caches:{cres['files_freed']}_files")

    record = {
        "ts": round(time.time(), 2),
        "iso": datetime.datetime.now().isoformat(timespec="seconds"),
        "reason": reason,
        "duration_ms": round((time.monotonic() - t0) * 1000.0, 1),
        "app_running": is_gemini_app_running(),
        "actions": actions,
        "reaped_leases": pool_res["reaped_leases"],
        "evicted_ghosts": evicted_ghosts,
        "prepared_slot": prepared_slot,
        "screen_locked": screen_locked,
        "backup_dismissed": backup_dismissed,
        "cache_checks": cache_results,
    }

    try:
        st_dir.mkdir(parents=True, exist_ok=True)
        with (st_dir / "auto_heal.jsonl").open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(record, ensure_ascii=False) + "\n")
    except OSError:
        pass
    return record


def summarize_watchdog_telemetry(days: float = 7.0, state_dir: Path | None = None) -> dict[str, Any]:
    """Aggregate GA trigger-vs-dispatch hit rate, miss breakdown, auto-heals, and cache cleanups."""
    st_dir = state_dir or default_state_dir()
    cutoff = (time.time() - days * 86400.0) if days and days > 0 else 0.0

    triggers_file = st_dir / "router_triggers.jsonl"
    triggers: dict[str, dict[str, Any]] = {}
    reconciles: dict[str, dict[str, Any]] = {}
    if triggers_file.is_file():
        for ln in triggers_file.read_text(encoding="utf-8", errors="replace").splitlines():
            ln = ln.strip()
            if not ln:
                continue
            try:
                row = json.loads(ln)
                ts = float(row.get("ts") or 0.0)
                if ts < cutoff:
                    continue
                tid = str(row.get("trigger_id") or "")
                if not tid:
                    continue
                if row.get("type") == "trigger":
                    triggers[tid] = row
                elif row.get("type") == "reconcile":
                    reconciles[tid] = row
            except Exception:
                continue

    dispatched_cnt = 0
    missed_cnt = 0
    pending_cnt = 0
    forced_cnt = 0
    miss_reasons: dict[str, int] = {}
    for tid in triggers:
        rec = reconciles.get(tid)
        if not rec:
            pending_cnt += 1
            continue
        outcome = str(rec.get("outcome") or "")
        if outcome == "dispatched":
            dispatched_cnt += 1
        elif outcome == "forced_continue":
            forced_cnt += 1
            dispatched_cnt += 1
        elif outcome == "missed":
            missed_cnt += 1
            mr = str(rec.get("miss_reason") or "unknown")
            miss_reasons[mr] = miss_reasons.get(mr, 0) + 1

    evaluated = dispatched_cnt + missed_cnt
    hit_rate = round((dispatched_cnt / evaluated) * 100.0, 1) if evaluated > 0 else 100.0

    heal_file = st_dir / "auto_heal.jsonl"
    heal_runs = 0
    heal_with_actions = 0
    last_heal: dict[str, Any] | None = None
    if heal_file.is_file():
        for ln in heal_file.read_text(encoding="utf-8", errors="replace").splitlines():
            ln = ln.strip()
            if not ln:
                continue
            try:
                row = json.loads(ln)
                if float(row.get("ts") or 0.0) >= cutoff:
                    heal_runs += 1
                    if row.get("actions"):
                        heal_with_actions += 1
                    last_heal = row
            except Exception:
                continue

    return {
        "triggers_total": len(triggers),
        "triggers_dispatched": dispatched_cnt,
        "triggers_missed": missed_cnt,
        "triggers_pending": pending_cnt,
        "forced_recoveries": forced_cnt,
        "dispatch_hit_rate_pct": hit_rate,
        "miss_reasons": miss_reasons,
        "auto_heal_runs": heal_runs,
        "auto_heal_effective": heal_with_actions,
        "last_auto_heal": last_heal,
        "cache_guard": read_cleanup_summary(days=days, state_dir=st_dir),
    }


def main(argv: list[str] | None = None) -> int:
    configure_utf8_stdio()
    parser = argparse.ArgumentParser(description="GA Watchdog & Self-Healing Engine")
    parser.add_argument("--dir", default=os.getcwd(), help="Target or mounted directory")
    parser.add_argument("--reason", default="cli", help="Trigger reason for audit log")
    parser.add_argument("--force-cache", action="store_true", help="Force immediate cache count rescan")
    parser.add_argument("--unpause", action="store_true", help="Force clear gemini-app-paused circuit breaker")
    parser.add_argument("--summary", action="store_true", help="Print watchdog telemetry summary instead of healing")
    parser.add_argument("--json", action="store_true", help="Output JSON")
    args = parser.parse_args(argv)

    if args.summary:
        data = summarize_watchdog_telemetry()
        if args.json:
            print(json.dumps(data, ensure_ascii=False, indent=2))
        else:
            print(
                f"GA Watchdog: 触发 {data['triggers_total']} 次 | 命中派发 {data['triggers_dispatched']} 次 "
                f"| 漏跑 {data['triggers_missed']} 次 (命中率 {data['dispatch_hit_rate_pct']}%) "
                f"| 自动自愈 {data['auto_heal_effective']}/{data['auto_heal_runs']} 次"
            )
        return 0

    res = run_auto_heal(
        args.dir,
        reason=args.reason,
        force_cache_scan=args.force_cache,
        force_unpause=args.unpause,
    )
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        acts = ", ".join(res["actions"]) if res["actions"] else "环境正常（无异常锁/超限缓存）"
        print(f"⚡ GA 自动自愈完成 ({res['duration_ms']}ms): {acts}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
