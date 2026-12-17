**简体中文** | [English](README.en.md)

# ⚡ magpie-gemini-desktop — Gemini 桌面算力工具（Magpie MCP 工具插件）

[![Platform: macOS & Windows 10/11](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%2010%2F11-000000)](#环境要求)
[![Zero Proxy](https://img.shields.io/badge/架构-零反代%20%7C%20零Cookie%20%7C%20零CDP-10B981)](#与已有-gemini-插件的本质区别)
[![Magpie Plugin: tools + page](https://img.shields.io/badge/Magpie-tools%20%2B%20page-3B82F6)](#安装与上手)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **让接入 [Magpie（喜鹊）](https://github.com/yetone/magpie) 的任意 AI Agent（Claude Code、Codex、OpenCode、Antigravity、Cursor 等），通过 Magpie 统一 MCP 工具网关把重体力活和全媒体创作外包给本机官方 Google Gemini 桌面客户端（`Gemini.app` / `Gemini.exe`）的独立额度。**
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
- Node.js 18+、Python 3.9+；
- macOS（首次需 `xcode-select --install` 编译原生 `AXUIElement` 辅助程序）或 Windows 10/11（零依赖调用系统自带 `.NET Framework csc.exe` 1 秒编译，无需 Visual Studio / .NET SDK）。

### 2. 安装到 Magpie
```bash
# 从 npm 安装（发布后）
magpie plugin add magpie-gemini-desktop

# 或本地克隆体验
git clone https://github.com/keepliu28/magpie-gemini-desktop.git
magpie plugin add ./magpie-gemini-desktop
```

### 3. 首次体检与自动编译原生驱动
```bash
npx magpie-gemini-desktop doctor --compile
```
- **macOS**：按体检提示把生成的 `gemini-ax-helper` 拖入「系统设置 → 隐私与安全性 → 辅助功能」，并在 `Gemini.app → 设置 → 任务 → 关联的文件夹` 添加你的顶层工作目录；
- **Windows**：无需辅助功能授权，首次发单时在客户端点击一次「将任务交给 Gemini → 继续」即可永久生效。

---

## 向全部 Magpie Agent 暴露的 7 个 MCP 工具

| 工具名 | 作用 |
| :--- | :--- |
| `gemini_desktop_dispatch_async` | 非阻塞 4 槽异步派单（`<50ms` 返回 `job_id`），不卡住 Claude Code / Codex / Antigravity 主窗口 |
| `gemini_desktop_collect` | 查看全部异步任务进度，或按 `job_id` 等待并收取 `result.md` 成品 |
| `gemini_desktop_dispatch` | 同步派单，支持 `.ga-brain` 外脑档案（`profile="image\|media\|ui\|research\|audit\|code"`）与 `[重]` 深度思考档 |
| `gemini_desktop_status` | 查看实时 4 槽空闲/占用状态、已挂目录与驱动就绪状态 |
| `gemini_desktop_stats` | 查看近 7 天接单成功率、后台算力耗时、估算节省主额度 Token 与 10 万文件水位 |
| `gemini_desktop_heal` | 一键自愈：清理死进程槽位锁、自动点掉 10 万文件备份提示「继续」、清除过期熔断并按最久未动清理可再生纯缓存 |
| `gemini_desktop_doctor` | 零额度体检环境并自动编译 macOS / Windows 原生驱动 |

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
