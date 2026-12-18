# Windows 实测与迭代交接单（AI Agent 必读）

> **用途**：本文件用于跨机器（macOS → Windows）无损交接项目上下文、产品共识、架构红线与实测重点。Windows 端的 AI 助手在开始安装、排错或改代码前，**请先完整通读本文件**，并在动手前用 3–5 句复述你的理解；拿不准产品方向时给简明选项让用户点头，确定性的技术/兼容问题直接修完实测再汇报。

---

## 1. 产品定位与不可妥协的红线

1. **零反代官方桌面驱动（最高安全红线）**：
   - 本项目驱动本机官方 Google Gemini 桌面客户端（Windows `Gemini.exe` via 内置 `.NET Framework csc.exe` 编译的原生 `UIAutomation`；macOS `Gemini.app` via `AXUIElement`）。
   - **严禁**引入 Cookie 提取、OAuth 抓包、Google 私有接口调用、Chrome CDP 网页自动化、本地 OpenAI/Anthropic 协议中转或 Cloudflare 公网隧道。
   - **零 Python 依赖**：核心运行与安装链一律使用 Node.js + 系统自带 `.NET csc.exe`（Windows）/ `swiftc`（macOS）。
   - **零隐私泄密**：提交到 GitHub 的任何文件禁止包含本机用户名、私有路径、邮箱、Token 或个人隐私；每次推送前必须跑过 `npm test`（内含全仓零泄密扫描）。

2. **用户交互与产品共创共识（默认主动做全，无需用户逐条追问）**：
   - **极简无障碍·机器全包**：能用脚本/自动化完成的绝不让用户手工改 JSON/YAML 或来回复制粘贴；只有必须人手点鼠标的系统权限/登录/挂文件夹步骤，才主动拉起对应界面并给大白话指引。
   - **陌生人首日开箱六件套**：
     1. 门面视觉（`docs/assets/icon.png`、`hero.png`、`page/icon.svg`、`package.json` `magpie.icon` 同步）；
     2. 零门槛冷启安装（`install.ps1` / `install.sh`：装了 Magpie 走 Magpie HTTP，没装 Magpie 自动降级零端口 `stdio MCP`）；
     3. 运行时自愈探针（`ensureReadyOrBootstrap` 自动编驱动、拉常驻守护进程、清 10 万文件缓存防弹窗卡死）；
     4. 5 条日常示范示例三处可见（首次弹窗一次可关 + Magpie 插件页/随时 `/ga 怎么用` + CLI 安装终屏与 README）；
     5. GitHub 自迭代升级（24h 静默检测 `VERSION` + 一键 `upgrade`）；
     6. 跨宿主全链路冒烟实测（`smoke --fix --live` 真实落盘通过才算完工）。
   - **实测驱动、不靠猜**：任何“已修复/已接通”结论必须有真实命令输出或日志文件佐证；不确定的产品取舍先复述理解让用户拍板。

---

## 2. 当前版本架构与已完成的重点（v1.1.0 · 含一任务一白纸 & 极速派发架构）

- **最新架构升级：一任务一白纸 + 退役超 5 自动删最老 + 极速驱动**（`lib/pool-heal.mjs`、`lib/runner.mjs`、`core/ax_helper.swift` 已同步落地，Windows 需补齐 `core/uia_helper.cs` 对等能力）：
  - **严格一任务一白纸（`MAX_TURNS_PER_CONV = 1`）**：`selectPoolCandidates()` 只分发 0 轮空白槽位，任务结束后自动转 `status: "retired"`（写 `retired_at` 与 `owned_by_pool: true`）；池内无白纸时自动启用 `--allow-folder-menu --force-new` 现开一张 0 轮白纸，并自动剔除驱动上报的 `stale_conv_ids` 幽灵槽位。
  - **退役超 5 自动删最老（`MAX_RETIRED_HISTORY = 5`）**：`selectRetiredToDelete()` 仅挑选 `owned_by_pool === true` 的退役池槽位，超过 5 个时按 `retired_at` 从最老的开始在用户空闲 `≥ 15s` 时通过 `delete-conv` 自动从侧边栏清理，绝不触碰用户私聊或运行中任务。
  - **备份弹窗智能退避**：挂载目录文件数 `< 70,000` 时弹窗检查间隔退避至 30s，减少无谓 UI 树扫描。
- **14 个 MCP 工具**（`auto`、`guide`、`smoke`、`upgrade`、`config`、`wire`、`dispatch`、`dispatch_async`、`collect`、`status`、`stats`、`heal`、`doctor`、`setup`），同时支持 Magpie HTTP 网关与独立零端口 `stdio MCP`（`bin/magpie-gemini-desktop.mjs mcp`，含 `tools/list`、`prompts/list`、`prompts/get` 与退出前 stdout flush）。
- **5 项跨端共享路由开关**：存于 `%LOCALAPPDATA%\gemini-desktop\routing_config.json`（macOS 为 `~/.local/state/gemini-desktop/routing_config.json`），与 `antigravity-turbo` 实时互通：
  - `image`（Nano Banana 2K，默认开）
  - `music`（Lyria 3.5 / TTS，默认开）
  - `video_gif`（16:9 & 9:16 动效 MP4 / 2-pass 调色板 GIF via `image_gen` + Lyria + `ffmpeg`；桌面 Task 模式当前无原生 Veo 模型，必须如实说明，默认开）
  - `google_search`（`google:search` + `google:browse`，默认开）
  - `youtube`（`youtube_mcp:*` + `load_video`，**默认关闭**防不受信任视频内容提示词注入，按需口语开启）
- **MCP 60 秒防超时分段盾（`lib/tools.mjs`）**：
  - DSH Desktop / Claude Desktop / Cursor 等客户端均有 60 秒单次 MCP 硬超时，而 Nano Banana 2K 生图约需 60–90 秒。
  - `auto` / `dispatch` 已改为先后台起跑 + 最多同步等 **35 秒**；超 35 秒提前安全返回 `job_id` 与续等指引；`collect` 单次 `wait_sec` 封顶 **40 秒**（默认 25 秒），彻底杜绝 `Error: Request timed out`。
- **多客户端自动探测与一键接线（`lib/client-wire.mjs`）**：
  - 支持 `claude-code`、`claude-desktop`（含 `Claude` 与 `Claude-3p`）、`deepseek-harness`（同时兼容 `~/.dsh` 与新版 `%APPDATA%\dsh-desktop\harness`）、`codex`、`cursor`、`opencode`；检测到 `antigravity` 自动跳过防冲突。
  - 注意已知边界：Claude Desktop 的 **Cowork** 标签页跑在隔离虚拟机里，不挂载宿主机本地 stdio MCP / `~/.claude/skills/`；应在 **Chat**（MCP 工具/Prompt）或 **Code**（`/ga` + MCP）标签页实测。

---

## 3. Windows 适配与实测清单（按顺序执行，遇兼容 Bug 直接修并补单测）

1. **拉取最新 `origin/main` 并合并 Windows 侧已有改动**：
   - 先 `git pull --rebase`，确保保留 Windows 已有兼容修复，同时完整合入 `lib/pool-heal.mjs`、`lib/runner.mjs`、`core/ax_helper.swift` 的一任务一白纸与退役超 5 GC 逻辑。
2. **原生 Windows `core/uia_helper.cs` 对等升级（与 `antigravity-turbo/core/uia_helper.cs` 保持一致）**：
   - 新增 `user-idle-sec`（Win32 `GetLastInputInfo`，同时在 `ping` 中返回 `user_idle_sec`）、`dispatch --force-new`（直接新建 0 轮白纸）、`delete-conv --conv-id <id>`（安全删除侧边栏非 `busy` 会话）与 `stale_conv_ids` 上报；
   - 优化 UIA 树遍历范围与 Named Pipe 并发响应，消除长对话扫描卡顿与队头阻塞；
   - 运行 `node bin/magpie-gemini-desktop.mjs smoke --fix --json` 验证内置 `.NET csc.exe` 编译、`FindGeminiExe()` 定位与低延迟守护进程。
3. **客户端真实接线与调用测试**：
   - 核对 `wire --json` 在 Windows 上探测到的客户端（Claude Code / Claude Desktop / DSH Desktop `%APPDATA%\dsh-desktop\harness` / Codex / Cursor），确认 `claude_desktop_config.json`、`cordis.patch.yml`、`SKILL.md` 路径与反斜杠转义均合法。
   - **重启对应客户端后**实测 `/ga 帮我画个飞船` 或 `/ga 怎么用`，验证 35 秒防超时分段盾与 `collect` 续等是否零超时拿到成品图。
4. **共享 5 开关与一任务一白纸联动测试**：
   - 验证 `%LOCALAPPDATA%\gemini-desktop\routing_config.json` 与 `conv_pool.json` 在 `magpie-gemini-desktop` 与 `antigravity-turbo` 两端行为一致，任务完成后自动标 `retired`，退役超 5 时在空闲期自动删掉最老的一条。
5. **真机端到端冒烟测试**：
   - 运行 `npm test` 与 `node bin/magpie-gemini-desktop.mjs smoke --fix --live --json`，确认全绿并真实落盘验证。

---

## 4. 改完回推规范

- 所有 Windows 修复必须补充到 `test/plugin.test.mjs`（注意 CRLF 换行兼容）。
- 推送前必跑：`npm test`（16+ 项全绿且零泄密扫描通过），推回 `origin main` 后盯 GitHub Actions `macos-latest` + `windows-latest` 双端全绿。
- **未得用户明确指令，禁止执行 `npm publish` 或向 `magpie-community/plugins` 提交 PR**。
