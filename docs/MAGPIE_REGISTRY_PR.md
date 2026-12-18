# Submitting `magpie-gemini-desktop` to `magpie-community/plugins`

Follow the official `magpie-community/plugins` publishing checklist:

## Step 1: Publish to npm (required before opening PR — `scripts/listed.mjs` checks `on-npm`)

```bash
npm login
npm test
npm pack --dry-run
npm publish --access public
```

## Step 2: Add this exact entry to `magpie-community/plugins/registry.json`

```json
{
  "package": "magpie-gemini-desktop",
  "name": "Gemini Desktop Tools",
  "kind": "tools",
  "icon": "gemini-color",
  "community": true,
  "summary": {
    "en": "Local official Gemini Desktop App task & all-media offload tools (NOT a reverse proxy). Differs from gemini-web, gemini-mcp-bridge, and gemini-web-mcp: drives Google's native desktop Gemini.app (macOS AXUIElement) and Gemini.exe (Windows 10/11 UIAutomation) in Task Mode with zero cookie extraction, zero Chrome CDP, and zero public tunnels. Lets Claude Code, Claude Desktop, DeepSeek Harness (DSH), Codex, Cursor, OpenCode, Antigravity, and any Magpie agent offload 4-slot async repo audits, research, Nano Banana 2K image generation, Lyria 3.5 BGM, native TTS, and multimodal PDF/image review to your separate Gemini App quota — with automatic age-ordered 100k-file cache cleanup and self-healing.",
    "zh": "官方 Google Gemini 桌面端本地算力与全媒体外包工具（零反代）。与 gemini-web、gemini-mcp-bridge、gemini-web-mcp 的本质区别：不抽 Cookie、不调私有接口、不走 Chrome CDP 网页端、无需 Cloudflare 公网隧道，而是通过 macOS 原生 AXUIElement 与 Windows 10/11 原生 UIAutomation 驱动本机官方 Gemini.app / Gemini.exe 任务模式。让 Claude Code、Claude Desktop、DeepSeek Harness (DSH)、Codex、Cursor、OpenCode、Antigravity 等所有接入 Magpie 的 Agent 通过统一 MCP 工具池，把 4 槽异步重活、Nano Banana 2K 生图、Lyria 3.5 配乐、原生 TTS 与长 PDF/看图甩给 Gemini App 独立额度，并自带 10 万文件防卡死自动清缓存与一键自愈。"
  }
}
```

## Step 3: PR Description Template (`One channel already listed` compliance)

**Title**: `registry: list magpie-gemini-desktop (official Gemini Desktop App tools, macOS & Windows)`

**Body**:
- **npm package**: `magpie-gemini-desktop` (published, MIT License)
- **Kind**: `tools` (exposes 14 MCP tools via `/mcp/magpie/tools` or standalone zero-port `stdio` + static zero-port `page/index.html` guide, `magpie.icon` inline SVG badge, and README assets)
- **How it differs from existing Gemini entries (`@magpie-community/opencode-gemini-web-auth`, `gemini-mcp-bridge`, `@arnoldluo/gemini-web-mcp`)**:
  1. **Target & Sign-in**: Uses Google's official local desktop app (`Gemini.app` on macOS via `AXUIElement`, `Gemini.exe` on Windows 10/11 via `UIAutomation`) instead of `gemini.google.com` cookies/StreamGenerate or Chrome CDP.
  2. **Non-proxy Tool Delegation**: Does NOT expose a local OpenAI/Anthropic model proxy endpoint or require `trycloudflare.com` public tunnels; operates strictly as local task & all-media offload tools (`kind: "tools"`).
  3. **Unique Capabilities & Day-1 Stranger UX**: Native desktop Task Mode folder access, 4-slot async worker pool, `.ga-brain` taste profiles, Nano Banana 2048px `image_gen`, Lyria 3.5 `music_gen`, native TTS, 16:9/9:16 MP4 & GIF, `google:search`, opt-in `youtube_mcp`, full macOS + Windows 10/11 zero-Python support, age-ordered 100k-file cache guard + self-healing, 1-click AI client auto-wiring (`wire`), 6-step `smoke` test, `guide` quickstart examples, and GitHub `upgrade` notifier.
  4. **Shared Quota Note**: Uses the user's own signed-in Google Gemini Desktop App quota (separate from Antigravity/Claude/Codex quotas).
