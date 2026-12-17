**简体中文** | [English](README.en.md)

# ⚡ magpie-gemini-desktop — Gemini 桌面算力工具（Magpie MCP 工具插件）

[![Platform: macOS & Windows 10/11](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%2010%2F11-000000)](#环境要求)
[![Zero Proxy](https://img.shields.io/badge/架构-零反代%20%7C%20零Cookie%20%7C%20零CDP-10B981)](#与已有-gemini-插件的本质区别)
[![Magpie Plugin: tools + page](https://img.shields.io/badge/Magpie-tools%20%2B%20page-3B82F6)](#安装与上手)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **让接入 [Magpie（喜鹊）](https://github.com/yetone/magpie) 统一 MCP 网关（`http://127.0.0.1:3425/mcp/magpie/tools`）的任意支持 HTTP MCP 的 AI 客户端（已在 macOS 真机实测 Claude Code、Antigravity 与 Magpie 网关；Codex / OpenCode / Cursor 等支持标准 Streamable HTTP MCP 的客户端同理接入），把重体力活和全媒体创作外包给本机官方 Google Gemini 桌面客户端（`Gemini.app` / `Gemini.exe`）的独立额度。**
>
> **不是反代**：不抽 Cookie、不碰 OAuth Token、不调 Google 私有接口、不开本地 OpenAI/Anthropic 协议中转、不走 Chrome CDP 网页端、无需任何 Cloudflare 公网隧道。

---

## 与已有 Gemini 插件的本质区别

Magpie 插件商店中已有 `gemini-web`、`gemini-mcp-bridge` 与 `gemini-web-mcp`，本插件与它们定位完全不同：

| 对比维度 | 已有网页端插件（`gemini-web` / `gemini-mcp-bridge` / `gemini-web-mcp`） | ⚡ `magpie-gemini-desktop`（本插件） |
| :--- | :--- | :--- |
| **定位与形态** | 模型供应商（`provider`）：把网页端伪装成 OpenAI/Anthropic API | **纯本地工具外包（`tools` + `page`）**：零反代、零 API 协议中转 |
| **驱动目标** | 网页版 `gemini.google.com`（抓 Cookie 或 Chrome CDP） | **Google 官方桌面客户端**（macOS `Gemini.app` 原生 `AXUIElement` / Windows `Gemini.exe` 原生 `UIAutomation`） |
| **本地文件与超长上下文** | 需借 `trycloudflare.com` 公网隧道拉取沙箱收件箱 | **原生本地工作区直读写**（桌面端 Task 模式「关联的文件夹」），零公网暴露 |
| **全媒体与并发能力** | 以纯文本对话为主 | 4 槽异步并发 + 桌面端内置 **Nano Banana 2K 生图（`image_gen`）**、**Lyria 3.5 配乐（`music_gen`）**、**原生 TTS**、长 PDF/多图吞咽 + `.ga-brain` 共享外脑 |
| **平台与防卡死自愈** | 部分插件不支持 Windows，无目录文件数保护 | **macOS + Windows 10/11 全支持**；内置 **10 万文件备份上限自动按最久未动清纯缓存**（8.5 万触发压回 6.8 万，四重护栏不碰源码/`.git`/`.venv`）与 `Exit Code 13` 错峰自愈 |

> **共享额度说明**：本插件消耗的是你本机登录的 Google Gemini 官方桌面客户端独立额度，不占用 Antigravity / Claude Code / Codex 主额度；若同时装有 [Antigravity Turbo](https://github.com/keepliu28/antigravity-turbo)，两者自动共享同一套 4 槽锁与 macOS 辅助功能二进制，绝不冲突。

---

## 安装与上手

### 1. 环境要求
- 已安装并登录官方 Google Gemini 桌面客户端（[官方下载](https://gemini.google.com/app/download)）并开启「任务（Task）」模式；
- **纯 Node/Bun 零 Python 依赖**（Magpie 自带运行时即可，无需装 Python / pip / conda）；
- macOS（首次需 `xcode-select --install` 编译原生 `AXUIElement` 辅助程序）或 Windows 10/11（**完全零外部依赖**：直接调用系统自带 `.NET Framework csc.exe` 1 秒编译，无需 Python、无需 Visual Studio、无需 .NET SDK）。

### 2. 安装到 Magpie
```bash
# 从 npm 安装（发布后）
magpie plugin add magpie-gemini-desktop

# 或本地克隆体验
git clone https://github.com/keepliu28/magpie-gemini-desktop.git
magpie plugin add ./magpie-gemini-desktop
```

### 3. 全新电脑首次自动引导（Mac & Windows）
装完插件首次加载（或手动执行 `npx magpie-gemini-desktop setup` / 调用 `setup` 工具），会自动检测缺失前置项并拉起对应系统窗口，让你点一次就通：
```bash
npx magpie-gemini-desktop setup            # 缺啥自动拉起对应系统引导（CI/测试环境自动静默跳过）
npx magpie-gemini-desktop doctor --compile # 零额度体检并编译原生驱动
```
- **全新 macOS（从未配过环境）**：① 若缺 `swiftc` 会自动拉起 Apple `xcode-select --install`；② 若未装 `Gemini.app` 会打开官方下载页；③ 若 `Magpie.app` 尚未获辅助功能授权（且未连共享常驻微内核）会自动打开「系统设置 → 辅助功能」并在 Finder 高亮 `Magpie.app` 供勾选一次；④ 在 `Gemini.app → 设置 → 已连接的文件夹` 添加顶层工作目录后，首次派单会自动建槽。
- **全新 Windows 10/11（真正零依赖开箱）**：① **无需安装 Python / Visual Studio / .NET SDK**，内置 `.NET Framework csc.exe` 1 秒自动编好 `gemini-uia-helper.exe`；② 若未装 `Gemini.exe` 自动打开下载页，首次发单点一次蓝色「继续」即可。

### 4. 把 Magpie MCP 网关接入你的 AI 客户端（1 行命令）
- **Claude Code（已真机实测通过）**：
  ```bash
  claude mcp add --transport http magpie http://127.0.0.1:3425/mcp/magpie/tools
  ```
- **Codex CLI（`~/.codex/config.toml`）**：
  ```toml
  [mcp_servers.magpie]
  url = "http://127.0.0.1:3425/mcp/magpie/tools"
  ```
- **其他支持 Streamable HTTP MCP 的客户端（OpenCode / Cursor 等）**：在 MCP 配置中添加 `http://127.0.0.1:3425/mcp/magpie/tools` 即可直接发现全部 8 个 `magpie-gemini-desktop_*` 工具。

---

## 向全部 Magpie Agent 暴露的 8 个 MCP 工具

| 工具名 | 作用 |
| :--- | :--- |
| `dispatch_async` | 非阻塞 4 槽异步派单（`<50ms` 返回 `job_id`），不卡住 Claude Code / Codex / Antigravity 主窗口 |
| `collect` | 查看全部异步任务进度，或按 `job_id` 等待并收取 `result.md` 成品 |
| `dispatch` | 同步派单，支持 `.ga-brain` 外脑档案（`profile="image\|media\|ui\|research\|audit\|code"`）与 `[重]` 深度思考档 |
| `status` | 查看实时 4 槽空闲/占用状态、已挂目录与驱动就绪状态 |
| `stats` | 查看近 7 天接单成功率、后台算力耗时、估算节省主额度 Token 与 10 万文件水位 |
| `heal` | 一键自愈：清理死进程槽位锁与幽灵池 ID、Exit 13 自动补槽、自动点掉 10 万文件备份提示「继续」、按最久未动清理纯缓存 |
| `doctor` | 零额度体检环境（含共享常驻微内核直连状态）并自动编译 macOS / Windows 原生驱动 |
| `setup` | 跨平台（macOS + Windows）主动拉起首次引导，缺啥开啥窗口让用户点一次即通（支持 `dry_run=true` 预演） |

---

## 命令行工具（CLI）

```bash
npx magpie-gemini-desktop doctor --compile         # 环境体检 + 编译原生驱动
npx magpie-gemini-desktop status                   # 查看 4 槽水位
npx magpie-gemini-desktop stats                    # 查看近 7 天省流战报
npx magpie-gemini-desktop clean-cache --dry-run    # 预演 10 万文件防卡死纯缓存清理
npx magpie-gemini-desktop heal                     # 执行死锁清理 + 弹窗放行 + 自愈
```

---

## 合规与开源传承

- 本项目基于 MIT 协议开源，核心桌面驱动传承自 [Antigravity Turbo](https://github.com/keepliu28/antigravity-turbo)（MIT）与 [hejingzhouai/geminidock](https://github.com/hejingzhouai/geminidock)（MIT），完整版权致谢见 [LICENSE](LICENSE) 与 [NOTICE.md](NOTICE.md)。
- 仅限个人合规订阅额度内提效使用，严禁用于多账号绕限流或高频刷量。
- 准备提交至 Magpie 官方社区商店时，详见 [docs/MAGPIE_REGISTRY_PR.md](docs/MAGPIE_REGISTRY_PR.md)。
