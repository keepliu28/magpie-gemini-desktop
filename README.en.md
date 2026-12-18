<div align="center">

<img src="docs/assets/icon.png" alt="magpie-gemini-desktop icon" width="110" />

# ⚡ magpie-gemini-desktop — Gemini Desktop Tools

[简体中文](README.md) | **English**

[![Platform: macOS & Windows 10/11](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%2010%2F11-000000)](#install--quick-start)
[![Zero Proxy](https://img.shields.io/badge/Architecture-Zero%20Proxy%20%7C%20Zero%20Cookies%20%7C%20Zero%20CDP-10B981)](#how-this-differs-from-existing-gemini-plugins)
[![Zero Python](https://img.shields.io/badge/Runtime-Pure%20Node%2FBun%20·%20Zero%20Python-3B82F6)](#how-this-differs-from-existing-gemini-plugins)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

![magpie-gemini-desktop architecture](docs/assets/hero.png)

> **Let Claude Code, Claude Desktop (incl. 3p/Cowork), DeepSeek Harness (DSH), Codex CLI, Cursor, OpenCode, Antigravity, and any MCP client offload Nano Banana 2K images, Lyria 3.5 music & TTS, 16:9 & 9:16 motion MP4 / animated GIF, Google live search, YouTube search/summary, and 4-slot async repo work to your local official Google Gemini Desktop App (`Gemini.app` / `Gemini.exe`).**
>
> **NOT a reverse proxy**: zero cookie extraction, zero OAuth token capture, zero private API replay, zero Chrome CDP, and zero Cloudflare tunnels. Works **both as a Magpie plugin** and **standalone directly from GitHub via zero-port `stdio` MCP (no Magpie app required)**.

</div>

---

## 5-Second Quick Start: 5 Everyday Copy-Paste Examples

Once installed, restart your client and speak naturally **or** type `/ga <anything>` (`/magpie-gemini-desktop <anything>`):

1. 🎨 **Nano Banana 2K Image / Cover / Architecture Card**
   - Natural speech: `Draw a 2K warm paper-sticker cover image and save it to ./cover.png`
   - Slash: `/ga 画一张 2K 暖纸贴纸风封面图保存到 ./cover.png`
2. 🎬 **16:9 / 9:16 Animated GIF, Audio MP4 & Lyria 3.5 BGM**
   - Natural speech: `Create a 16:9 animated GIF showcase with a custom indie-rock BGM under ./demo/`
   - *(Honest desktop boundary: official desktop Task Mode does not expose native Veo yet; the plugin composes 1080p audio MP4s and two-pass palette-optimized GIFs via `image_gen` + `music_gen` + `ffmpeg`.)*
3. 🔍 **Google Live Search & Opt-in YouTube Search/Summary**
   - Live Search: `Search Google for Node.js 24 release highlights with official source citations`
   - YouTube (OFF by default for prompt-injection safety): `/ga enable youtube` → `Summarize this YouTube video https://youtu.be/...`
4. ⚡ **4-Slot Background Async Offload (Audits, Coding, Unit Tests, Long PDFs)**
   - Natural speech: `Run a full codebase security audit and add unit tests in background async mode while we keep coding here`
   - Collect later: `/ga collect`
5. 🛠️ **Self-Heal · Auto-Wire · 5 Switches · Smoke Test · GitHub Self-Upgrade**
   - `/ga how to use` (or `npx magpie-gemini-desktop guide --popup`) · `/ga smoke` · `/ga check update` · `/ga upgrade`

---

## Install & Quick Start

### Option A — Install inside Magpie
This repository is tagged with the **`magpie-plugin`** GitHub topic and appears in Magpie's Plugins tab under **"Unofficial, on GitHub"** once published to npm, or install via CLI:
```bash
magpie plugin add magpie-gemini-desktop
```
First load builds the native helper (`AXUIElement` on macOS / built-in `.NET csc.exe` `UIAutomation` on Windows), starts the resident micro-kernel daemon, offers a one-click dialog to wire Claude Code / Claude Desktop / DeepSeek Harness (DSH) / Codex / Cursor / OpenCode (skipping native Antigravity automatically), runs the smoke test, and shows the 5 quickstart examples (dismissible once, and re-openable anytime from the Magpie plugin page or `/ga how to use`).

### Option B — Install Directly from GitHub (No Magpie App Needed!)
Don't use Magpie? The standalone installer automatically wires **zero-port `stdio` MCP** (`magpie-gemini-desktop mcp`) + auto-routing rules + `/ga` slash commands directly into your installed AI clients, runs the smoke test, and prints the 5 quickstart examples:

- **macOS**:
  ```bash
  curl -fsSL https://raw.githubusercontent.com/keepliu28/magpie-gemini-desktop/main/install.sh | bash
  ```
- **Windows 10/11 (PowerShell — zero Python, zero VS, zero .NET SDK)**:
  ```powershell
  irm https://raw.githubusercontent.com/keepliu28/magpie-gemini-desktop/main/install.ps1 | iex
  ```

> **Runtime Auto-Bootstrap Probe**: Calling `auto`, `dispatch`, or `dispatch_async` from any harness first checks readiness in `~3ms` — automatically compiling missing helpers, launching closed `Gemini.app`/`Gemini.exe`, or popping the exact OS setup prompt if user approval is required.

---

## How This Differs from Existing Gemini Plugins

1. **Official Native Desktop Client Only**: Automates `Gemini.app` (`AXUIElement`) and `Gemini.exe` (`UIAutomation`) — zero reverse proxy, zero `gemini.google.com` cookies or CDP.
2. **True Local Workspace + Full Toolset**: Native local workspace read/write, 4-slot async pool, Nano Banana 2K, Lyria 3.5 + TTS, 16:9/9:16 MP4 & palette GIF, `google:search`, opt-in `youtube_mcp`, and 100k-file age-ordered cache cleanup.
3. **Complete Lifecycle Built In**: Client auto-wiring (`http` or `stdio`), 6-step `smoke` test, 5 shared switches, 24h GitHub update checker (`upgrade`), and interactive 5-example `guide`.

---

## Exposed MCP Tools (14) & CLI

- **MCP Tools**: `auto`, `guide`, `smoke`, `upgrade`, `config`, `wire`, `dispatch_async`, `collect`, `dispatch`, `status`, `stats`, `heal`, `doctor`, `setup`.
- **CLI**:
  ```bash
  npx magpie-gemini-desktop install                   # One-click build + client wiring + smoke test + quickstart card
  npx magpie-gemini-desktop guide --popup             # Show / pop up the 5 quickstart examples
  npx magpie-gemini-desktop smoke --fix --live        # Full 6-step smoke test & self-heal
  npx magpie-gemini-desktop upgrade                   # Pull latest GitHub release + rebuild + smoke test
  npx magpie-gemini-desktop config --enable youtube   # Toggle any of the 5 shared switches
  ```

## Native Helper Provenance & Verification

This package ships **no prebuilt opaque binaries**. All native desktop bridge source code is open-source in this repository and compiled locally on your machine:

- **Open-source helper code**:
  - macOS: [`core/ax_helper.swift`](core/ax_helper.swift) (official macOS Accessibility `AXUIElement` API, zero outbound network calls)
  - Windows 10/11: [`core/uia_helper.cs`](core/uia_helper.cs) (built-in Windows `.NET Framework` `UIAutomationClient` API, zero outbound network calls)
- **Helper binary resolution order**:
  1. Explicit user override via `GEMINI_DESKTOP_HELPER_BIN` (point to your own audited & compiled binary);
  2. Local build output in `~/.local/share/magpie-gemini-desktop/bin/` (compiled from `core/` via local `swiftc` or `csc.exe`);
  3. Existing local `~/.local/share/antigravity-turbo/` or `geminidock` helper if already installed.
- **How to audit and verify**:
  ```bash
  # 1. Inspect helper source and check SHA-256 digests
  shasum -a 256 core/ax_helper.swift core/uia_helper.cs
  # 2. Verify the exact helper path resolved and live Gemini Desktop connectivity
  npx magpie-gemini-desktop doctor
  ```

## License & Attribution

MIT License. Built on [Antigravity Turbo](https://github.com/keepliu28/antigravity-turbo) (MIT) and [hejingzhouai/geminidock](https://github.com/hejingzhouai/geminidock) (MIT). See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md).
