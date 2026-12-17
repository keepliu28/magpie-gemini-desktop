[简体中文](README.md) | **English**

# ⚡ magpie-gemini-desktop — Gemini Desktop Tools for Magpie

> **Let any HTTP-MCP-capable AI agent connected to [Magpie](https://github.com/yetone/magpie)'s unified MCP gateway (`http://127.0.0.1:3425/mcp/magpie/tools` — live-tested on macOS with Claude Code, Antigravity & Magpie; standard Streamable HTTP MCP compatible with Codex, OpenCode, Cursor, etc.) offload heavy coding audits, research, Nano Banana 2K image generation, Lyria 3.5 music, native TTS, and multimodal PDF review to your local official Google Gemini Desktop App (`Gemini.app` / `Gemini.exe`).**
>
> **NOT a reverse proxy**: zero cookie extraction, zero OAuth token capture, zero private API replay, zero Chrome CDP, zero Cloudflare tunnels, and zero local OpenAI/Anthropic model proxy endpoints.

## How This Differs from Existing Gemini Plugins

Unlike `@magpie-community/opencode-gemini-web-auth` (`gemini-web`), `gemini-mcp-bridge`, and `@arnoldluo/gemini-web-mcp` (all of which target `gemini.google.com` via cookies or Chrome CDP as model providers):

1. **Native Official Desktop Client Only**: Automates Google's official `Gemini.app` on macOS (`AXUIElement`) and `Gemini.exe` on Windows 10/11 (`UIAutomation`) in Task Mode.
2. **Tools Plugin (`kind: "tools"`), Not a Reverse Proxy**: Exposes 8 MCP tools through Magpie's `/mcp/magpie/tools` gateway instead of turning a consumer subscription into a high-frequency `/v1/chat/completions` API relay.
3. **True Local Workspace + All-Media Offload**: Direct local folder read/write without public `trycloudflare.com` tunnels, 4-slot async dispatch, `.ga-brain` shared taste profiles, Nano Banana 2048px (`image_gen`), Lyria 3.5 (`music_gen`), and native TTS.
4. **Built-in 100k-File Cache Guard & Self-Healing**: Automatically prunes oldest inactive regenerable caches (`node_modules`, `.next`, `__pycache__`, `target`) above 85,000 files down to 68,000 while strictly protecting source code, `.git`, `.venv`, active workspaces, and live OS processes; auto-dismisses the 100k backup limit dialog and retries Exit Code 13 cleanly.
5. **Cross-Platform macOS + Windows 10/11 (Zero Python Required)**: Pure Node/Bun runtime + native OS helpers — zero Python, zero Visual Studio, and zero .NET SDK required on Windows (compiles `uia_helper.cs` in ~1s using built-in `.NET Framework csc.exe`).

## Quick Start (Fresh Machine Auto-Onboarding)

```bash
# 1. Install in Magpie
magpie plugin add magpie-gemini-desktop

# 2. Guided setup (auto-opens missing OS dialogs on macOS & Windows; CI/test safe)
npx magpie-gemini-desktop setup

# 3. Connect Magpie's MCP gateway to your agent (e.g., Claude Code — live verified):
claude mcp add --transport http magpie http://127.0.0.1:3425/mcp/magpie/tools
```

> **Fresh Machine Notes (Zero Python Required)**:
> - **macOS**: If Xcode CLT (`swiftc`) is missing, `setup` triggers `xcode-select --install`; if `Magpie.app` is not yet approved in Accessibility (and no shared resident daemon is running), `setup` opens **System Settings → Privacy & Security → Accessibility** and reveals `Magpie.app` in Finder for one-click approval.
> - **Windows 10/11**: **Zero external dependencies** — no Python, no Visual Studio, no .NET SDK. Native `gemini-uia-helper.exe` compiles automatically in ~1s via built-in `.NET Framework csc.exe`.

## Exposed MCP Tools (8)

- `dispatch_async` — Non-blocking 4-slot async dispatch (`<50ms` return with `job_id`).
- `collect` — Inspect progress or collect completed `result.md` deliverables.
- `dispatch` — Synchronous dispatch with optional `.ga-brain` profiles (`image`, `media`, `ui`, `research`, `audit`, `code`) and `heavy` deep-thinking mode.
- `status` — Live 4-slot pool occupancy & helper status.
- `stats` — 7-day offload telemetry, estimated tokens saved, and 100k file guard status.
- `heal` — Reap dead-PID locks & ghost pool slots, auto-prepare missing slots on Exit 13, dismiss 100k backup prompt, and prune oldest inactive caches.
- `doctor` — Zero-quota diagnostics (including shared resident micro-kernel daemon status) and automatic helper compilation.
- `setup` — Cross-platform (macOS + Windows 10/11) guided onboarding launcher (`dry_run=true` supported).

## License & Attribution

MIT License. Built on [Antigravity Turbo](https://github.com/keepliu28/antigravity-turbo) (MIT) and [hejingzhouai/geminidock](https://github.com/hejingzhouai/geminidock) (MIT). See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md).
