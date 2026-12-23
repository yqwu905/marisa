# Marisa Agent 功能 · 设计对照与验证

[使用手册](agent/workbench.md) · [IM 插件协议](agent/plugins.md) · [RPC](protocol.md)

Marisa 以项目为入口，由桌面主机保管会话、角色、定时任务和产物，Pi 运行时在选定文件夹执行工具。Web Host 与 Tauri 共用 React 组件和主机命令。左侧栏负责项目导航和会话搜索。右上角的子 Agent 浮窗可切换列表和拓扑。项目操作集中在右面板，跨项目的角色和 IM 通道在全局设置中管理。界面沿用 Fluent 2 的主题变量、选中状态和焦点描边。

## 17 项功能对照

Claude Code 的链接指向官方更新记录中可观察的产品行为，Codex 的链接指向公开源码。调度和通道补充参考 OpenClaw。链接固定到本次核查的提交，表中按功能选取具体参照。

| # | 能力 | 参考实现 | Marisa 的操作与设计 | 验收重点 |
|---|---|---|---|---|
| 1 | 会话搜索 | [Claude Code 短中文词](https://github.com/anthropics/claude-code/blob/ec74d79ab9a5dac3a50308dcb56ba69edcea78f1/CHANGELOG.md#L83)，[Codex 会话选择与分页](https://github.com/openai/codex/blob/cc02805fc5bdf6690c3aae14678d5785c55909f8/codex-rs/tui/src/resume_picker.rs#L497-L512) | 左侧栏 `Ctrl/Cmd + Shift + F` 搜标题和消息，跨项目筛选，高亮并定位原消息 | 中英文、字面特殊符号、项目边界、子会话定位 |
| 2 | 自定义角色 | [Claude Code 角色目录](https://github.com/anthropics/claude-code/blob/ec74d79ab9a5dac3a50308dcb56ba69edcea78f1/CHANGELOG.md#L8794)和[文件头](https://github.com/anthropics/claude-code/blob/ec74d79ab9a5dac3a50308dcb56ba69edcea78f1/CHANGELOG.md#L340) | 「全局设置 → Agent 角色」编辑 Markdown 与 YAML，启动项目或目录会话，角色快照写入会话 | 解析错误、同名保护、落盘、模型实际收到角色指令 |
| 3 | 工具权限 | [Claude Code 禁用列表](https://github.com/anthropics/claude-code/blob/ec74d79ab9a5dac3a50308dcb56ba69edcea78f1/CHANGELOG.md#L2484)，[Codex 父会话权限上界](https://github.com/openai/codex/blob/cc02805fc5bdf6690c3aae14678d5785c55909f8/codex-rs/core/src/agent/role.rs#L1-L7) | 工具标签显示允许和禁用项。子角色继承父限制，禁用优先，工具审批独立生效 | 交集与禁用并集、工具注册、实际模型请求仅暴露允许项 |
| 4 | 并行工作树 | [Codex 工作树会话](https://github.com/openai/codex/blob/cc02805fc5bdf6690c3aae14678d5785c55909f8/codex-rs/tui/src/slash_command.rs#L112)，[Claude Code 后台树生命周期](https://github.com/anthropics/claude-code/blob/ec74d79ab9a5dac3a50308dcb56ba69edcea78f1/CHANGELOG.md#L119) | 从 `HEAD` 为各 Agent 新建分支和目录，挂入项目。保留结果供审阅 | 两个子 Agent 并行写入同名文件，分别检查两棵树与原目录 |
| 5 | 文件写入检测 | [Claude Code FileChanged](https://github.com/anthropics/claude-code/blob/ec74d79ab9a5dac3a50308dcb56ba69edcea78f1/CHANGELOG.md#L1022) | 「文件目录 → 文件写入」记录 Agent、编辑器、冲突和本地目录监听事件，保存先核对原文 | 外部修改、重新读取、并发写入、排除目录、停止监听 |
| 6 | 协作拓扑 | [Codex Agent 中心与切换](https://github.com/openai/codex/blob/cc02805fc5bdf6690c3aae14678d5785c55909f8/codex-rs/tui/src/slash_command.rs#L151-L152)，[Claude Code 子任务面板](https://github.com/anthropics/claude-code/blob/ec74d79ab9a5dac3a50308dcb56ba69edcea78f1/CHANGELOG.md#L187) | 右上角「子 Agent」切换列表或拓扑，右面板按团队展示父子连线，显示运行状态、主机、目录、角色和模型 | 真实父子链、展开与折叠、并行节点、跳转 |
| 7 | 内置编辑器 | [Claude Code 编辑器与差异](https://github.com/anthropics/claude-code/blob/ec74d79ab9a5dac3a50308dcb56ba69edcea78f1/CHANGELOG.md#L18) | 文件页懒加载 CodeMirror 6，支持本地与 SSH、查找替换、语法高亮、撤销重做、快捷保存 | 快捷键写盘、未保存保护、外部变更冲突、SFTP 写回 |
| 8 | Git 操作 | [Codex Diff 与工作树命令](https://github.com/openai/codex/blob/cc02805fc5bdf6690c3aae14678d5785c55909f8/codex-rs/tui/src/slash_command.rs#L112-L119)，[Claude Code 共享分支保护](https://github.com/anthropics/claude-code/blob/ec74d79ab9a5dac3a50308dcb56ba69edcea78f1/CHANGELOG.md#L2693) | 「Git」按更改、分支、工作树分层。暂存、取消暂存、提交、推送、快进拉取、分支增删切换改名、树的创建关联和回收 | 核验真实索引、提交对象和临时远端引用，检查锁、引用、脏树与 SSH |
| 9 | 后台任务 | [Codex Unified Exec](https://github.com/openai/codex/blob/cc02805fc5bdf6690c3aae14678d5785c55909f8/codex-rs/core/src/unified_exec/mod.rs#L1-L13)，[Claude Code 任务列表](https://github.com/anthropics/claude-code/blob/ec74d79ab9a5dac3a50308dcb56ba69edcea78f1/CHANGELOG.md#L2035) | 「终端 → 后台任务」监看进程与长工具调用。标准输出和错误流支持跨块关键词或正则唤醒，可重设、退出唤醒、停止 | 真实 shell、跨流匹配、取消、脱离前台回合、MCP、归档清理、送达模型 |
| 10 | 网页抓取 | [Claude Code WebFetch 与代理](https://github.com/anthropics/claude-code/blob/ec74d79ab9a5dac3a50308dcb56ba69edcea78f1/CHANGELOG.md#L640) | `web_fetch` 由主机请求公开网页。会话卡片显示标题、来源、正文和截断状态 | 代理、地址与重定向校验、读取上限、HTML 提取、工具结果卡片 |
| 11 | 记忆检索 | [Claude Code 记忆文件](https://github.com/anthropics/claude-code/blob/ec74d79ab9a5dac3a50308dcb56ba69edcea78f1/CHANGELOG.md#L1832)，[工作区与通道范围](https://github.com/anthropics/claude-code/blob/ec74d79ab9a5dac3a50308dcb56ba69edcea78f1/CHANGELOG.md#L4725) | 「记忆」分别查项目和关联服务器的文件名与正文，定位到行。Agent 共用范围校验 | 同路径不同内容、跨范围隔离、未关联服务器拒绝、过期写入 |
| 12 | 周期性任务 | [Claude Code 周期菜单](https://github.com/anthropics/claude-code/blob/ec74d79ab9a5dac3a50308dcb56ba69edcea78f1/CHANGELOG.md#L1132)，[OpenClaw 持久化唤醒](https://github.com/openclaw/openclaw/blob/8ba0b71f66ecb3578da4e9795e1a108323efdb6a/docs/automation/cron-jobs.md#L12-L14) | `schedule_task` 支持单次、固定间隔、五段 Cron。SQLite 持久化，合并错过的触发点 | 时区、星期别名、组合日历字段、超期合并、归档会话与投递 |
| 13 | 定时管理面板 | [T3 Code 定时任务](https://github.com/pingdotgg/t3code/blob/036ef9b7f9ae0b6b762cb03bd2967b67cc7d25d9/apps/web/src/components/settings/ScheduledTasksSettings.tsx#L854)，[Claude Code 自定义频率](https://github.com/anthropics/claude-code/blob/ec74d79ab9a5dac3a50308dcb56ba69edcea78f1/CHANGELOG.md#L1132) | 右面板区分当前任务与历史记录，支持模板、按周多选、下次执行时间和启停开关 | 分别创建按周、固定间隔和 Cron 任务，暂停、恢复、确认取消并核对历史 |
| 14 | 图片附件 | [Claude Code 粘贴图片](https://github.com/anthropics/claude-code/blob/ec74d79ab9a5dac3a50308dcb56ba69edcea78f1/CHANGELOG.md#L1374) | 主聊与侧聊输入区支持粘贴、拖放、选择、缩略图、移除和放大 | 剪贴板与拖放事件、图片单发与图文混发、网关图片数、刷新后历史 |
| 15 | 产物版本 | [Claude Code 版本更新](https://github.com/anthropics/claude-code/blob/ec74d79ab9a5dac3a50308dcb56ba69edcea78f1/CHANGELOG.md#L4260) | 右面板「产物」保存和导入项目交付物，管理版本、恢复、导出、删除。在会话卡片打开交付时的版本 | 旧版本写入拒绝、重启读取、跨项目隔离、长内容分页、导出 |
| 16 | HTML 交互预览 | [Claude Code 交互页面与文档](https://github.com/anthropics/claude-code/blob/ec74d79ab9a5dac3a50308dcb56ba69edcea78f1/CHANGELOG.md#L3920) | 文件或产物中切换源码与预览。沙箱允许内联脚本，限制连接、外部资源和父窗口访问 | Chromium 与原生 WebKit 均点击按钮并验证父文档隔离，Web Host 验证连接限制 |
| 17 | IM 插件 | [Claude Code 通道与插件身份](https://github.com/anthropics/claude-code/blob/ec74d79ab9a5dac3a50308dcb56ba69edcea78f1/CHANGELOG.md#L6041)，[OpenClaw 收发与允许列表](https://github.com/openclaw/openclaw/blob/8ba0b71f66ecb3578da4e9795e1a108323efdb6a/docs/plugins/sdk-channel-plugins.md#L24-L30) | 「全局设置 → IM 通道」支持固定会话、项目内切换和跨项目切换。插件负责平台协议，主机按联系人处理命令和消息 | 回环适配器、允许列表、会话创建、服务器和项目切换、消息去重、送达、插件停用清理 |

## 运行界面

以下截图来自临时测试项目。定时任务截图使用浏览器预览和模拟任务数据，产物预览在 Linux 原生窗口中运行，其他截图取自 Web Host。点击图片可查看原图。

| **右上角子 Agent · 拓扑** | **右面板子 Agent · 团队筛选** |
| --- | --- |
| [![右上角子 Agent · 拓扑](images/workbench/floating.png)](images/workbench/floating.png) | [![右面板子 Agent · 团队筛选](images/workbench/light.png)](images/workbench/light.png) |
| **左侧栏 · 会话搜索** | **右面板 · Git 工作树** |
| [![左侧栏 · 会话搜索](images/workbench/search.png)](images/workbench/search.png) | [![右面板 · Git 工作树](images/workbench/agent-trees.png)](images/workbench/agent-trees.png) |
| **右面板 · 记忆** | **文件目录 · 文件写入** |
| [![右面板 · 记忆](images/workbench/memory.png)](images/workbench/memory.png) | [![文件目录 · 文件写入](images/workbench/writes.png)](images/workbench/writes.png) |
| **终端 · 后台进程与正则唤醒** | **定时任务 · 周期调度** |
| [![终端 · 后台进程与正则唤醒](images/workbench/job.png)](images/workbench/job.png) | [![定时任务 · 周期调度](images/workbench/interval.png)](images/workbench/interval.png) |
| **全局设置 · 角色工具权限** | **全局设置 · IM 通道** |
| [![全局设置 · 角色工具权限](images/workbench/permissions.png)](images/workbench/permissions.png) | [![全局设置 · IM 通道](images/workbench/channels.png)](images/workbench/channels.png) |
| **产物 · 版本管理** | **产物 · 原生窗口内交互预览** |
| [![产物 · 版本管理](images/workbench/preview.png)](images/workbench/preview.png) | [![产物 · 原生窗口内交互预览](images/workbench/native-interactive.png)](images/workbench/native-interactive.png) |

## 配置与验证

测试代码位于 [Rust 主机](../apps/desktop/src-tauri/src/coordinator)、[原生 Git](../apps/desktop/src-tauri/src/git/tests.rs)、[SSH](../apps/desktop/src-tauri/src/ssh_tests.rs)、[运行时](../packages/agent-runtime/src/__tests__) 和 [桌面前端](../apps/desktop/src/lib/__tests__)。浏览器用例由 [Web Host 测试](../apps/desktop/src-tauri/src/web_host/tests.rs) 启动，再执行 [交互脚本](../scripts/workbench-smoke.cjs)。

在仓库根目录运行，准备 Node、pnpm、Git、Rust、Tauri v2 的系统依赖和 Chromium。已有系统 Chromium 时设置 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指向可执行文件即可。

```bash
pnpm install --frozen-lockfile
pnpm build:shared
pnpm typecheck
pnpm build:runtime
pnpm build:desktop
pnpm test
pnpm exec playwright install chromium
(
  cd apps/desktop/src-tauri
  cargo fmt --check
  cargo clippy --locked --all-targets -- -D warnings
  cargo test --locked
  cargo test --locked --lib -- --ignored --test-threads=1 --nocapture
)
```

浏览器测试在临时项目内启动实际 Web Host、Pi 运行时和 Chromium。用本机脚本化模型响应驱动工具调用，检查返回模型的消息与磁盘结果。Git 推拉使用临时裸仓库，网页样本由回环代理返回，IM 使用 [loopback](../examples/plugins/loopback)。SSH 用例在本机 SSH/SFTP 测试服务器上运行。验证重点是工具、存储、权限和界面行为。

可在 Linux x64 构建独立 Agent 后复跑集成测试。发布流程使用 Bun 1.4.5。构建 Windows Agent 需要 Bun 1.4 或更高版本，以包含 [Chromium 调试管道修复](https://github.com/oven-sh/bun/pull/31829)。

```bash
pnpm build:agent-bin
(
  export MARISA_AGENT_BINARY="$PWD/packages/agent-runtime/bin/marisa-agent"
  cd apps/desktop/src-tauri
  cargo test --locked --lib -- --ignored --test-threads=1 --nocapture
)
```

Linux 原生窗口另用 [WebKitWebDriver 脚本](../scripts/workbench-native.mjs) 验证 Tauri 启动、角色文件写入、HTML 沙箱交互和导出文件的实际内容。需安装 WebKitWebDriver、Xvfb 和 D-Bus。传入 `MARISA_SCREENSHOTS` 绝对目录可保存两套测试的界面截图。

```bash
(cd apps/desktop/src-tauri && cargo build --locked --features custom-protocol)
xvfb-run --auto-servernum dbus-run-session -- node scripts/workbench-native.mjs
```

### 发布验证 · 打包版内置浏览器

[发布流程](../.github/workflows/release.yml) 在 Windows 上静默安装 NSIS 包，用安装目录中的 Agent 连接要求 Basic 鉴权的本机测试代理。测试检查 `browser` 工具和右面板的 `session.browser` 能否通过代理访问两个测试域名、共享页面并返回截图。测试还会读取超出 16,000 字符的快照末尾，按坐标点击按钮，上传临时文件并在网页中执行 JavaScript 核对文件内容。另用回环地址验证本机直连，检查网页返回 401 时收不到代理凭据。各平台构建时都会检查 Playwright 的 `package.json` 和 `browsers.json` 是否已打入单文件。

- [ ] 在安装了 Edge 或 Chrome 的 Windows x64 机器上安装发布包。保持 `MARISA_BROWSER_PATH` 未设置，确认机器上没有构建目录和手工补装的 Playwright。
- [ ] 从安装目录启动 Marisa，新建本地会话，让 Agent 调用 `browser(action="navigate", url="https://example.com/")`，核对返回的网址和标题。再调用 `snapshot` 和 `screenshot`，确认快照包含页面标题，截图显示页面内容。
- [ ] 在同一会话的右面板「浏览器」中确认页面一致。输入另一个网址并回车，再让 Agent 调用 `snapshot`，检查新网址和内容。
- [ ] 在使用系统代理的环境中，分别打开命中直连规则的内网 HTTPS 页面和经过上游代理的公网 HTTPS 页面。核对两次导航的网址和标题，确认没有 407 或 `ERR_INVALID_AUTH_CREDENTIALS`。在启用代理的 SSH 会话中重复验证。

## 使用边界

- 工作树隔离工作目录与索引，分支引用与对象库共享。移除树前先保留需要的提交和会话。
- 角色限制按工具名执行。开放通用 shell 或 MCP 时，应按它们实际可执行的操作分配权限。
- 定时任务保存在主机数据库，主机运行时才会投递。后台进程与目录监听在退出时结束。
- 对照测试使用 Linux 桌面和浏览器。Windows、macOS 原生窗口及外部 IM 服务需在相应环境另验。
