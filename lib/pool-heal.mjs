import { execFileSync } from "node:child_process"
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { ensureMountUnderLimit, isSubpath, normPathKey } from "./cache-guard.mjs"
import { callHelperJson } from "./helper-rpc.mjs"

const IS_WIN = process.platform === "win32"
const PAUSE_COOLDOWN_SEC = 600
export const MAX_TURNS_PER_CONV = 1
export const MAX_SESSION_TURNS = 50
export const TARGET_FRESH_SLOTS_PER_MOUNT = 0
export const MAX_RETIRED_HISTORY = 5
export const IDLE_REFILL_MIN_USER_IDLE_SEC = 15

export const JUNK_SIDEBAR_TITLE_PATTERNS = [
  "初始化后台会话槽位",
  "初始化后台复用会话",
  "初始化后台复用槽位",
  "后台复用会话初始化",
  "后台复用会话槽位初始化",
  "后台会话槽位初始化",
  "并发槽位预热",
  "槽位预热确认",
  "系统运行状态检测",
  "快速系统冒烟测试",
  "连通性验证",
  "连通性测试",
  "[gapp-pool]",
  "ag-turbo-smoke",
  "smoke-live",
  "🧪 magpie 冒烟自检",
  "🧪 ag-turbo 冒烟自检",
]

export function isJunkSidebarTitle(desc) {
  const s = String(desc || "").trim().toLowerCase()
  if (!s) return false
  return JUNK_SIDEBAR_TITLE_PATTERNS.some((p) => s.includes(p.toLowerCase()))
}

export function pidAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch (err) {
    return err?.code === "EPERM"
  }
}

export function isGeminiAppRunning() {
  try {
    if (IS_WIN) {
      const out = execFileSync("tasklist", ["/FI", "IMAGENAME eq Gemini.exe", "/FO", "CSV", "/NH"], {
        encoding: "utf8",
        timeout: 3000,
        windowsHide: true,
      })
      return String(out || "").toLowerCase().includes("gemini.exe")
    }
    execFileSync("pgrep", ["-x", "Gemini"], { stdio: "ignore", timeout: 2000 })
    return true
  } catch {
    return false
  }
}

function sleepSync(ms) {
  try {
    const sab = new SharedArrayBuffer(4)
    Atomics.wait(new Int32Array(sab), 0, 0, ms)
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) {}
  }
}

function renameWithRetrySync(src, dst) {
  let lastErr = null
  for (let i = 0; i < 6; i += 1) {
    try {
      renameSync(src, dst)
      return
    } catch (err) {
      lastErr = err
      if (IS_WIN && (err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES")) {
        sleepSync(20 * (i + 1))
        continue
      }
      throw err
    }
  }
  throw lastErr
}

export function withPoolLockSync(stateDir, fn) {
  mkdirSync(stateDir, { recursive: true })
  const lockPath = path.join(stateDir, "conv_pool.node.lock")
  const deadline = Date.now() + 5000
  let fd = null
  while (Date.now() < deadline) {
    try {
      fd = openSync(lockPath, "wx")
      break
    } catch (err) {
      if (err?.code === "EEXIST") {
        try {
          if (Date.now() - statSync(lockPath).mtimeMs > 15000) unlinkSync(lockPath)
        } catch {}
        sleepSync(15)
        continue
      }
      throw err
    }
  }
  try {
    return fn()
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {}
      try {
        unlinkSync(lockPath)
      } catch {}
    }
  }
}

export function loadPool(stateDir) {
  const poolFile = path.join(stateDir, "conv_pool.json")
  if (!existsSync(poolFile)) return { conversations: {} }
  try {
    const data = JSON.parse(readFileSync(poolFile, "utf8"))
    if (data && typeof data === "object" && data.conversations && typeof data.conversations === "object") {
      return data
    }
  } catch {}
  return { conversations: {} }
}

export function savePool(stateDir, pool) {
  mkdirSync(stateDir, { recursive: true })
  const poolFile = path.join(stateDir, "conv_pool.json")
  const tmp = `${poolFile}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(pool, null, 2)}\n`, "utf8")
  renameWithRetrySync(tmp, poolFile)
}

export function reapDeadPoolLeases(pool, nowSec = Date.now() / 1000) {
  const convs = pool.conversations || {}
  let reaped = 0
  let clearedAttn = 0
  const mounts = new Set()

  for (const entry of Object.values(convs)) {
    if (!entry || typeof entry !== "object") continue
    const mdir = String(entry.mount_dir || "").trim()
    if (mdir && mdir !== "*") mounts.add(mdir)
    let isBusy = entry.status === "busy"
    if (isBusy && !pidAlive(entry.busy_pid)) {
      const turns = Number(entry.turns || 0)
      const isBound = Boolean(entry.bound_session) || entry.owned_by_pool === false
      if (!isBound && turns >= MAX_TURNS_PER_CONV) {
        entry.status = "retired"
        if (!entry.retired_at) entry.retired_at = nowSec
      } else {
        entry.status = "idle"
      }
      entry.busy_pid = 0
      entry.task_id = ""
      if (entry.last_outcome === "running") entry.last_outcome = ""
      isBusy = false
      reaped += 1
    }
    if (!isBusy && entry.last_outcome === "needs_attention") {
      const lastUsed = Number(entry.last_used_ts || 0)
      if (nowSec - lastUsed >= 60) {
        entry.last_outcome = ""
        if (entry.last_done === false) entry.last_done = null
        clearedAttn += 1
      }
    }
  }
  return { dirty: reaped > 0 || clearedAttn > 0, reaped, clearedAttn, mounts: [...mounts].sort() }
}

export function selectPoolCandidates(pool, mountDir, activeUserAlias = "", maxTurns = MAX_TURNS_PER_CONV) {
  const mountCanon = mountDir ? normPathKey(mountDir) : ""
  const nowSec = Date.now() / 1000
  const preferredUnreserved = []
  const preferredReserved = []
  const excluded = []

  const convs = pool.conversations || {}
  for (const [cid, entry] of Object.entries(convs)) {
    if (!entry || typeof entry !== "object") continue
    if (entry.owned_by_pool === false || entry.bound_session) {
      excluded.push(cid)
      continue
    }
    const entryAlias = String(entry.user_alias || "").trim()
    if (activeUserAlias && entryAlias && entryAlias !== activeUserAlias) continue

    const emount = entry.mount_dir ? normPathKey(entry.mount_dir) : ""
    if (entry.status === "busy" && pidAlive(entry.busy_pid)) {
      excluded.push(cid)
      continue
    }
    // 1-Task-1-Blank-Sheet: never reuse retired or already-used (>= maxTurns) conversations for independent tasks
    if (entry.status === "retired" || Number(entry.turns || 0) >= maxTurns) {
      excluded.push(cid)
      continue
    }
    const lastOutcome = String(entry.last_outcome || "")
    if (entry.last_done === false || (lastOutcome && lastOutcome !== "done")) {
      excluded.push(cid)
      continue
    }
    if (mountCanon && emount === mountCanon) {
      const item = { turns: Number(entry.turns || 0), lastUsed: Number(entry.last_used_ts || 0), cid }
      if (Number(entry.reserved_until || 0) > nowSec) {
        preferredReserved.push(item)
      } else {
        preferredUnreserved.push(item)
      }
    } else if (emount && mountCanon && emount !== mountCanon) {
      excluded.push(cid)
    }
  }

  const cmp = (a, b) => a.turns - b.turns || a.lastUsed - b.lastUsed || a.cid.localeCompare(b.cid)
  preferredUnreserved.sort(cmp)
  preferredReserved.sort(cmp)
  return {
    preferred: [...preferredUnreserved.map((x) => x.cid), ...preferredReserved.map((x) => x.cid)],
    excluded: [...new Set(excluded)].sort(),
  }
}

export function selectRetiredToDelete(pool, maxKeep = MAX_RETIRED_HISTORY) {
  const convs = pool?.conversations || {}
  const retired = []
  for (const [cid, entry] of Object.entries(convs)) {
    if (!entry || typeof entry !== "object") continue
    if (entry.status !== "retired") continue
    if (entry.owned_by_pool !== true) continue
    if (entry.busy_pid && pidAlive(entry.busy_pid)) continue
    const ts = Number(entry.retired_at || entry.last_used_ts || 0)
    retired.push({ ts, cid })
  }
  retired.sort((a, b) => a.ts - b.ts || a.cid.localeCompare(b.cid))
  const keep = Math.max(0, Number(maxKeep) || 0)
  if (retired.length <= keep) return []
  return retired.slice(0, retired.length - keep).map((x) => x.cid)
}

export function evictGhostPoolSlots(stateDir, liveSidebarIds, activeUserAlias = "") {
  if (!Array.isArray(liveSidebarIds) || liveSidebarIds.length === 0) return { evicted: 0 }
  const liveSet = new Set(liveSidebarIds)
  return withPoolLockSync(stateDir, () => {
    const pool = loadPool(stateDir)
    const convs = pool.conversations || {}
    let evicted = 0
    for (const [cid, entry] of Object.entries(convs)) {
      if (!entry || typeof entry !== "object") {
        delete convs[cid]
        evicted += 1
        continue
      }
      if (entry.status === "busy" && pidAlive(entry.busy_pid)) continue
      const entryAlias = String(entry.user_alias || "").trim()
      if ((!activeUserAlias || !entryAlias || entryAlias === activeUserAlias) && !liveSet.has(cid)) {
        delete convs[cid]
        evicted += 1
      }
    }
    if (evicted > 0) savePool(stateDir, pool)
    return { evicted }
  })
}

export function tryRestartCorruptedMacGeminiApp(stateDir) {
  if (IS_WIN || !isGeminiAppRunning()) return false
  const pool = loadPool(stateDir)
  for (const entry of Object.values(pool.conversations || {})) {
    if (entry && entry.status === "busy" && pidAlive(entry.busy_pid)) return false
  }
  try {
    execFileSync("osascript", ["-e", 'tell application "Gemini" to quit'], { stdio: "ignore", timeout: 5000 })
  } catch {}
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && isGeminiAppRunning()) sleepSync(200)
  if (isGeminiAppRunning()) {
    try {
      execFileSync("pkill", ["-x", "Gemini"], { stdio: "ignore", timeout: 3000 })
      sleepSync(600)
    } catch {}
  }
  try {
    execFileSync("open", ["-g", "-a", "/Applications/Gemini.app"], { stdio: "ignore", timeout: 5000 })
  } catch {
    return false
  }
  const d2 = Date.now() + 8000
  while (Date.now() < d2) {
    if (isGeminiAppRunning()) {
      sleepSync(1200)
      return true
    }
    sleepSync(250)
  }
  return false
}

export async function runNativeAutoHeal({
  dir = "",
  reason = "magpie",
  forceCache = false,
  unpause = false,
  stateDir,
  helperBin,
  prepareSlotFn = null,
} = {}) {
  const t0 = Date.now()
  const actions = []

  const poolRes = withPoolLockSync(stateDir, () => {
    const pool = loadPool(stateDir)
    const r = reapDeadPoolLeases(pool)
    if (r.dirty) savePool(stateDir, pool)
    return r
  })
  if (poolRes.reaped > 0) actions.push(`reaped_dead_leases:${poolRes.reaped}`)
  if (poolRes.clearedAttn > 0) actions.push(`cleared_needs_attention:${poolRes.clearedAttn}`)

  // Clear stale pause circuit breaker
  const pauseFile = path.join(stateDir, "gemini-app-paused")
  if (existsSync(pauseFile)) {
    try {
      const ageSec = (Date.now() - statSync(pauseFile).mtimeMs) / 1000
      if (unpause || (ageSec >= PAUSE_COOLDOWN_SEC && isGeminiAppRunning())) {
        unlinkSync(pauseFile)
        actions.push("cleared_stale_pause")
      }
    } catch {}
  }

  let backupDismissed = false
  if (isGeminiAppRunning() && helperBin) {
    const dis = await callHelperJson("dismiss-backup-prompt", [], { helperBin, stateDir, timeoutMs: 6000 })
    if (dis.code === 0 && dis.data?.backup_skipped) {
      backupDismissed = true
      actions.push("dismissed_backup_limit_card")
    }
  }

  let evictedGhosts = 0
  let preparedSlot = false
  let screenLocked = false
  if (isGeminiAppRunning() && helperBin) {
    let snap = await callHelperJson("list-sidebar", [], { helperBin, stateDir, timeoutMs: 5000 })
    screenLocked = Boolean(snap.data?.screen_locked)
    const axCorrupted = Boolean(snap.data?.ax_corrupted) && !screenLocked
    if (!IS_WIN && !screenLocked && (axCorrupted || String(reason).startsWith("retry_code11"))) {
      if (tryRestartCorruptedMacGeminiApp(stateDir)) {
        actions.push("restarted_corrupted_gemini_app")
        snap = await callHelperJson("list-sidebar", [], { helperBin, stateDir, timeoutMs: 5000 })
      }
    }
    if (snap.code === 0 && snap.data?.ok) {
      const liveIds = Array.isArray(snap.data.sidebar_ids) ? snap.data.sidebar_ids.filter(Boolean) : []
      const activeAlias = String(snap.data.active_user_alias || "")
      const connected = Array.isArray(snap.data.connected_folders) ? snap.data.connected_folders : []
      if (connected.length > 0) {
        try {
          const cmFile = path.join(stateDir, "connected_mounts.json")
          const tmpCm = `${cmFile}.${process.pid}.tmp`
          writeFileSync(tmpCm, `${JSON.stringify({ mounts: connected, updated_ts: Date.now() / 1000 }, null, 2)}\n`, "utf8")
          renameWithRetrySync(tmpCm, cmFile)
        } catch {}
      }
      if (liveIds.length > 0) {
        const ev = evictGhostPoolSlots(stateDir, liveIds, activeAlias)
        evictedGhosts = ev.evicted
        if (evictedGhosts > 0) actions.push(`evicted_ghost_slots:${evictedGhosts}`)
      }
      // Retired-5 oldest-first sidebar GC (only when screen unlocked & user idle >= 15s)
      if (!screenLocked) {
        const toDelete = withPoolLockSync(stateDir, () => selectRetiredToDelete(loadPool(stateDir), MAX_RETIRED_HISTORY))
        if (toDelete.length > 0) {
          const idleProbe = await callHelperJson("user-idle-sec", [], { helperBin, stateDir, timeoutMs: 2500 }).catch(() => ({ code: 1 }))
          const rawIdle = idleProbe.data?.idle_sec ?? idleProbe.data?.user_idle_sec
          const idleSec = idleProbe.code === 0 && idleProbe.data?.ok && !idleProbe.data?.screen_locked ? Number(rawIdle || 0) : 0
          if (idleSec >= IDLE_REFILL_MIN_USER_IDLE_SEC) {
            let deletedRetired = 0
            for (const cid of toDelete.slice(0, 2)) {
              const del = await callHelperJson("delete-conv", ["--conv-id", cid], {
                helperBin,
                stateDir,
                timeoutMs: 12000,
              }).catch(() => ({ code: 1 }))
              if (del.code === 0 && del.data?.ok) {
                withPoolLockSync(stateDir, () => {
                  const p = loadPool(stateDir)
                  if (p.conversations?.[cid]) {
                    delete p.conversations[cid]
                    savePool(stateDir, p)
                  }
                })
                deletedRetired += 1
              }
            }
            if (deletedRetired > 0) actions.push(`gc_retired_sidebar:${deletedRetired}`)
          }
        }
      }
      const allowAutoPrewarm = /^(1|true|yes)$/i.test(String(process.env.GEMINI_APP_ENABLE_AUTO_PREWARM || "").trim())
      if (
        allowAutoPrewarm &&
        (String(reason).startsWith("retry_code13") || actions.includes("restarted_corrupted_gemini_app")) &&
        dir &&
        connected.length > 0 &&
        typeof prepareSlotFn === "function"
      ) {
        const bestMount = [...connected]
          .sort((a, b) => b.length - a.length)
          .find((root) => isSubpath(dir, root))
        if (bestMount) {
          const prep = await prepareSlotFn(bestMount)
          if (prep?.ok) {
            preparedSlot = true
            actions.push(`prepared_pool_slot:${path.basename(bestMount)}`)
          }
        }
      }
    }
  }

  const dirsToCheck = []
  if (dir && existsSync(dir)) dirsToCheck.push(dir)
  for (const m of poolRes.mounts) {
    if (!dirsToCheck.includes(m) && existsSync(m)) dirsToCheck.push(m)
  }

  const cacheChecks = []
  const seenMounts = new Set()
  for (const d of dirsToCheck) {
    const cres = ensureMountUnderLimit(d, {
      activeDir: dir || "",
      mounts: poolRes.mounts.length ? poolRes.mounts : null,
      forceScan: forceCache || backupDismissed,
      stateDir,
    })
    const mdir = String(cres.mount_dir || "")
    if (mdir && seenMounts.has(mdir)) continue
    if (mdir) seenMounts.add(mdir)
    cacheChecks.push({
      mount_dir: mdir,
      action: cres.action,
      before_files: cres.before_files || 0,
      after_files: cres.after_files || 0,
      files_freed: cres.files_freed || 0,
    })
    if (Number(cres.files_freed || 0) > 0) {
      actions.push(`pruned_old_caches:${cres.files_freed}_files`)
    }
  }

  const record = {
    ts: Number((Date.now() / 1000).toFixed(2)),
    iso: new Date().toISOString().slice(0, 19),
    reason,
    duration_ms: Number((Date.now() - t0).toFixed(1)),
    app_running: isGeminiAppRunning(),
    actions,
    reaped_leases: poolRes.reaped,
    evicted_ghosts: evictedGhosts,
    prepared_slot: preparedSlot,
    screen_locked: screenLocked,
    backup_dismissed: backupDismissed,
    cache_checks: cacheChecks,
  }

  try {
    mkdirSync(stateDir, { recursive: true })
    appendFileSync(path.join(stateDir, "auto_heal.jsonl"), `${JSON.stringify(record)}\n`, "utf8")
  } catch {}
  return record
}

export async function cleanJunkConversationsNative({ stateDir, helperBin, dryRun = false } = {}) {
  if (!helperBin) return { ok: false, error: "Helper binary not ready" }
  const snap = await callHelperJson("list-sidebar", ["--all-scroll"], { helperBin, stateDir, timeoutMs: 25000 })
  if (snap.code !== 0 || !snap.data?.ok) {
    return { ok: false, code: snap.code, error: snap.data?.error || "Failed to list sidebar conversations" }
  }
  const items = Array.isArray(snap.data.sidebar_items) ? snap.data.sidebar_items : []
  const pool = loadPool(stateDir)
  reapDeadPoolLeases(pool)
  const convs = pool.conversations || {}
  const boundSet = new Set()
  try {
    const bf = path.join(stateDir, "session_bindings.json")
    if (existsSync(bf)) {
      const bd = JSON.parse(readFileSync(bf, "utf8")) || {}
      for (const b of Object.values(bd.bindings || {})) {
        if (b?.conv_id) boundSet.add(String(b.conv_id))
      }
    }
  } catch {}
  const realTaskConvs = new Set()
  try {
    const jobsFile = path.join(stateDir, "magpie_jobs.json")
    if (existsSync(jobsFile)) {
      const jmap = JSON.parse(readFileSync(jobsFile, "utf8")) || {}
      for (const j of Object.values(jmap)) {
        if (j?.conv_id && j?.label !== "smoke-live") realTaskConvs.add(String(j.conv_id))
      }
    }
  } catch {}
  try {
    const tasksDir = path.join(stateDir, "tasks")
    if (existsSync(tasksDir)) {
      for (const fn of readdirSync(tasksDir)) {
        if (!fn.endsWith(".json")) continue
        try {
          const td = JSON.parse(readFileSync(path.join(tasksDir, fn), "utf8")) || {}
          if (td?.conv_id && !String(td?.brief_src || "").includes(".ag-turbo-smoke-")) {
            realTaskConvs.add(String(td.conv_id))
          }
        } catch {}
      }
    }
  } catch {}

  const junkFound = []
  const kept = []
  for (const it of items) {
    const cid = String(it?.id || "").trim()
    const desc = String(it?.desc || "").trim()
    if (!cid) continue
    const pentry = convs[cid] || {}
    if (it.busy || it.needs_attention || (pentry.status === "busy" && pidAlive(pentry.busy_pid))) {
      kept.push({ id: cid, desc, reason: "busy" })
      continue
    }
    if (boundSet.has(cid) || realTaskConvs.has(cid) || Number(pentry.turns || 0) >= 1) {
      kept.push({ id: cid, desc, reason: "has_tasks_or_bound" })
      continue
    }
    if (isJunkSidebarTitle(desc)) {
      junkFound.push({ id: cid, desc })
    } else {
      kept.push({ id: cid, desc, reason: "user_conversation" })
    }
  }

  const deleted = []
  const errors = []
  if (!dryRun) {
    for (const cand of junkFound) {
      const stillActive = withPoolLockSync(stateDir, () => {
        const pNow = loadPool(stateDir)
        reapDeadPoolLeases(pNow)
        const pe = pNow.conversations?.[cand.id]
        if (pe && (pe.owned_by_pool === false || pe.bound_session || Number(pe.turns || 0) >= 1 || (pe.status === "busy" && pidAlive(pe.busy_pid)))) {
          return true
        }
        try {
          const bf = path.join(stateDir, "session_bindings.json")
          if (existsSync(bf)) {
            const bd = JSON.parse(readFileSync(bf, "utf8")) || {}
            if (Object.values(bd.bindings || {}).some((b) => b?.conv_id === cand.id)) return true
          }
        } catch {}
        return false
      })
      if (stillActive) continue
      const stChk = await callHelperJson("conv-status", ["--conv-id", cand.id], { helperBin, stateDir, timeoutMs: 8000 }).catch(() => ({ code: 1 }))
      if (stChk.code === 0 && (stChk.data?.in_progress || stChk.data?.needs_attention)) {
        continue
      }
      const del = await callHelperJson("delete-conv", ["--conv-id", cand.id], { helperBin, stateDir, timeoutMs: 15000 }).catch((e) => ({
        code: 14,
        data: { error: String(e) },
      }))
      if (del.code === 0 && del.data?.ok && del.data?.deleted) {
        withPoolLockSync(stateDir, () => {
          const p = loadPool(stateDir)
          if (p.conversations?.[cand.id]) {
            delete p.conversations[cand.id]
            savePool(stateDir, p)
          }
        })
        deleted.push(cand)
      } else {
        errors.push(`delete ${cand.id}: ${del.data?.error || del.code}`)
      }
    }
  }
  return {
    ok: errors.length === 0,
    dry_run: Boolean(dryRun),
    scanned: items.length,
    junk_found: junkFound,
    deleted,
    kept_count: kept.length,
    errors,
  }
}
