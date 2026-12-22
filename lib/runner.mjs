import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, watch, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { normPathKey } from "./cache-guard.mjs"
import { callHelperJson } from "./helper-rpc.mjs"
import {
  loadPool,
  MAX_RETIRED_HISTORY,
  MAX_SESSION_TURNS,
  MAX_TURNS_PER_CONV,
  pidAlive,
  reapDeadPoolLeases,
  savePool,
  selectPoolCandidates,
  selectRetiredToDelete,
  withPoolLockSync,
} from "./pool-heal.mjs"

// Gemini Desktop's Task-mode transcript mixes the model answer with the app's own chrome.
// Observed on Windows bridge mode: "关联文件夹 / 允许访问以下文件夹：… / 正在等待你输入 / 接着提问 /
// 已复制到剪贴板…" comes back as response_text while the turn is still working. Treating that as a
// stable answer appended a synthetic DONE and finished the job early (e.g. before an image rendered).
const BRIDGE_CHROME_EXACT = new Set([
  "关联文件夹",
  "Related folders",
  "Linked folders",
  "正在等待你输入",
  "等待你输入",
  "Awaiting your input",
  "Waiting for your input",
  "接着提问",
  "Ask a follow-up",
  "Ask follow-up",
  "正在深入思考…",
  "正在深入思考...",
  "正在思考…",
  "正在思考...",
  "Thinking…",
  "Thinking...",
  "已复制到剪贴板",
  "Copied to clipboard",
])

export function stripBridgeChrome(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const kept = lines.filter((l) => {
    if (BRIDGE_CHROME_EXACT.has(l)) return false
    if (/^(允许访问以下文件夹|Allow access to the following folders)/i.test(l)) return false
    if (/^(已复制到剪贴板|Copied to clipboard)/i.test(l)) return false
    return true
  })
  return kept.join("\n").trim()
}

const MAX_CONV_TITLE_CHARS = 72

export function smartTruncateConvTitle(rawTitle, maxChars = MAX_CONV_TITLE_CHARS) {
  const clean = String(rawTitle || "").replace(/\s+/g, " ").trim()
  if (!clean || clean.length <= maxChars) return clean
  let iconPrefix = ""
  let body = clean
  for (const icon of ["🔄", "✅", "❔", "⏸️", "❌", "🧪"]) {
    if (clean.startsWith(icon)) {
      iconPrefix = `${icon} `
      body = clean.slice(icon.length).trim()
      break
    }
  }
  const parts = body
    .split(/\s*\|\s*/)
    .map((p) => p.trim())
    .filter((p) => p && p !== "…" && p !== "...")
  if (parts.length >= 2) {
    const first = parts[0].slice(0, 14)
    for (let tc = Math.min(3, parts.length - 1); tc >= 1; tc -= 1) {
      const cand = `${iconPrefix}${first} | … | ${parts.slice(-tc).join(" | ")}`
      if (cand.length <= maxChars) return cand
    }
    const last = parts[parts.length - 1]
    const avail = Math.max(4, maxChars - iconPrefix.length - first.length - 7)
    return `${iconPrefix}${first} | … | ${last.slice(-avail)}`.slice(0, maxChars)
  }
  return clean.slice(0, maxChars)
}

function loadSessionBindings(stateDir) {
  const p = path.join(stateDir, "session_bindings.json")
  if (!existsSync(p)) return { bindings: {} }
  try {
    const d = JSON.parse(readFileSync(p, "utf8"))
    if (d && typeof d.bindings === "object") return d
  } catch {}
  return { bindings: {} }
}

function saveSessionBindings(stateDir, data) {
  mkdirSync(stateDir, { recursive: true })
  const p = path.join(stateDir, "session_bindings.json")
  const tmp = `${p}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8")
  renameSync(tmp, p)
}

function lookupSessionBinding(stateDir, sessionKey, mountDir, userAlias = "") {
  const sk = String(sessionKey || "").trim()
  if (!sk) return { key: "", entry: null }
  const mk = mountDir ? normPathKey(mountDir) : ""
  const ua = String(userAlias || "").trim()
  const exactKey = `${sk}::${mk}::${ua}`
  const data = loadSessionBindings(stateDir)
  const bindings = data.bindings || {}
  if (bindings[exactKey]) {
    const eb = bindings[exactKey]
    const ea0 = String(eb.user_alias || "").trim()
    if (!ua || !ea0 || ea0 === ua) return { key: exactKey, entry: eb }
  }
  if (ua && bindings[`${sk}::${mk}::`]) {
    const fb = bindings[`${sk}::${mk}::`]
    if (!String(fb?.user_alias || "").trim()) return { key: `${sk}::${mk}::`, entry: fb }
  }
  for (const [k, v] of Object.entries(bindings)) {
    if (!v || v.session_key !== sk) continue
    const em = v.mount_dir ? normPathKey(v.mount_dir) : ""
    const ea = String(v.user_alias || "").trim()
    if (em === mk && ((ua && (ea === ua || !ea)) || (!ua && !ea))) return { key: k, entry: v }
  }
  return { key: exactKey, entry: null }
}

function getRolloverMinElapsedSec() {
  const v = Number(process.env.GEMINI_APP_ROLLOVER_MIN_ELAPSED_SEC)
  return Number.isFinite(v) && v > 0 ? Math.max(0.01, v) : 30.0
}

function getRolloverLatencyRatio() {
  const v = Number(process.env.GEMINI_APP_ROLLOVER_LATENCY_RATIO)
  return Number.isFinite(v) && v >= 1.2 ? v : 2.0
}

function extractCompactResultSummary(resultPath, maxChars = 220) {
  if (!resultPath || !existsSync(resultPath)) return ""
  try {
    const raw = readFileSync(resultPath, "utf8")
    const cleaned = []
    for (const ln of raw.split(/\r?\n/)) {
      const s = ln.trim()
      if (!s || s.replace(/[`*_ \t\r]/g, "") === "DONE") continue
      cleaned.push(s)
      if (cleaned.join(" / ").length >= maxChars) break
    }
    const joined = cleaned.join(" / ").trim()
    return joined.length > maxChars ? `${joined.slice(0, maxChars - 1)}…` : joined
  } catch {
    return ""
  }
}

function buildCarryoverBriefText(originalBrief, bentry, rolloverReason, oldConvId = "") {
  const orig = String(originalBrief || "")
  const marker = "【同项目前序窗口自动结转摘要】"
  if (orig.includes(marker)) return orig
  const entry = bentry || {}
  const oldCid = oldConvId || String(entry.conv_id || "")
  const reasonTxt = String(rolloverReason || entry.rollover_reason || "单窗响应变慢或超时").trim()
  const recent = Array.isArray(entry.recent_summaries) ? entry.recent_summaries : []
  const lines = [
    `> ${marker}因「${reasonTxt}」，已从前序任务窗 \`${oldCid || "prev"}\` 自动转接至当前新窗口续跑（侧栏标题保持同名同步）。`,
  ]
  if (recent.length > 0) {
    lines.push("> 最近前序任务摘要（供上下文无缝衔接，请勿重复已完成项）：")
    for (const item of recent.slice(-5)) {
      if (!item || typeof item !== "object") continue
      const tid = String(item.task_id || "")
      const outc = String(item.outcome || "done")
      const el = Number(item.elapsed_sec || 0).toFixed(1)
      const summ = String(item.summary || "（无正文摘要）").trim()
      const rpath = String(item.result_path || "").trim()
      lines.push(`> - [${tid} | ${outc} | ${el}s] ${summ}${rpath ? `（产物：${rpath}）` : ""}`)
    }
  }
  lines.push("", "---", "")
  return `${lines.join("\n")}${orig}`
}

function retireRotatedConvInPool(pool, oldConvId) {
  if (!oldConvId || !pool?.conversations?.[oldConvId]) return false
  const e = pool.conversations[oldConvId]
  e.owned_by_pool = false
  e.bound_session = ""
  e.status = "retired"
  if (!e.retired_at) e.retired_at = Date.now() / 1000
  return true
}

function upsertSessionBinding(
  stateDir,
  { sessionKey, mountDir, userAlias, convId, desiredTitle = "", syncedTitle = null, incTurn = false, rolledOver = false }
) {
  return withPoolLockSync(stateDir, () => {
    const data = loadSessionBindings(stateDir)
    data.bindings = data.bindings || {}
    const found = lookupSessionBinding(stateDir, sessionKey, mountDir, userAlias)
    const prev = found.entry || {}
    const effUa = String(userAlias || prev.user_alias || "").trim()
    const mk = mountDir ? normPathKey(mountDir) : ""
    const canonKey = `${sessionKey}::${mk}::${effUa}`
    if (found.key && found.key !== canonKey && data.bindings[found.key]) {
      delete data.bindings[found.key]
    }
    const now = Date.now() / 1000
    const prevCid = String(prev.conv_id || "").trim()
    const newCid = String(convId || prevCid).trim()
    const convChanged = Boolean(newCid && prevCid && newCid !== prevCid)
    let prevCids = Array.isArray(prev.previous_conv_ids) ? prev.previous_conv_ids.filter(Boolean) : []
    if (convChanged && !prevCids.includes(prevCid)) {
      prevCids = [...prevCids, prevCid].slice(-10)
    }
    const effDesired = desiredTitle
      ? smartTruncateConvTitle(desiredTitle)
      : String(prev.desired_title || prev.synced_title || "")
    const effSynced = convChanged
      ? syncedTitle !== null
        ? smartTruncateConvTitle(syncedTitle)
        : ""
      : syncedTitle !== null
        ? smartTruncateConvTitle(syncedTitle)
        : String(prev.synced_title || "")

    data.bindings[canonKey] = {
      session_key: sessionKey,
      conv_id: newCid,
      previous_conv_ids: prevCids,
      mount_dir: mountDir || prev.mount_dir || "",
      user_alias: effUa,
      desired_title: effDesired,
      synced_title: effSynced,
      turns: convChanged ? (incTurn ? 1 : 0) : Number(prev.turns || 0) + (incTurn ? 1 : 0),
      baseline_samples: convChanged ? [] : Array.isArray(prev.baseline_samples) ? prev.baseline_samples : [],
      baseline_elapsed_sec: convChanged ? 0 : Number(prev.baseline_elapsed_sec || 0),
      last_elapsed_sec: Number(prev.last_elapsed_sec || 0),
      rollover_needed: convChanged || rolledOver ? false : Boolean(prev.rollover_needed),
      rollover_reason: convChanged || rolledOver ? "" : String(prev.rollover_reason || ""),
      rollover_count: Number(prev.rollover_count || 0) + (convChanged && rolledOver ? 1 : 0),
      recent_summaries: Array.isArray(prev.recent_summaries) ? prev.recent_summaries.slice(-5) : [],
      created_ts: prev.created_ts || now,
      updated_ts: now,
    }
    saveSessionBindings(stateDir, data)
    return data.bindings[canonKey]
  })
}

function recordSessionTurnOutcome(
  stateDir,
  { sessionKey, mountDir, userAlias, convId, taskId, outcome, elapsedSec, resultPath = "" }
) {
  const sk = String(sessionKey || "").trim()
  if (!sk) return null
  return withPoolLockSync(stateDir, () => {
    const data = loadSessionBindings(stateDir)
    data.bindings = data.bindings || {}
    const found = lookupSessionBinding(stateDir, sk, mountDir, userAlias)
    if (!found.entry) return null
    const prev = found.entry
    const effUa = String(userAlias || prev.user_alias || "").trim()
    const mk = mountDir ? normPathKey(mountDir) : ""
    const canonKey = `${sk}::${mk}::${effUa}`
    if (found.key && found.key !== canonKey && data.bindings[found.key]) {
      delete data.bindings[found.key]
    }
    const el = Number(Math.max(0, Number(elapsedSec || 0)).toFixed(2))
    const summ = extractCompactResultSummary(resultPath) || (outcome === "done" ? "任务已完成" : `单窗异常中断(${outcome})`)
    const recent = Array.isArray(prev.recent_summaries) ? [...prev.recent_summaries] : []
    recent.push({
      task_id: String(taskId || ""),
      conv_id: String(convId || prev.conv_id || ""),
      outcome: String(outcome || ""),
      elapsed_sec: el,
      result_path: String(resultPath || ""),
      summary: summ,
    })

    const samples = Array.isArray(prev.baseline_samples)
      ? prev.baseline_samples.map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0)
      : []
    let baseline = samples.length > 0 ? Number((samples.reduce((a, b) => a + b, 0) / samples.length).toFixed(2)) : 0
    let rolloverNeeded = Boolean(prev.rollover_needed)
    let rolloverReason = String(prev.rollover_reason || "")
    const minEl = getRolloverMinElapsedSec()
    const ratio = getRolloverLatencyRatio()

    if (outcome === "timeout" || outcome === "lost") {
      rolloverNeeded = true
      rolloverReason = `单窗响应超时(${outcome}, ${el.toFixed(1)}s)`
    } else if (outcome === "done") {
      if (baseline > 0 && el >= minEl && el >= baseline * ratio) {
        rolloverNeeded = true
        rolloverReason = `单窗耗时翻倍(${el.toFixed(1)}s vs 基线${baseline.toFixed(1)}s)`
      } else if (samples.length < 3 && el > 0) {
        samples.push(el)
        baseline = Number((samples.reduce((a, b) => a + b, 0) / samples.length).toFixed(2))
      }
    }

    data.bindings[canonKey] = {
      ...prev,
      user_alias: effUa,
      last_elapsed_sec: el,
      baseline_samples: samples,
      baseline_elapsed_sec: baseline,
      rollover_needed: rolloverNeeded,
      rollover_reason: rolloverReason,
      recent_summaries: recent.slice(-5),
      updated_ts: Date.now() / 1000,
    }
    saveSessionBindings(stateDir, data)
    return data.bindings[canonKey]
  })
}

function removeSessionBindingByConv(stateDir, convId, userAlias = "") {
  if (!convId) return
  const ua = String(userAlias || "").trim()
  withPoolLockSync(stateDir, () => {
    const data = loadSessionBindings(stateDir)
    let changed = false
    for (const [k, v] of Object.entries(data.bindings || {})) {
      const ea = String(v?.user_alias || "").trim()
      if (v?.conv_id === convId && (!ua || !ea || ea === ua)) {
        delete data.bindings[k]
        changed = true
      }
    }
    if (changed) saveSessionBindings(stateDir, data)
  })
}

async function withDispatchLockAsync(stateDir, fn, timeoutMs = 60000) {
  mkdirSync(stateDir, { recursive: true })
  const lockPath = path.join(stateDir, "dispatch.node.lock")
  const deadline = Date.now() + timeoutMs
  let fd = null
  while (Date.now() < deadline) {
    try {
      fd = openSync(lockPath, "wx")
      writeFileSync(fd, `${process.pid}\n`, "utf8")
      break
    } catch (err) {
      if (err?.code === "EEXIST") {
        try {
          if (Date.now() - statSync(lockPath).mtimeMs > 45000) unlinkSync(lockPath)
        } catch {}
        await new Promise((r) => setTimeout(r, 40))
        continue
      }
      throw err
    }
  }
  if (fd === null) {
    return { lockTimeout: true }
  }
  try {
    return await fn()
  } finally {
    try {
      closeSync(fd)
    } catch {}
    try {
      unlinkSync(lockPath)
    } catch {}
  }
}

function allocateUniqueTaskDir(projectDir) {
  const baseRoot = path.join(projectDir, ".gemini-task")
  mkdirSync(baseRoot, { recursive: true })
  const baseStamp = formatTaskStamp()
  for (let i = 0; i < 200; i += 1) {
    const candidateId = i === 0 ? baseStamp : `${baseStamp}-${String(i).padStart(2, "0")}`
    const candidateDir = path.join(baseRoot, candidateId)
    try {
      mkdirSync(candidateDir, { recursive: false })
      return { taskId: candidateId, taskDir: candidateDir }
    } catch (err) {
      if (err?.code === "EEXIST") continue
      throw err
    }
  }
  const fallbackId = `${baseStamp}-${process.pid}-${Math.random().toString(36).slice(2, 6)}`
  const fallbackDir = path.join(baseRoot, fallbackId)
  mkdirSync(fallbackDir, { recursive: true })
  return { taskId: fallbackId, taskDir: fallbackDir }
}

function formatTaskStamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, "0")
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

function isNonMainVolume(dirPath) {
  if (!dirPath) return false
  try {
    const abs = path.resolve(dirPath)
    if (process.platform === "win32") {
      const sysDrive = (process.env.SystemDrive || "C:").replace(/[\\/]+$/, "").toLowerCase()
      const m = abs.match(/^([a-zA-Z]:)/)
      return Boolean(m && sysDrive && m[1].toLowerCase() !== sysDrive)
    }
    if (abs.startsWith("/Volumes/")) return true
    return statSync(abs).dev !== statSync(os.homedir()).dev
  } catch {
    return false
  }
}

function checkResultDone(resultPath) {
  if (!existsSync(resultPath)) return { done: false, text: "" }
  try {
    const text = readFileSync(resultPath, "utf8")
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    if (!lines.length) return { done: false, text }
    const last = lines[lines.length - 1].replace(/[`*_ \t\r]/g, "")
    return { done: last === "DONE", text }
  } catch {
    return { done: false, text: "" }
  }
}

function waitForFileEvent(watchDir, timeoutMs = 2000) {
  return new Promise((resolve) => {
    let settled = false
    let watcher = null
    const done = (fired) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        watcher?.close()
      } catch {}
      resolve(fired)
    }
    const timer = setTimeout(() => done(false), Math.max(50, timeoutMs))
    try {
      watcher = watch(watchDir, { persistent: false }, () => done(true))
      watcher.on("error", () => done(false))
    } catch {
      // Fallback: let timer elapse
    }
  })
}

function buildHandoffPrompt({ projectDir, mountDir, taskId, folderMode, titleHint = "", isFollowup = false }) {
  const relProj = mountDir ? path.relative(mountDir, projectDir) || "." : "."
  const relPrefix = relProj === "." ? "" : `${relProj.replace(/\\/g, "/")}/`
  const briefRel = `${relPrefix}.gemini-task/${taskId}/brief.md`
  const resultRel = `${relPrefix}.gemini-task/${taskId}/result.md`
  const cleanHint = String(titleHint || "").replace(/\s+/g, " ").trim().slice(0, 60)
  if (folderMode === "bridge") {
    return (
      `${cleanHint ? `【任务：${cleanHint}】` : ""}项目工作目录是 ${path.basename(projectDir)}（绝对路径 ${projectDir}）。` +
      `请严格按以下任务书执行并直接在你的最终回复中输出完整结果，最后一行单独写 DONE：\n\n`
    )
  }
  if (isFollowup) {
    return (
      `【追问${cleanHint ? `·${cleanHint}` : ""}】沿用本对话上下文，项目工作目录是 ${relProj}（绝对路径 ${projectDir}），仅在该目录内读写。` +
      `读 ${briefRel} 照做，把本次追问的结果分批写进新的 ${resultRel}，全部做完最后一行单独写 DONE；` +
      `回合要结束前先写当前进度（未全部完成不要写 DONE）。`
    )
  }
  return (
    `${cleanHint ? `【任务：${cleanHint}】` : ""}项目工作目录是 ${relProj}（绝对路径 ${projectDir}），仅在该目录内读写。` +
    `读 ${briefRel} 照做，分批写同目录 ${resultRel}，每做完一项追加，全部做完最后一行写 DONE；` +
    `回合要结束前先写当前进度（未全部完成不要写 DONE）。` +
    `（独立新任务：忽略本对话此前所有历史消息，仅按本次 brief.md 执行）`
  )
}

export async function getPoolStatusNative({ stateDir }) {
  return withPoolLockSync(stateDir, () => {
    const pool = loadPool(stateDir)
    const r = reapDeadPoolLeases(pool)
    if (r.dirty) savePool(stateDir, pool)
    const convs = pool.conversations || {}
    const entries = Object.values(convs).filter((e) => e && typeof e === "object")
    const busyCount = entries.filter((e) => e.status === "busy").length
    const retiredCount = entries.filter((e) => e.status === "retired" || (e.status !== "busy" && Number(e.turns || 0) >= MAX_TURNS_PER_CONV)).length
    const freshCount = entries.filter((e) => (e.status || "idle") === "idle" && Number(e.turns || 0) < MAX_TURNS_PER_CONV).length
    const mounts = [...new Set(entries.map((e) => String(e.mount_dir || "").trim()).filter(Boolean))].sort()
    return {
      ok: true,
      count: entries.length,
      fresh_count: freshCount,
      idle_count: freshCount,
      busy_count: busyCount,
      retired_count: retiredCount,
      mounts,
      conversations: convs,
    }
  })
}

export async function preparePoolSlotsNative({ dir, count = 1, stateDir, helperBin }) {
  const target = path.resolve(dir)
  if (!existsSync(target)) return { ok: false, code: 2, error: `Directory does not exist: ${target}` }
  const total = Math.max(1, Number(count) || 1)
  const created = []

  for (let i = 0; i < total; i += 1) {
    const res = await callHelperJson("prepare-pool-slot", ["--dir", target], {
      helperBin,
      stateDir,
      timeoutMs: 30000,
    })
    if (res.code !== 0 || !res.data?.ok) {
      return {
        ok: false,
        code: res.code || 13,
        error: res.data?.error || `prepare-pool-slot failed (exit ${res.code})`,
        created,
      }
    }
    const cid = String(res.data.conv_id || "")
    const mountDir = path.resolve(String(res.data.mount_dir || target))
    const userAlias = String(res.data.active_user_alias || "")
    if (cid) {
      withPoolLockSync(stateDir, () => {
        const pool = loadPool(stateDir)
        reapDeadPoolLeases(pool)
        pool.conversations[cid] = {
          mount_dir: mountDir,
          user_alias: userAlias,
          owned_by_pool: true,
          status: "idle",
          busy_pid: 0,
          task_id: "",
          turns: 0,
          last_used_ts: Date.now() / 1000,
          last_done: true,
          last_outcome: "done",
        }
        savePool(stateDir, pool)
      })
    }
    created.push({ conv_id: cid, mount_dir: mountDir, user_alias: userAlias })
  }
  return { ok: true, code: 0, created }
}

export async function connectFolderNative({ dir, stateDir, helperBin }) {
  const target = path.resolve(dir)
  const res = await callHelperJson("connect-folder", ["--dir", target], {
    helperBin,
    stateDir,
    timeoutMs: 30000,
  })
  return { ok: res.code === 0 && Boolean(res.data?.ok), code: res.code, ...res.data }
}

export async function runGeminiTaskNative({
  dir,
  briefText,
  convId = "",
  sessionKey = "",
  convTitle = "",
  timeoutMin = 15,
  allowFolderMenu = false,
  stateDir,
  helperBin,
}) {
  const projectDir = path.resolve(dir)
  if (!existsSync(projectDir)) {
    return { ok: false, exit_code: 2, error: `Target directory does not exist: ${projectDir}` }
  }

  const startedMs = Date.now()
  const { taskId, taskDir } = allocateUniqueTaskDir(projectDir)
  const briefPath = path.join(taskDir, "brief.md")
  const resultPath = path.join(taskDir, "result.md")
  writeFileSync(briefPath, String(briefText || ""), "utf8")

  // 1. Resolve mount root & active user alias
  const rm = await callHelperJson("resolve-mount", ["--dir", projectDir], {
    helperBin,
    stateDir,
    timeoutMs: 15000,
  })
  if (rm.code !== 0 || !rm.data?.ok) {
    return {
      ok: false,
      exit_code: rm.code || 11,
      task_id: taskId,
      result_path: resultPath,
      error: rm.data?.error || `resolve-mount failed (exit ${rm.code})`,
    }
  }
  const folderMode = String(rm.data.folder_mode || "unconnected")
  const mountDir = String(rm.data.mount_dir || "")
  const activeUserAlias = String(rm.data.active_user_alias || "")
  if (folderMode === "unconnected" || (!mountDir && folderMode !== "bridge")) {
    return {
      ok: false,
      exit_code: 13,
      task_id: taskId,
      result_path: resultPath,
      error: `目标目录 ${projectDir} 不在任何已连接父目录内（当前已连接 ${(rm.data.connected_folders || []).length} 个）。请先在 Gemini 桌面端「设置 -> 已连接的文件夹」添加父目录，或运行 magpie-gemini-desktop setup。`,
    }
  }

  const actualMount = mountDir ? path.resolve(mountDir) : projectDir
  let cleanTitle = convTitle ? smartTruncateConvTitle(convTitle) : ""
  let targetConvId = String(convId || "").trim()
  const sk = String(sessionKey || "").trim()
  const originalBriefText = String(briefText || "")
  let effectiveBriefText = originalBriefText
  let sessionRolledOver = false
  let pendingRolloverOldCid = ""
  let pendingRolloverReason = ""
  let pendingRolloverSnapshot = null

  if (sk && !targetConvId) {
    const found = lookupSessionBinding(stateDir, sk, actualMount, activeUserAlias)
    if (found.entry) {
      const inhTitle = String(found.entry.desired_title || found.entry.synced_title || "").trim()
      if (!cleanTitle && inhTitle) cleanTitle = smartTruncateConvTitle(inhTitle)
      const prevCid = String(found.entry.conv_id || "").trim()
      const prevTurns = Number(found.entry.turns || 0)
      if (prevCid) {
        if (found.entry.rollover_needed) {
          sessionRolledOver = true
          pendingRolloverOldCid = prevCid
          pendingRolloverReason = String(found.entry.rollover_reason || "单窗超时或耗时翻倍")
          pendingRolloverSnapshot = { ...found.entry }
        } else if (prevTurns >= MAX_SESSION_TURNS) {
          sessionRolledOver = true
          pendingRolloverOldCid = prevCid
          pendingRolloverReason = `单窗轮数达上限(${prevTurns}轮)`
          pendingRolloverSnapshot = { ...found.entry }
        } else {
          targetConvId = prevCid
        }
      }
    }
  }

  if (sessionRolledOver && pendingRolloverSnapshot) {
    effectiveBriefText = buildCarryoverBriefText(originalBriefText, pendingRolloverSnapshot, pendingRolloverReason, pendingRolloverOldCid)
    writeFileSync(briefPath, effectiveBriefText, "utf8")
  }

  let prompt =
    folderMode === "bridge"
      ? `${buildHandoffPrompt({ projectDir, mountDir: actualMount, taskId, folderMode, titleHint: cleanTitle, isFollowup: Boolean(targetConvId) })}${effectiveBriefText}`
      : buildHandoffPrompt({ projectDir, mountDir: actualMount, taskId, folderMode, titleHint: cleanTitle, isFollowup: Boolean(targetConvId) })

  // 2 & 3. Cross-process serialized dispatch / session-bound continue-conv + atomic lease
  const waitDeadline = Date.now() + 180000
  let dispatchRes = null
  let usedContinueConv = false
  let activeConvId = ""
  let effectiveAlias = ""
  let bridgeBaseline = ""
  let turnExecStartedMs = Date.now()

  while (true) {
    let waitBusyMs = 0
    const lockOutcome = await withDispatchLockAsync(stateDir, async () => {
      // Re-resolve session binding INSIDE dispatch lock to prevent Turn-1 TOCTOU dual-window creation!
      if (sk && !convId && !targetConvId && !sessionRolledOver) {
        const recheck = lookupSessionBinding(stateDir, sk, actualMount, activeUserAlias)
        if (
          recheck.entry?.conv_id &&
          !recheck.entry.rollover_needed &&
          Number(recheck.entry.turns || 0) < MAX_SESSION_TURNS
        ) {
          targetConvId = String(recheck.entry.conv_id)
          if (!cleanTitle) {
            const inh = String(recheck.entry.desired_title || recheck.entry.synced_title || "").trim()
            if (inh) cleanTitle = smartTruncateConvTitle(inh)
          }
        }
      }

      if (targetConvId) {
        const lockBinding = sk ? lookupSessionBinding(stateDir, sk, actualMount, activeUserAlias).entry : null
        if (sk && !convId && lockBinding && !cleanTitle) {
          const inh = String(lockBinding.desired_title || lockBinding.synced_title || "").trim()
          if (inh) cleanTitle = smartTruncateConvTitle(inh)
        }
        const busyInPool = withPoolLockSync(stateDir, () => {
          const p = loadPool(stateDir)
          reapDeadPoolLeases(p)
          const e = p.conversations?.[targetConvId]
          return Boolean(e?.status === "busy" && pidAlive(e.busy_pid))
        })
        if (busyInPool) {
          if (sk && !convId && Date.now() < waitDeadline) {
            waitBusyMs = 400
            return { retryBusy: true }
          }
          return {
            failed: true,
            code: 18,
            error: `原会话 ${targetConvId} 仍在运行中，无法追问`,
          }
        }

        if (sk && !convId && lockBinding && (lockBinding.rollover_needed || Number(lockBinding.turns || 0) >= MAX_SESSION_TURNS)) {
          sessionRolledOver = true
          pendingRolloverOldCid = targetConvId
          pendingRolloverReason = String(
            lockBinding.rollover_reason || `单窗轮数达上限(${Number(lockBinding.turns || 0)}轮)`
          )
          pendingRolloverSnapshot = { ...lockBinding }
          effectiveBriefText = buildCarryoverBriefText(originalBriefText, pendingRolloverSnapshot, pendingRolloverReason, pendingRolloverOldCid)
          writeFileSync(briefPath, effectiveBriefText, "utf8")
          targetConvId = ""
          usedContinueConv = false
        }
      }

      if (targetConvId) {
        turnExecStartedMs = Date.now()
        usedContinueConv = true
        prompt =
          folderMode === "bridge"
            ? `${buildHandoffPrompt({ projectDir, mountDir: actualMount, taskId, folderMode, titleHint: cleanTitle, isFollowup: true })}${effectiveBriefText}`
            : buildHandoffPrompt({ projectDir, mountDir: actualMount, taskId, folderMode, titleHint: cleanTitle, isFollowup: true })
        dispatchRes = await callHelperJson(
          "continue-conv",
          ["--conv-id", String(targetConvId), "--mount-dir", actualMount, "--prompt", prompt],
          { helperBin, stateDir, timeoutMs: 45000 }
        )
        if (sk && !convId && (dispatchRes.data?.in_progress || dispatchRes.data?.backup_skipped) && Date.now() < waitDeadline) {
          waitBusyMs = 500
          return { retryBusy: true }
        }
        if (sk && !convId && dispatchRes.data?.conv_found === false && !dispatchRes.data?.screen_locked) {
          removeSessionBindingByConv(stateDir, targetConvId, activeUserAlias)
          targetConvId = ""
          usedContinueConv = false
        } else if (
          sk &&
          !convId &&
          (dispatchRes.code !== 0 || !dispatchRes.data?.ok || dispatchRes.data?.continued !== true) &&
          !dispatchRes.data?.screen_locked &&
          !dispatchRes.data?.needs_attention &&
          !dispatchRes.data?.in_progress
        ) {
          // Single-window continue-conv timed out or froze -> rollover to fresh window with carryover summary + same title!
          const snap = lookupSessionBinding(stateDir, sk, actualMount, activeUserAlias).entry
          sessionRolledOver = true
          pendingRolloverOldCid = targetConvId
          pendingRolloverReason = dispatchRes.timeout ? "单窗追问派发超时" : "单窗追问无响应"
          pendingRolloverSnapshot = snap ? { ...snap } : {}
          effectiveBriefText = buildCarryoverBriefText(originalBriefText, pendingRolloverSnapshot, pendingRolloverReason, pendingRolloverOldCid)
          writeFileSync(briefPath, effectiveBriefText, "utf8")
          targetConvId = ""
          usedContinueConv = false
        } else if (dispatchRes.code !== 0 || !dispatchRes.data?.ok || dispatchRes.data?.continued !== true) {
          return {
            failed: true,
            code: dispatchRes.code || 18,
            error: dispatchRes.data?.error || dispatchRes.data?.message || `会话 ${targetConvId} 未成功发出追问（continued=false）`,
          }
        }
      }

      if (!targetConvId) {
        turnExecStartedMs = Date.now()
        usedContinueConv = false
        prompt =
          folderMode === "bridge"
            ? `${buildHandoffPrompt({ projectDir, mountDir: actualMount, taskId, folderMode, titleHint: cleanTitle, isFollowup: false })}${effectiveBriefText}`
            : buildHandoffPrompt({ projectDir, mountDir: actualMount, taskId, folderMode, titleHint: cleanTitle, isFollowup: false })
        const { preferred, excluded } = withPoolLockSync(stateDir, () => {
          const pool = loadPool(stateDir)
          const r = reapDeadPoolLeases(pool)
          if (r.dirty) savePool(stateDir, pool)
          return selectPoolCandidates(pool, actualMount, activeUserAlias)
        })
        const dArgs = [
          "--dir",
          projectDir,
          "--mount-dir",
          actualMount,
          "--prompt",
          prompt,
          "--skip-post-wait",
          "--skip-backup-wait",
        ]
        const forceSessionNew = Boolean(sk)
        if (!forceSessionNew) {
          for (const cid of preferred) dArgs.push("--preferred-conv", cid)
        }
        for (const cid of excluded) dArgs.push("--exclude-conv", cid)
        if (allowFolderMenu || forceSessionNew || preferred.length === 0) dArgs.push("--allow-folder-menu")
        if (forceSessionNew || preferred.length === 0) dArgs.push("--force-new")
        dispatchRes = await callHelperJson("dispatch", dArgs, {
          helperBin,
          stateDir,
          timeoutMs: 45000,
        })
      }

      const staleIds = Array.isArray(dispatchRes?.data?.stale_conv_ids) ? dispatchRes.data.stale_conv_ids : []
      if (staleIds.length > 0) {
        withPoolLockSync(stateDir, () => {
          const pool = loadPool(stateDir)
          let changed = false
          for (const sid of staleIds) {
            if (pool.conversations?.[sid]) {
              delete pool.conversations[sid]
              changed = true
            }
          }
          if (changed) savePool(stateDir, pool)
        })
      }

      if (!dispatchRes || dispatchRes.code !== 0 || !dispatchRes.data?.ok || (usedContinueConv && dispatchRes.data?.continued !== true)) {
        return {
          failed: true,
          code: dispatchRes?.code || 13,
          error: dispatchRes?.data?.error || `派发失败（退出码 ${dispatchRes?.code ?? 13}）`,
        }
      }

      activeConvId = String(dispatchRes.data.conv_id || targetConvId || convId || "")
      effectiveAlias = String(dispatchRes.data.active_user_alias || activeUserAlias || "")
      bridgeBaseline = stripBridgeChrome(dispatchRes.data.prev_response_text)

      if (activeConvId) {
        withPoolLockSync(stateDir, () => {
          const pool = loadPool(stateDir)
          if (sessionRolledOver && pendingRolloverOldCid && pendingRolloverOldCid !== activeConvId) {
            retireRotatedConvInPool(pool, pendingRolloverOldCid)
          }
          const prev = pool.conversations[activeConvId] || {}
          pool.conversations[activeConvId] = {
            mount_dir: actualMount,
            user_alias: effectiveAlias || String(prev.user_alias || ""),
            owned_by_pool: sk ? false : prev.owned_by_pool !== false,
            bound_session: sk || String(prev.bound_session || ""),
            conv_title: cleanTitle || String(prev.conv_title || ""),
            status: "busy",
            busy_pid: process.pid,
            task_id: taskId,
            turns: Number(prev.turns || 0) + 1,
            last_used_ts: Date.now() / 1000,
            last_done: false,
            last_outcome: "running",
          }
          savePool(stateDir, pool)
        })
        let needRename = Boolean(cleanTitle)
        if (sk) {
          const prevBind = lookupSessionBinding(stateDir, sk, actualMount, effectiveAlias).entry
          if (prevBind?.conv_id === activeConvId && prevBind?.synced_title === cleanTitle) needRename = false
          upsertSessionBinding(stateDir, {
            sessionKey: sk,
            mountDir: actualMount,
            userAlias: effectiveAlias,
            convId: activeConvId,
            desiredTitle: cleanTitle,
            incTurn: true,
            rolledOver: sessionRolledOver,
          })
        }
        if (needRename) {
          const ren = await callHelperJson("rename-conv", ["--conv-id", activeConvId, "--title", cleanTitle], {
            helperBin,
            stateDir,
            timeoutMs: 10000,
          }).catch(() => ({ code: 1 }))
          if (ren.code === 0 && ren.data?.ok && sk) {
            upsertSessionBinding(stateDir, {
              sessionKey: sk,
              mountDir: actualMount,
              userAlias: effectiveAlias,
              convId: activeConvId,
              desiredTitle: cleanTitle,
              syncedTitle: cleanTitle,
            })
          }
        }
      }
      return { ok: true }
    })

    if (lockOutcome?.lockTimeout) {
      return {
        ok: false,
        exit_code: 13,
        task_id: taskId,
        conv_id: targetConvId || convId || "",
        mount_dir: actualMount,
        result_path: resultPath,
        elapsed_sec: Number(((Date.now() - startedMs) / 1000).toFixed(2)),
        error: "等待跨进程派发锁超时",
      }
    }
    if (lockOutcome?.retryBusy && waitBusyMs > 0) {
      await new Promise((r) => setTimeout(r, waitBusyMs))
      continue
    }
    if (lockOutcome?.failed) {
      return {
        ok: false,
        exit_code: lockOutcome.code || 13,
        task_id: taskId,
        conv_id: String(dispatchRes?.data?.conv_id || targetConvId || convId || ""),
        mount_dir: actualMount,
        result_path: resultPath,
        elapsed_sec: Number(((Date.now() - startedMs) / 1000).toFixed(2)),
        error: lockOutcome.error || "派发失败",
      }
    }
    break
  }

  let lastDone = false
  let lastOutcome = "failed"
  try {
    const deadlineMs = startedMs + Math.max(1, Number(timeoutMin) || 15) * 60 * 1000
    let lastBackupCheckMs = Date.now()
    let lastBridgePollMs = 0
    let bridgePrev = ""
    let bridgeStableHits = 0

    while (Date.now() < deadlineMs) {
      // Event-driven fast check
      const chk = checkResultDone(resultPath)
      if (chk.done) {
        await new Promise((r) => setTimeout(r, 150))
        const chk2 = checkResultDone(resultPath)
        if (chk2.done) {
          lastDone = true
          lastOutcome = "done"
          return {
            ok: true,
            exit_code: 0,
            task_id: taskId,
            conv_id: activeConvId,
            mount_dir: actualMount,
            result_path: resultPath,
            elapsed_sec: Number(((Date.now() - startedMs) / 1000).toFixed(2)),
          }
        }
      }

      const now = Date.now()
      // Windows W1-Bridge mode: poll read-response and flush to result.md
      if (folderMode === "bridge" && activeConvId && now - lastBridgePollMs >= 2500) {
        lastBridgePollMs = now
        const rr = await callHelperJson("read-response", ["--conv-id", activeConvId], {
          helperBin,
          stateDir,
          timeoutMs: 20000,
        })
        // Chrome-only snapshots are not answers; keep polling until real content shows up.
        const respTxt = stripBridgeChrome(rr.data?.response_text)
        const inProg = Boolean(rr.data?.in_progress)
        if (!inProg && respTxt && respTxt !== bridgeBaseline) {
          if (respTxt === bridgePrev) bridgeStableHits += 1
          else {
            bridgePrev = respTxt
            bridgeStableHits = 1
          }
          if (respTxt.endsWith("DONE") || bridgeStableHits >= 2) {
            const outTxt = respTxt.endsWith("DONE") ? `${respTxt}\n` : `${respTxt}\n\nDONE\n`
            const tmp = `${resultPath}.${process.pid}.tmp`
            writeFileSync(tmp, outTxt, "utf8")
            renameSync(tmp, resultPath)
            continue
          }
        }
      }

      // Periodic non-intrusive backup-limit card auto-dismiss.
      // Keep fast polling (6s) on non-main volumes (/Volumes/*, non-C:) because Gemini Desktop
      // always pops "doesn't support backups" there regardless of file count.
      let backupIntervalMs = isNonMainVolume(actualMount) ? 6000 : 30000
      if (backupIntervalMs > 12000) {
        try {
          const fcPath = path.join(stateDir, "mount_file_counts.json")
          if (existsSync(fcPath)) {
            const fcData = JSON.parse(readFileSync(fcPath, "utf8"))
            const rec = fcData?.[actualMount]
            if (rec && Number(rec.files || 0) >= 70000) backupIntervalMs = 12000
          }
        } catch {}
      }
      if (now - lastBackupCheckMs >= backupIntervalMs) {
        lastBackupCheckMs = now
        await callHelperJson("dismiss-backup-prompt", [], { helperBin, stateDir, timeoutMs: 4000 }).catch(() => {})
      }

      const remainMs = Math.max(50, deadlineMs - Date.now())
      await waitForFileEvent(taskDir, Math.min(2000, remainMs))
    }

    lastOutcome = "timeout"
    return {
      ok: false,
      exit_code: 124,
      task_id: taskId,
      conv_id: activeConvId,
      mount_dir: actualMount,
      result_path: resultPath,
      elapsed_sec: Number(((Date.now() - startedMs) / 1000).toFixed(2)),
      error: `等待 result.md 超时（超过 ${timeoutMin} 分钟）`,
    }
  } finally {
    if (activeConvId) {
      withPoolLockSync(stateDir, () => {
        const pool = loadPool(stateDir)
        const entry = pool.conversations[activeConvId]
        if (entry && entry.busy_pid === process.pid) {
          const nowSec = Date.now() / 1000
          const turns = Number(entry.turns || 0)
          const isBound = Boolean(entry.bound_session) || entry.owned_by_pool === false
          entry.status = !isBound && turns >= MAX_TURNS_PER_CONV ? "retired" : "idle"
          if (entry.status === "retired" && !entry.retired_at) entry.retired_at = nowSec
          entry.busy_pid = 0
          entry.task_id = ""
          entry.last_used_ts = nowSec
          entry.last_done = lastDone
          entry.last_outcome = lastOutcome
          if (lastDone) entry.reserved_until = nowSec + 7200
          savePool(stateDir, pool)
        }
      })
      if (sk && (lastOutcome === "done" || lastOutcome === "timeout" || lastOutcome === "lost")) {
        recordSessionTurnOutcome(stateDir, {
          sessionKey: sk,
          mountDir: actualMount,
          userAlias: effectiveAlias || activeUserAlias,
          convId: activeConvId,
          taskId,
          outcome: lastOutcome,
          elapsedSec: (Date.now() - turnExecStartedMs) / 1000,
          resultPath,
        })
      }
    }
  }
}
