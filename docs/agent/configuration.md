# 配置 Marisa

| 设置入口 | 控制内容 |
| --- | --- |
| 设置 → 通用 | 主题、通知、默认审批、网络代理、SSL 校验、Web 搜索、Web Host 和更新 |
| 设置 → 模型配置 | 模型提供商、模型、凭据和模型代理配置 |
| 设置 → AGENTS.md | 编辑 Pi 用户目录中的全局 Agent 指令。Marisa 将其提供给本地和 SSH 会话 |
| 项目设置 → 系统提示词 | 本项目的协调器、文件夹会话和子 Agent 依次加载全局指令、项目提示词和目录指令。保存后从下一轮对话生效，清空即可移除项目提示词 |
| 设置 → 插件 | 分别启停 Memory、Experiments 和 OpenViking，配置和测试 OpenViking，查看插件清单错误 |
| 设置 → Skills | 查看技能来源、编辑用户技能、启停技能、配置附加搜索路径 |
| 设置 → MCP | 管理用户级 MCP 服务、导入配置并测试连接 |
| 设置 → SSH 服务器 | 管理连接、导入 SSH 主机并部署远程 Agent |

## 模型与审批

项目可以设定默认模型，会话可以单独选择模型。侧聊未指定模型时先继承主会话，再使用项目默认。侧聊可选择更严格的审批模式。设置中的智能审批模型用于评估工具请求。默认审批模式是 `smart`，另有 `ask` 和 `auto`。SSH 服务器可设置最低审批严格度。

## 网页搜索与代理

在「设置 → 通用 → 网页搜索」选择搜索服务。本地会话使用「全局代理」。走系统代理或手动代理时，Marisa 将搜索域名交给上游代理解析。匹配 `NO_PROXY` 的请求走直连。

如果 Exa 报 `Refused cross-origin MCP redirect`，Marisa 已拦截跳转。先确认当前网络已完成登录，再检查代理对 `mcp.exa.ai:443` 的分流规则和 `NO_PROXY` 列表。也可以临时切换到 You.com 或 Parallel。

## 更新桌面端

首次从 v0.7.11 或更早版本升级时，请先等当前任务完成。这些版本由桌面进程直接管理 Agent。

启用后台服务后，关闭或更新桌面端时，本地和 SSH Agent、终端、定时任务以及已开启的 Web Host 会继续运行。重新打开桌面端后，可回到上次选中的会话，查看生成中的回复，处理待审批操作和待回答的问题。每个项目终端保留最近 256 KiB 输出。要结束终端，请关闭对应的终端标签页。

新版桌面端连接后，新会话使用新版 Agent。进行中的任务与追加指令沿用原有进程。后台服务会等任务完成、终端关闭、IM 通道停止后再切换版本。主机关机、注销或手动结束后台进程仍会中断任务。

## 存储位置

下表中的 `~` 表示桌面应用用户的主目录。Pi 用户目录默认为 `~/.pi/agent`，可由启动 Marisa 时的 `PI_CODING_AGENT_DIR` 指定。应用设置由后台服务管理，使用设置界面修改可触发相应的运行时刷新。

| 路径 | 内容 |
| --- | --- |
| `~/.marisa/daemon/` | 后台服务的本机连接凭据和按版本保存的程序副本，连接凭据应保密 |
| `~/.marisa/settings.json` | 全局偏好，如 `defaultApprovalMode`、`smartApprovalModel`、`webSearchProvider`、`defaultUpstreamProxyMode`、`proxyNoProxy`、`verifySsl` |
| `~/.marisa/model-settings.json` | Marisa 模型提供商和模型配置 |
| `~/.marisa/plugins/<id>/plugin.json` | 用户安装的插件清单 |
| `~/.marisa/plugin-settings.json` | 插件启用状态、OpenViking 服务地址和凭据引用 |
| `~/.marisa/skills-settings.json` | 禁用技能的路径和附加技能路径 |
| `<Pi 用户目录>/AGENTS.md` | 用户对 Agent 的全局指令 |
| `<Pi 用户目录>/mcp.json` | 用户级 MCP 服务 |
| `~/.marisa/projects/<projectId>/memory/` | 项目共享记忆，包括 MEMORY.md |

代理默认跟随系统，SSL 校验默认开启。SSH 会话通过桌面提供的模型网关调用模型，模型凭据保存在桌面端。排查问题时可以先确认当前会话的主机和模型，再核对该主机的网络与代理设置。
