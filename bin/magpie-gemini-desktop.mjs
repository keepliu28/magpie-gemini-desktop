#!/usr/bin/env node
import {
  CORE_DIR,
  ensureHelperBinary,
  getPoolStatus,
  getStats,
  runAutoHeal,
  runCacheCleaner,
  runDoctor,
  runPythonScript,
} from "../lib/runtime.mjs"
import { runGuidedOnboarding } from "../lib/onboarding.mjs"
import path from "node:path"

const [, , cmd = "help", ...rest] = process.argv

function flag(name) {
  return rest.includes(name)
}
function flagVal(name, fallback = "") {
  const prefix = `${name}=`
  const eq = rest.find((a) => a.startsWith(prefix))
  if (eq) return eq.slice(prefix.length) || fallback
  const i = rest.indexOf(name)
  return i >= 0 && rest[i + 1] && !rest[i + 1].startsWith("--") ? rest[i + 1] : fallback
}

function usage() {
  console.log(`magpie-gemini-desktop — Official Gemini Desktop App tools for Magpie (zero reverse proxy)

Usage:
  magpie-gemini-desktop doctor [--compile]             Check environment & compile native macOS/Windows helper
  magpie-gemini-desktop setup [--dry-run] [--force]    Auto-launch macOS/Windows OS onboarding prompts for missing steps
  magpie-gemini-desktop status                         Show 4-slot pool occupancy & helper status
  magpie-gemini-desktop stats [--days 7]               Show 7-day offload telemetry & tokens saved
  magpie-gemini-desktop heal [--force-cache] [--unpause]  Reap dead locks, dismiss 100k popup, prune old caches
  magpie-gemini-desktop clean-cache [--dry-run] [--dir <path>]  Age-ordered regenerable cache cleanup (85k -> 68k)
  magpie-gemini-desktop connect --dir <path>           Connect a parent workspace folder to Gemini Desktop App
`)
}

if (cmd === "help" || cmd === "-h" || cmd === "--help") {
  usage()
  process.exit(0)
}

if (cmd === "doctor") {
  const res = await runDoctor({ compile: flag("--compile") })
  console.log(JSON.stringify(res, null, 2))
  process.exit(res.ok ? 0 : 1)
}

if (cmd === "setup") {
  const res = await runGuidedOnboarding({
    dryRun: flag("--dry-run"),
    force: flag("--force"),
    triggeredBy: "cli_setup",
  })
  console.log(JSON.stringify(res, null, 2))
  process.exit(res.ready ? 0 : 1)
}

if (cmd === "status") {
  console.log(JSON.stringify(await getPoolStatus(), null, 2))
  process.exit(0)
}

if (cmd === "stats") {
  const days = Number(flagVal("--days", "7")) || 7
  console.log(JSON.stringify(await getStats(days), null, 2))
  process.exit(0)
}

if (cmd === "heal") {
  const res = await runAutoHeal({
    dir: flagVal("--dir", ""),
    forceCache: flag("--force-cache"),
    unpause: flag("--unpause"),
  })
  console.log(JSON.stringify(res, null, 2))
  process.exit(0)
}

if (cmd === "clean-cache") {
  const res = await runCacheCleaner({
    dir: flagVal("--dir", ""),
    dryRun: flag("--dry-run"),
    force: flag("--force"),
  })
  console.log(JSON.stringify(res, null, 2))
  process.exit(0)
}

if (cmd === "connect") {
  const targetDir = flagVal("--dir", "")
  if (!targetDir) {
    console.error("Missing --dir <path>")
    process.exit(2)
  }
  const helper = ensureHelperBinary({ compile: true })
  if (!helper.ok) {
    console.error(helper.error)
    process.exit(1)
  }
  const r = await runPythonScript(path.join(CORE_DIR, "gemini-app-run"), ["connect-folder", "--dir", targetDir], {
    timeoutMs: 60000,
  })
  console.log((r.stdout || r.stderr).trim())
  process.exit(r.ok ? 0 : r.code || 1)
}

console.error(`Unknown command: ${cmd}`)
usage()
process.exit(2)
