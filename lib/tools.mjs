import {
  collectJobs,
  dispatchAsync,
  dispatchSync,
  getPoolStatus,
  getStats,
  runAutoHeal,
  runDoctor,
} from "./runtime.mjs"
import { runGuidedOnboarding } from "./onboarding.mjs"

const fmt = (obj) => JSON.stringify(obj, null, 2)

export function buildTools(pluginInput = {}) {
  const defaultDir = pluginInput?.directory || pluginInput?.worktree || process.cwd()

  return {
    dispatch: {
      description:
        "Synchronously offload a heavy coding, codebase audit, research, Nano Banana 2K image generation (profile='image'), Lyria 3.5 BGM/TTS/PDF review (profile='media'), or UI task to your local official Google Gemini Desktop App (Task Mode, macOS AXUIElement / Windows UIAutomation). NOT a reverse proxy; uses your separate Gemini App quota and writes deliverables directly to disk.",
      args: {
        type: "object",
        properties: {
          dir: { type: "string", description: "Absolute workspace directory path (defaults to current project directory)" },
          brief_text: { type: "string", description: "Clear task brief including target output file paths" },
          profile: {
            type: "string",
            enum: ["", "image", "media", "ui", "research", "audit", "code"],
            description: "Optional .ga-brain shared taste/protocol profile (image|media|ui|research|audit|code)",
          },
          heavy: { type: "boolean", description: "Enable Gemini App deep thinking mode (prepends [重])" },
          conv_id: { type: "string", description: "Optional existing conversation slot ID for follow-up" },
          timeout: { type: "number", description: "Timeout in minutes (default 15, max 60)" },
          label: { type: "string", description: "Short human-readable task label for telemetry" },
        },
        required: ["brief_text"],
      },
      async execute(args = {}) {
        const res = await dispatchSync({
          ...args,
          dir: args.dir || defaultDir,
        })
        return fmt(res)
      },
    },

    dispatch_async: {
      description:
        "Non-blocking async dispatch to the 4-slot local official Google Gemini Desktop App pool. Returns a job_id immediately (<50ms) so the calling agent can keep working in parallel; call collect later to collect deliverables.",
      args: {
        type: "object",
        properties: {
          dir: { type: "string", description: "Absolute workspace directory path (defaults to current project directory)" },
          brief_text: { type: "string", description: "Task brief including target output file paths" },
          profile: {
            type: "string",
            enum: ["", "image", "media", "ui", "research", "audit", "code"],
            description: "Optional .ga-brain shared taste/protocol profile",
          },
          heavy: { type: "boolean", description: "Enable deep thinking mode" },
          conv_id: { type: "string", description: "Optional conversation slot ID for follow-up" },
          timeout: { type: "number", description: "Timeout in minutes (default 15)" },
          label: { type: "string", description: "Short human-readable task label" },
        },
        required: ["brief_text"],
      },
      async execute(args = {}) {
        return fmt(
          dispatchAsync({
            ...args,
            dir: args.dir || defaultDir,
          })
        )
      },
    },

    collect: {
      description:
        "Check progress or collect results of async Gemini Desktop App jobs. Omit job_id to list recent jobs; pass wait_sec (0-180) to wait until completion.",
      args: {
        type: "object",
        properties: {
          job_id: { type: "string", description: "job_id returned by dispatch_async (optional)" },
          wait_sec: { type: "number", description: "Seconds to wait for completion (0-180, default 0)" },
          include_full_result: { type: "boolean", description: "Include full result.md text when done (default true)" },
        },
      },
      async execute(args = {}) {
        return fmt(await collectJobs(args))
      },
    },

    status: {
      description:
        "Inspect live 4-slot local Gemini Desktop App pool occupancy, connected folders, and native AX/UIA helper readiness.",
      args: {
        type: "object",
        properties: {},
      },
      async execute() {
        return fmt(await getPoolStatus())
      },
    },

    stats: {
      description:
        "Show 7-day offload telemetry: completed jobs, success rate, total offload time, estimated tokens saved from your primary coding agent, and 100k-file cache guard status.",
      args: {
        type: "object",
        properties: {
          days: { type: "number", description: "Lookback window in days (default 7)" },
        },
      },
      async execute(args = {}) {
        return fmt(await getStats(args?.days ?? 7))
      },
    },

    heal: {
      description:
        "Self-heal local Gemini Desktop App state: reap dead-PID slot locks, auto-dismiss the 100,000-file backup limit dialog, clear stale circuit breakers, and prune oldest inactive regenerable caches (node_modules/.next/__pycache__/target) when over 85k files while strictly protecting source code, .git, .venv, and active processes.",
      args: {
        type: "object",
        properties: {
          dir: { type: "string", description: "Optional directory scope for cache check" },
          force_cache: { type: "boolean", description: "Force age-ordered regenerable cache check even if cached count is fresh" },
          unpause: { type: "boolean", description: "Clear stale gemini-app-paused circuit breaker" },
        },
      },
      async execute(args = {}) {
        return fmt(
          await runAutoHeal({
            dir: args?.dir || "",
            forceCache: Boolean(args?.force_cache),
            unpause: Boolean(args?.unpause),
          })
        )
      },
    },

    doctor: {
      description:
        "Run zero-quota, zero-Python environment diagnostics for local Gemini Desktop App automation (shared resident micro-kernel daemon, native macOS AX / Windows UIA helper compilation, app installation, connected folders, and 100k file count guard).",
      args: {
        type: "object",
        properties: {
          compile: { type: "boolean", description: "Compile the native macOS Swift or Windows C# helper automatically if missing (default true)" },
        },
      },
      async execute(args = {}) {
        return fmt(await runDoctor({ compile: args?.compile !== false }))
      },
    },

    setup: {
      description:
        "Interactive cross-platform (macOS + Windows 10/11) guided onboarding launcher: checks prerequisites and automatically opens any required OS permission page, download page, or Gemini Desktop window so the user only clicks once. Pass dry_run=true to preview without opening OS windows.",
      args: {
        type: "object",
        properties: {
          dry_run: { type: "boolean", description: "Preview planned OS onboarding actions without launching dialogs (default false)" },
          force: { type: "boolean", description: "Bypass 24h prompt cooldown and re-open onboarding prompts (default false)" },
        },
      },
      async execute(args = {}) {
        return fmt(
          await runGuidedOnboarding({
            dryRun: Boolean(args?.dry_run),
            force: Boolean(args?.force),
            triggeredBy: "mcp_setup_tool",
          })
        )
      },
    },
  }
}
