import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  buildProfiledBrief,
  collectJobs,
  CORE_DIR,
  dispatchAsync,
  dispatchSync,
  getPoolStatus,
  getStats,
  parseTrailingJson,
  PKG_ROOT,
  runDoctor,
  upsertJobRecord,
} from "../lib/runtime.mjs"
import { ensureMountUnderLimit } from "../lib/cache-guard.mjs"
import { isInteractiveDesktopEnv, planOnboardingActions } from "../lib/onboarding.mjs"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")
const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"))

test("Magpie check.mjs contract: main exports ONLY plugin functions and valid tools", async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, pkg.main)).href)
  const entries = Object.entries(mod)
  assert.ok(entries.length >= 1, "main must export at least one plugin function")

  // OpenCode 1.x rejects non-function exports on main
  for (const [k, v] of entries) {
    assert.equal(typeof v, "function", `main export ${k} must be a function for OpenCode 1.x compatibility`)
  }

  const scratch = mkdtempSync(path.join(os.tmpdir(), "magpie-check-"))
  try {
    const client = {
      app: { log: async () => {} },
      auth: { set: async () => {} },
      tui: { showToast: async () => {} },
      config: { get: async () => ({ data: {} }) },
    }
    const hooks = await mod.GeminiDesktopTools({ client, directory: scratch, worktree: scratch, project: {} })
    assert.ok(hooks && typeof hooks === "object", "plugin must return hooks object")
    assert.equal(hooks.auth, undefined, "tools-only non-proxy plugin must NOT declare auth/provider")
    assert.ok(hooks.tool && typeof hooks.tool === "object", "plugin must expose hooks.tool")

    const toolEntries = Object.entries(hooks.tool)
    assert.equal(toolEntries.length, 8, "expected 8 MCP tools")
    for (const [name, def] of toolEntries) {
      assert.match(name, /^[A-Za-z0-9_-]{1,48}$/, `invalid tool name: ${name}`)
      assert.equal(typeof def.description, "string", `${name}: missing description`)
      assert.ok(def.description.trim().length > 10, `${name}: description too short`)
      assert.ok(def.args && typeof def.args === "object", `${name}: missing JSON Schema args`)
      assert.equal(typeof def.execute, "function", `${name}: missing execute()`)
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("Magpie page & files contract: page icon inside page/ and listed in package.json files", () => {
  const pg = pkg.magpie?.page
  assert.ok(pg && pg.file && pg.icon, "magpie.page file and icon must be declared")
  const pageDir = path.posix.dirname(path.posix.normalize(pg.file))
  const iconNorm = path.posix.normalize(pg.icon)
  assert.ok(iconNorm.startsWith(pageDir + "/"), `page icon ${pg.icon} must live inside ${pageDir}/`)
  assert.ok(existsSync(path.join(ROOT, pg.file)), `missing ${pg.file}`)
  assert.ok(existsSync(path.join(ROOT, pg.icon)), `missing ${pg.icon}`)
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes("page"), "package.json files must include page")
  assert.ok(pkg.files.includes("index.mjs"), "package.json files must include index.mjs")
  assert.ok(pkg.files.includes("core"), "package.json files must include core")
})

test("Magpie registry.mjs contract: PR snippet passes registryProblems rules", () => {
  const doc = readFileSync(path.join(ROOT, "docs", "MAGPIE_REGISTRY_PR.md"), "utf8")
  const m = doc.match(/```json\s*([\s\S]*?)\s*```/)
  assert.ok(m, "MAGPIE_REGISTRY_PR.md must include a ```json registry entry")
  const entry = JSON.parse(m[1])
  const allowedFields = ["package", "name", "icon", "providers", "community", "replaces", "kind", "summary"]
  const allowedKinds = ["middleware", "hooks", "agent", "tools", "page", "privacy"]

  for (const k of Object.keys(entry)) {
    assert.ok(allowedFields.includes(k), `unknown registry field: ${k}`)
  }
  assert.equal(entry.package, pkg.name)
  assert.match(entry.package, /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/)
  assert.equal(entry.kind, "tools")
  assert.ok(allowedKinds.includes(entry.kind))
  assert.equal(entry.community, true)
  assert.equal(entry.providers, undefined, "kind=tools entry must not claim provider IDs")
  assert.ok(typeof entry.summary?.en === "string" && entry.summary.en.trim().length > 40)
  assert.ok(typeof entry.summary?.zh === "string" && entry.summary.zh.trim().length > 40)
})

test(".ga-brain profile pointer injection and [重] heavy prefix", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "mgd-brain-"))
  try {
    mkdirSync(path.join(tmp, ".ga-brain"), { recursive: true })
    writeFileSync(path.join(tmp, ".ga-brain", "TASTE-IMAGE.md"), "# custom image taste\n", "utf8")
    writeFileSync(path.join(tmp, ".ga-brain", "PROTOCOL.md"), "# protocol\n", "utf8")
    const nested = path.join(tmp, "sub", "app")
    mkdirSync(nested, { recursive: true })

    const out = buildProfiledBrief("Render 2K diagram", { profile: "image", dir: nested, heavy: true })
    assert.ok(out.startsWith("[重]"), "heavy=true must prepend [重]")
    assert.ok(out.includes("TASTE-IMAGE.md"), "must inject workspace TASTE-IMAGE.md pointer")
    assert.ok(out.includes("PROTOCOL.md"), "must inject workspace PROTOCOL.md pointer")
    assert.ok(out.includes("Render 2K diagram"))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("Zero-Python native runtime & pure-Node 100k cache guard pruning/protection", () => {
  const coreFiles = readdirSync(CORE_DIR).sort()
  assert.deepEqual(coreFiles, ["ax_helper.swift", "uia_helper.cs"], "core/ must contain ONLY native Swift & C# sources (zero Python)")

  const scratch = mkdtempSync(path.join(os.tmpdir(), "mgd-cache-"))
  const stateDir = path.join(scratch, "state")
  const mountDir = path.join(scratch, "mount")
  const oldProj = path.join(mountDir, "old-proj")
  const activeProj = path.join(mountDir, "active-proj")
  const keepProj = path.join(mountDir, "keep-proj")
  mkdirSync(path.join(oldProj, "node_modules"), { recursive: true })
  mkdirSync(path.join(activeProj, "node_modules"), { recursive: true })
  mkdirSync(path.join(keepProj, "node_modules"), { recursive: true })
  writeFileSync(path.join(oldProj, "package.json"), "{}\n")
  writeFileSync(path.join(activeProj, "package.json"), "{}\n")
  writeFileSync(path.join(keepProj, "package.json"), "{}\n")
  writeFileSync(path.join(keepProj, ".keep-cache"), "")

  const oldDate = new Date(Date.now() - 10 * 86400 * 1000)
  for (let i = 0; i < 60; i += 1) {
    const f1 = path.join(oldProj, "node_modules", `f${i}.js`)
    const f2 = path.join(activeProj, "node_modules", `f${i}.js`)
    const f3 = path.join(keepProj, "node_modules", `f${i}.js`)
    writeFileSync(f1, "x")
    writeFileSync(f2, "x")
    writeFileSync(f3, "x")
    utimesSync(f1, oldDate, oldDate)
    utimesSync(f3, oldDate, oldDate)
  }
  utimesSync(path.join(oldProj, "package.json"), oldDate, oldDate)
  utimesSync(path.join(oldProj, "node_modules"), oldDate, oldDate)

  try {
    const res = ensureMountUnderLimit(mountDir, {
      activeDir: activeProj,
      mounts: [mountDir],
      highWater: 100,
      lowWater: 80,
      forceScan: true,
      checkProcesses: false,
      stateDir,
    })
    assert.equal(res.action, "pruned")
    assert.equal(existsSync(path.join(oldProj, "node_modules")), false, "oldest inactive node_modules must be pruned")
    assert.equal(existsSync(path.join(oldProj, "package.json")), true, "source/manifest files must NEVER be pruned")
    assert.equal(existsSync(path.join(activeProj, "node_modules")), true, "active workspace must be protected")
    assert.equal(existsSync(path.join(keepProj, "node_modules")), true, ".keep-cache marker must be protected")
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("CLI --help, stats, and doctor tool execute cleanly without throwing", async () => {
  const cli = path.join(ROOT, "bin", "magpie-gemini-desktop.mjs")
  const helpOut = execFileSync(process.execPath, [cli, "--help"], { encoding: "utf8", timeout: 10000 })
  assert.ok(helpOut.includes("magpie-gemini-desktop"))

  const docRes = await runDoctor({ compile: false })
  assert.equal(typeof docRes.ok, "boolean")
  assert.equal(typeof docRes.helper_bin, "string")

  const mod = await import(pathToFileURL(path.join(ROOT, "index.mjs")).href)
  const { tool } = await mod.GeminiDesktopTools({ directory: ROOT })
  const statsJson = JSON.parse(await tool.stats.execute({ days: 7 }))
  assert.equal(typeof statsJson.total_jobs, "number")
})

test("parseTrailingJson handles nested, multiline, prefixed, and trailing-noise JSON", () => {
  assert.deepEqual(parseTrailingJson('{"a": 1}'), { a: 1 })
  assert.deepEqual(
    parseTrailingJson('warning: something happened\n{"ok": true, "nested": {"x": 1, "y": [2, 3]}}'),
    { ok: true, nested: { x: 1, y: [2, 3] } }
  )
  assert.deepEqual(
    parseTrailingJson('noise {not json}\n{\n  "ok": true,\n  "inner": {\n    "k": "v"\n  }\n}\ntrailing text'),
    { ok: true, inner: { k: "v" } }
  )
  assert.deepEqual(parseTrailingJson('{"old": 1}\n{"new": {"v": 2}}'), { new: { v: 2 } })
  assert.equal(parseTrailingJson("plain non-json text"), null)
})

test("getStats accurately reads cache_cleanup.jsonl and auto_heal.jsonl field schemas and epoch timestamps", async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "mgd-stats-state-"))
  const prevStateDir = process.env.GEMINI_APP_RUN_STATE_DIR
  process.env.GEMINI_APP_RUN_STATE_DIR = stateDir
  try {
    const nowSec = Math.floor(Date.now() / 1000)
    const oldSec = nowSec - 15 * 86400

    // Match exact schema written by core/cache_cleaner.py (ts epoch sec, files_freed, bytes_freed)
    writeFileSync(
      path.join(stateDir, "cache_cleanup.jsonl"),
      [
        JSON.stringify({ ts: oldSec, iso: "2020-01-01T00:00:00", files_freed: 9999, bytes_freed: 100 * 1048576 }),
        JSON.stringify({ ts: nowSec - 60, iso: new Date().toISOString(), files_freed: 1234, bytes_freed: 5242880 }),
      ].join("\n") + "\n",
      "utf8"
    )

    // Match exact schema written by core/auto_heal.py (ts epoch sec, actions array)
    writeFileSync(
      path.join(stateDir, "auto_heal.jsonl"),
      [
        JSON.stringify({ ts: oldSec, actions: ["reaped_dead_leases:1"] }),
        JSON.stringify({ ts: nowSec - 120, actions: ["reaped_dead_leases:2", "pruned_old_caches:1234_files"] }),
        JSON.stringify({ ts: nowSec - 30, actions: [] }),
      ].join("\n") + "\n",
      "utf8"
    )

    writeFileSync(
      path.join(stateDir, "magpie_metrics.jsonl"),
      JSON.stringify({
        ts: new Date().toISOString(),
        ok: true,
        label: "unit-test",
        duration_sec: 12.5,
        saved_tokens_est: 4200,
      }) + "\n",
      "utf8"
    )

    const stats = await getStats(7)
    assert.equal(stats.total_jobs, 1)
    assert.equal(stats.ok_jobs, 1)
    assert.equal(stats.saved_tokens_est, 4200)
    assert.equal(stats.cache_freed_files, 1234, "must read files_freed and filter out >7d epoch timestamps")
    assert.equal(stats.cache_freed_mb, 5, "must convert bytes_freed to MB")
    assert.equal(stats.heal_runs, 2, "must filter out >7d auto_heal epoch timestamps")
    assert.equal(stats.heal_recovered, 1, "must count non-empty actions arrays as recovered")
  } finally {
    if (prevStateDir === undefined) delete process.env.GEMINI_APP_RUN_STATE_DIR
    else process.env.GEMINI_APP_RUN_STATE_DIR = prevStateDir
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test("pool-status --json returns structured JSON and dispatchSync/dispatchAsync work end-to-end with mock helper", async () => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "mgd-e2e-"))
  const stateDir = path.join(scratch, "state")
  const workDir = path.join(scratch, "workspace")
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })

  const mockHelper = path.join(scratch, "mock-helper.mjs")
  writeFileSync(
    mockHelper,
    `import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

const args = process.argv.slice(2)
const cmd = args[0] || ""
const getArg = (flag) => {
  const idx = args.indexOf(flag)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : ""
}

if (cmd === "resolve-mount") {
  const d = getArg("--dir")
  console.log(JSON.stringify({ ok: true, folder_mode: "exact", mount_dir: d, connected_folders: [d], active_user_alias: "user1" }))
} else if (cmd === "dispatch") {
  const d = getArg("--dir")
  let prompt = getArg("--prompt")
  if (!prompt) {
    const pf = getArg("--prompt-file")
    if (pf && existsSync(pf)) prompt = readFileSync(pf, "utf8")
  }
  const m = prompt.match(/\\.gemini-task[/\\\\]([^/\\\\\\s]+)[/\\\\]result\\.md/)
  const taskDir = m
    ? path.join(d, ".gemini-task", m[1])
    : path.join(d, ".gemini-task", readdirSync(path.join(d, ".gemini-task")).sort().pop())
  writeFileSync(path.join(taskDir, "result.md"), "状态: ok\\n结论: mock verified\\nDONE\\n", "utf8")
  console.log(JSON.stringify({ ok: true, conv_id: "mock-conv-001", mount_dir: d, folder_mode: "exact", dispatch_mode: "reuse", active_user_alias: "user1" }))
} else if (cmd === "conv-status") {
  console.log(JSON.stringify({ ok: true, conv_found: true, in_progress: false, needs_attention: false }))
} else if (cmd === "check") {
  console.log(JSON.stringify({ ok: true, trusted: true, gemini_running: true, active_user_alias: "user1" }))
} else {
  console.log(JSON.stringify({ ok: true }))
}
`,
    "utf8"
  )

  const prevStateDir = process.env.GEMINI_APP_RUN_STATE_DIR
  const prevHelperBin = process.env.GEMINI_APP_RUN_HELPER_BIN
  process.env.GEMINI_APP_RUN_STATE_DIR = stateDir
  process.env.GEMINI_APP_RUN_HELPER_BIN = mockHelper

  try {
    // 1. Validation checks
    const badBrief = await dispatchSync({ dir: workDir, brief_text: "   " })
    assert.equal(badBrief.ok, false)
    assert.match(badBrief.error, /brief_text/i)

    const badAsync = dispatchAsync({ dir: path.join(scratch, "does-not-exist"), brief_text: "hi" })
    assert.equal(badAsync.ok, false)
    assert.match(badAsync.error, /does not exist/i)

    // 2. Synchronous dispatch end-to-end (validates --brief flag, --json output, result.md read, conv_id)
    const syncRes = await dispatchSync({ dir: workDir, brief_text: "Write mock report", timeout: 2, label: "sync-e2e" })
    assert.equal(syncRes.ok, true, `dispatchSync failed: ${syncRes.error}`)
    assert.equal(syncRes.conv_id, "mock-conv-001")
    assert.ok(syncRes.result.includes("mock verified"))
    assert.ok(existsSync(syncRes.result_path))

    // 3. Structured pool-status --json
    const poolStatus = await getPoolStatus()
    assert.equal(poolStatus.pool.ok, true)
    assert.equal(poolStatus.pool.count, 1)
    assert.equal(poolStatus.pool.idle_count, 1)
    assert.equal(poolStatus.pool.busy_count, 0)

    // 4. Async dispatch + collectJobs
    const asyncStart = dispatchAsync({ dir: workDir, brief_text: "Write async mock report", timeout: 2, label: "async-e2e" })
    assert.ok(asyncStart.job_id)
    const collected = await collectJobs({ job_id: asyncStart.job_id, wait_sec: 15 })
    assert.equal(collected.status, "done", `async job did not finish cleanly: ${JSON.stringify(collected)}`)
    assert.equal(collected.ok, true)
    assert.equal(collected.conv_id, "mock-conv-001")
    assert.ok(collected.result.includes("mock verified"))

    // 5. Concurrent-safe upsertJobRecord preserves sibling keys
    upsertJobRecord("lock-test-1", { status: "running", started_at: new Date().toISOString() })
    upsertJobRecord("lock-test-1", { pid: 12345 })
    const listed = await collectJobs({})
    assert.ok(listed.jobs.some((j) => j.job_id === "lock-test-1" && j.pid === 12345 && j.status === "running"))
  } finally {
    if (prevStateDir === undefined) delete process.env.GEMINI_APP_RUN_STATE_DIR
    else process.env.GEMINI_APP_RUN_STATE_DIR = prevStateDir
    if (prevHelperBin === undefined) delete process.env.GEMINI_APP_RUN_HELPER_BIN
    else process.env.GEMINI_APP_RUN_HELPER_BIN = prevHelperBin
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("Onboarding anti-popup CI/test guard and macOS/Windows action planner", () => {
  assert.equal(isInteractiveDesktopEnv({ CI: "true" }, "/tmp", []), false)
  assert.equal(isInteractiveDesktopEnv({ NODE_ENV: "test" }, "/tmp", []), false)
  assert.equal(isInteractiveDesktopEnv({ NODE_TEST_CONTEXT: "child-v8" }, "/tmp", []), false)
  assert.equal(isInteractiveDesktopEnv({}, "/tmp", ["--test"]), false)
  assert.equal(isInteractiveDesktopEnv({ MAGPIE_CHECK: "1" }, "/tmp", []), false)
  assert.equal(isInteractiveDesktopEnv({ MAGPIE_GEMINI_NO_AUTO_ONBOARD: "1" }, "/tmp", []), false)
  assert.equal(isInteractiveDesktopEnv({}, "/tmp/plugins-check-abc123", []), false)

  const macNeedAcc = planOnboardingActions(
    { gemini_desktop_installed: true, gemini_running: true, accessibility_trusted: false, daemon_mode: false, connected_folders: [] },
    { platform: "darwin" }
  )
  assert.ok(macNeedAcc.some((a) => a.id === "open_macos_accessibility"))

  const macViaDaemon = planOnboardingActions(
    { gemini_desktop_installed: true, gemini_running: true, accessibility_trusted: true, daemon_mode: true, connected_folders: ["/work"] },
    { platform: "darwin" }
  )
  assert.equal(macViaDaemon.length, 0)

  const winMissingApp = planOnboardingActions(
    { helper_ready: true, gemini_desktop_installed: false, gemini_running: false, accessibility_trusted: true, connected_folders: [] },
    { platform: "win32" }
  )
  assert.deepEqual(winMissingApp.map((a) => a.id), ["open_gemini_download"])

  const macMissingClt = planOnboardingActions(
    { helper_ready: false, gemini_desktop_installed: true, gemini_running: true, accessibility_trusted: true, connected_folders: ["/work"] },
    { platform: "darwin" }
  )
  assert.deepEqual(macMissingClt.map((a) => a.id), ["install_macos_clt"])

  const winNeedsFolder = planOnboardingActions(
    { helper_ready: true, gemini_desktop_installed: true, gemini_running: false, accessibility_trusted: true, connected_folders: [] },
    { platform: "win32" }
  )
  assert.deepEqual(winNeedsFolder.map((a) => a.id), ["launch_gemini_app", "guide_connect_folder"])
})

test("Zero-leak privacy scan across all repository files", () => {
  // Check tracked + untracked non-ignored files
  const out = execFileSync("git", ["-C", ROOT, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    encoding: "utf8",
  })
  const files = out.split("\0").filter(Boolean)
  const forbidden = [
    /\/Users\/[A-Za-z0-9_-]+\//,
    /C:\\Users\\[A-Za-z0-9_-]+\\/i,
    /\/Volumes\/work\/antigravity/,
    /vault-cli\.mjs/,
    /@gmail\.com/i,
    /ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}/,
    /AIza[0-9A-Za-z_-]{35}/,
    /BEGIN [A-Z ]*PRIVATE KEY/,
  ]
  const leaks = []
  for (const rel of files) {
    if (rel === "test/plugin.test.mjs") continue
    const full = path.join(ROOT, rel)
    if (!existsSync(full)) continue
    const content = readFileSync(full, "utf8")
    for (const rx of forbidden) {
      if (rx.test(content)) leaks.push(`${rel} matched ${rx}`)
    }
  }
  assert.deepEqual(leaks, [], `Privacy leaks found:\n${leaks.join("\n")}`)
})
