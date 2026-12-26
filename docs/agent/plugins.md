# 开发和安装插件

Marisa 在「设置 → 插件」统一管理内置插件和用户安装的目录包。一个插件可提供 Skills、MCP 服务和 IM 通道。启用后，插件向会话提供相应能力。

## 内置 Memory

「设置 → 插件」中的 Memory 和 OpenViking 可以分别开关。Memory 默认开启，OpenViking 默认关闭。只用 OpenViking 时，启用 OpenViking 并关闭 Memory 即可。

Memory 在桌面主机上保存项目和服务器的 Markdown 记忆。开启后，右面板「记忆」可[检索和编辑文件](workbench.md#找回会话和记忆)。本地和 SSH 会话打开时，将项目 `MEMORY.md` 的前 200 行加入系统提示词，并按角色权限提供 `memory_search`、`memory_list`、`memory_read`、`memory_write`、`memory_edit`。

关闭后，右面板隐藏「记忆」，主机停止提供记忆读写。主会话、侧聊和子 Agent 在下一轮移除记忆工具和整个 `MEMORY.md` 提示段。切换时正在执行的轮次会先完成。重新开启后可继续使用已有文件。

## 内置 Experiments

在「设置 → 插件」开启 Experiments 后，每个项目都有独立的「实验」白板。插件默认关闭，停用后保留已有实验。

在「实验白板」新建基线实验，点击卡片右侧的「+」创建子实验。点击卡片可编辑记录或调整父实验。相同名称和单位的指标会显示相对父实验的差值，百分比指标用百分点（pp）表示。删除实验后，子实验会移到上一级。

拖动空白区域平移，滚轮或双指缩放。点击实验编号旁的箭头折叠分支。拖动卡片后，当前位置会保存在本机。点击「自动布局」恢复树状排列。

对话和任务中输入 `@`，按名称或编号选择当前项目的实验。点击引用可回到白板。发送对话时会读取实验的最新记录。

本地和 SSH 会话、侧聊及子 Agent 按角色权限使用以下工具。

| 工具 | 用法 |
| --- | --- |
| `experiment_list` | 查看当前项目的实验和父子关系。 |
| `experiment_get` | 将实验 ID 或编号（如 `EXP-1`）传给 `experimentIdOrKey`，读取最新记录。 |
| `experiment_create` | 提供名称 `name`。填写 `parentId` 可从已有实验分支。 |
| `experiment_update` | 提供 `experimentIdOrKey` 和要修改的字段。将 `parentId` 设为 `null` 可移到根层。 |

创建和更新都支持机器 `machine`、SwanLab 链接 `swanLabUrl`、结论 `conclusion`、指标 `metrics` 和状态 `status`（`planned`、`running`、`completed`、`failed`）。`metrics` 接受数字或字符串，如 `{"accuracy":0.92,"latency":"18ms"}`。更新时传入的指标会覆盖原有指标，追加前先用 `experiment_get` 读取并合并。

## 内置 OpenViking

Marisa 随应用打包 [OpenViking 官方 Pi 扩展](https://github.com/volcengine/OpenViking/tree/4bd1721df2f5dec9b64b9df5859a9da3e07b7dfa/examples/pi-coding-agent-extension)，默认关闭。启用后，本地会话、本地侧聊和 SSH 子 Agent 自动召回、捕获并提交上下文。已有用户沿用原开关、地址和密钥。启用前请确认所选服务可以接收对话和工具内容。

1. 打开「设置 → 插件 → OpenViking」。本机默认地址为 `http://127.0.0.1:1933/mcp`，也可填服务根地址。使用 Web Host 时，地址以桌面主机为准。反向代理需要同时转发同一前缀下的 `/mcp` 和 `/api/v1/`。
2. 认证模式下填写用户 API Key，开发模式下留空。「测试连接」检查当前输入的 MCP 握手和工具列表，修改后点击「保存」。
3. 勾选「启用」。在本地会话中提问，查看服务端对应的 `pi-<Marisa 会话 ID>` 会话。可在服务端查看新增消息和提交记录，也可在记忆提取完成后新建会话验证召回。

### 自动记忆

- 会话打开时加载用户画像。每次用户提问时，扩展在模型请求前检索相关内容，把命中结果放入本轮上下文。注入内容只用于模型请求，Marisa 的原始消息和项目 `MEMORY.md` 保持独立。
- 每轮结束后增量同步新消息，包括用户输入、助手回复和对话中的工具调用及结果。首次启用、重新启用或切换服务时，已存在的历史消息留在本地。每个侧聊使用独立的 OpenViking 会话。侧聊引用的主会话历史和后续更新只用于模型上下文，捕获时跳过。SSH 子 Agent 通过桌面端运行扩展，每个子 Agent 独立同步新增消息和工具结果。
- 上下文压缩前和运行时关闭会话时提交新增内容，服务端随后提取记忆。会话期间沿用官方提交策略，默认阈值为 100,000 tokens，空闲提交为 30 分钟，后者需要服务端开启空闲提交功能。
- 服务暂时不可用时，扩展将可重试的写入保存在 `~/.marisa/builtins/openviking/` 下，在后续会话重试。待发送内容、召回缓存和同步进度按服务地址及凭据隔离。关闭插件会保留配置和本地状态。

### 工具和权限

`mcp__openviking__search`、`mcp__openviking__read` 和 `mcp__openviking__remember` 直接供 Agent 使用。其他工具可用 `tool_search` 搜索 `openviking`。显式调用沿用会话工具权限和审批模式。自动同步由插件开关控制，不触发逐次工具审批。角色须同时允许 `search` 和 `read` 才会加载扩展，允许 `remember` 后才能自动捕获。

API Key 存在桌面凭据库中，通过 `Authorization: Bearer` 发送。更换地址时重填密钥，或选择「清除密钥」再保存。全局 MCP 中同名的 `openviking` 配置优先，此时只加载全局服务的工具。使用内置自动记忆时可先为同名服务改名。目录插件和外部 Pi 扩展无法通过声明同名服务启用自动同步。

## 最小可运行示例

在桌面用户的主目录下创建以下两个 UTF-8 文件。

```text
~/.marisa/plugins/hello/
├── plugin.json
└── skills/
    └── hello/
        └── SKILL.md
```

`plugin.json`

```json
{
  "schemaVersion": 1,
  "id": "hello",
  "name": "Hello",
  "version": "1.0.0",
  "description": "提供一个问候技能",
  "skills": true
}
```

`skills/hello/SKILL.md`

```markdown
---
name: hello
description: 用用户的语言向指定对象问好。
---
用一句话向用户指定的对象问好，并保留对方姓名的原始拼写。
```

打开「设置 → 插件」，刷新后启用 Hello。在「设置 → Skills」按「插件」筛选即可看到 hello。在本地文件夹会话输入 `/skill:hello Marisa` 验证。

## 清单字段

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `schemaVersion` | 整数，必填 | 当前值为 1 |
| `id` | 字符串，必填 | 与目录名相同。最多 64 个小写 ASCII 字母、数字或分隔用的单个连字符 |
| `name`、`version` | 非空字符串，必填 | 设置中展示的名称和版本 |
| `description` | 字符串 | 插件用途 |
| `skills` | 布尔值，默认 false | 为 true 时从插件根下的 `skills/` 加载技能 |
| `mcpServers` | 对象，默认空 | 以服务名为键，值使用 [MCP 配置](mcp.md)中的服务格式 |
| `imChannels` | 对象，默认空 | 键为通道名，值包含 `command` 和可选的 `args`、`env` |

清单至少声明一类能力。插件目录、清单和 skills 根目录请使用普通目录或文件。每个插件独立校验，设置会列出清单错误。给技能和 MCP 服务取带插件标识的名称，可避免跨包重名。

## 添加自己的工具

以下示例给 Hello 添加一个用 Python 编写的工具。将清单更新为以下内容，并把服务代码保存到插件根目录。桌面进程需要能够从 PATH 启动 `uv`。

```json
{
  "schemaVersion": 1,
  "id": "hello",
  "name": "Hello",
  "version": "1.1.0",
  "skills": true,
  "mcpServers": {
    "hello-tools": {
      "command": "uv",
      "args": ["run", "--with", "mcp>=1,<2", "server.py"],
      "exposure": "deferred"
    }
  }
}
```

`server.py`

```python
from mcp.server.fastmcp import FastMCP

server = FastMCP("hello-tools")

@server.tool()
def greet(name: str) -> str:
    """Greet a person by name."""
    return f"Hello, {name}!"

if __name__ == "__main__":
    server.run(transport="stdio")
```

重载插件后，在本地普通会话中用 `tool_search` 查找 `mcp__hello_tools__greet`，传入 `{"name":"Marisa"}` 可得到 `Hello, Marisa!`。首次运行示例时 uv 需要获取 Python 依赖。分发离线插件时，可预装依赖并在清单中指定解释器。

## 接入 IM 通道

[回环插件](../../examples/plugins/loopback/) 展示完整的本地适配器。将 `loopback` 目录复制到 `~/.marisa/plugins/`，确保桌面主机能调用 Node.js。启用插件，打开「全局设置 → IM 通道」，选择「跨项目切换」，填写联系人 `demo-user`，点击「连接」。在面板发送 `/projects`，回环适配器会模拟该联系人的入站消息。可在收发记录中查看主机返回的列表。

```json
{
  "schemaVersion": 1,
  "id": "loopback",
  "name": "IM Loopback",
  "version": "1.0.0",
  "imChannels": {
    "demo": { "command": "node", "args": ["adapter.mjs"] }
  }
}
```

[WeLink 插件](../../examples/plugins/welink/) 是接入真实企业 IM 的完整示例：适配器用 AK/SK 连接 WeLink AI 网关，入站聊天转成会话消息，回复按私聊/群聊分别投递。把目录复制到 `~/.marisa/plugins/`，在 `~/.marisa/welink.json` 填写 `ak`、`sk`，启用插件后即可在「IM 通道」连接。联系人写 WeLink 账号（私聊）或 `账号#群号`（群聊）。详见该目录的 README。

### 在 IM 里选择会话

| 通道范围 | 连接前选择 | 获准联系人可以做什么 |
| --- | --- | --- |
| 固定会话（默认） | 项目、主会话 | 共同使用指定会话。所有文本按普通消息处理，包括以 `/` 开头的文本 |
| 项目内切换 | 项目 | 在该项目内选择服务器、切换或新建主会话 |
| 跨项目切换 | 无 | 查看并选择所有项目，在其中切换服务器、切换或新建主会话 |

两种切换模式都由主机直接回复命令。每位联系人在当前连接中独立选择，断开后选择清空，已创建的会话保留。群聊中的命令回复对群成员可见。

| 操作 | 发送的消息 |
| --- | --- |
| 查看帮助、当前选择 | `/help`、`/status` |
| 列出项目、切换项目 | `/projects` → `/project 1` |
| 列出项目内的服务器和文件夹、切换工作目录 | `/servers` → `/server 2` |
| 回到项目协调器 | `/server project` |
| 创建并选择主会话，标题可省略 | `/new 排查构建` |
| 列出主会话、切换会话 | `/sessions` → `/session 1` |

也可以用 `/项目`、`/服务器`、`/会话`、`/新建`、`/状态` 和 `/帮助`。选择时可输入最近一页的编号、唯一名称或完整 ID。每页最多 20 项，用 `/sessions 2` 等命令翻页。同一台服务器有多个文件夹时，用编号或文件夹别名选择。

切换项目后默认在项目协调器新建会话，`/sessions` 列出全项目的可用主会话。选定文件夹后，列表和新建操作都限于该文件夹。切换项目或服务器会清空当前会话。选择已有会话时工作目录随之更新。新会话沿用项目默认模型和审批策略，并受服务器审批设置约束。第一条普通消息会唤醒对应的本地或 SSH 运行时。尚未选择会话时，主机会返回选择提示。

### 适配器协议

**进程约定**　每个 `插件 ID/通道名` 同时运行一个适配器，允许 1 到 100 个联系人 ID。通道名使用与插件 ID 相同的格式。连接时在插件目录启动进程，`command` 和 `args` 直接传给操作系统。主机仅传入基础环境和 `env` 字符串映射。适配器负责从安全存储读取凭据、校验平台签名、识别真实发送者并管理服务连接。停用插件或退出应用会断开连接。归档或删除固定目标会断开该通道。切换模式下，归档或删除会话只清空相关联系人的会话选择。删除项目会断开绑定该项目的通道。

**协议 v1**　标准输入和标准输出使用 UTF-8 JSON Lines，每帧含换行最多 65,536 字节，文本最多 16,384 字节。标准输出只写协议帧。握手时限 10 秒，主机写入时限 5 秒。入站消息 ID 和联系人 ID 均为非空、无控制字符、最多 256 字节的字符串。

| 方向 | 示例 | 语义 |
| --- | --- | --- |
| 主机 → 插件 | `{"type":"start","protocol":1,"channel":"loopback/demo"}` | 指定通道与版本 |
| 插件 → 主机 | `{"type":"ready","protocol":1}` | 插件就绪 |
| 插件 → 主机 | `{"type":"message","id":"e1","sender":"demo-user","text":"进度如何？"}` | 入站消息 |
| 主机 → 插件 | `{"type":"ack","id":"e1","status":"queued"}` | 回执状态见下文 |
| 主机 → 插件 | `{"type":"send","id":"m1","recipient":"demo-user","text":"测试已完成"}` | 交由适配器投递 |
| 插件 → 主机 → 插件 | `{"type":"ping"}` → `{"type":"pong"}` | 可选心跳 |

主机按通道、发送人和外部消息 ID 持久去重，固定模式额外区分目标会话。切换模式下，重试同一条 `/new` 只创建一次。`queued` 表示主机已处理命令或将普通消息写入会话邮箱，`duplicate` 表示已处理，`rejected` 表示发送人不在允许列表，`busy` 表示可稍后用原 ID 重试。单会话邮箱积压达到 100 项时暂停接收入站消息。插件应对出站 ID 做幂等处理，负责平台投递、回执和重试。面板展示最近 50 条记录，每条保留前 1,024 个字符。

主机通过 `send` 向原联系人返回命令结果和选择提示。适配器应避免将主机回复回送为新的入站消息。普通入站文本以外部消息标注。用户可在面板手动发送，Agent 通过 `im_send` 回复。主机检查接收者的当前目标，切换后旧会话的回复会被拒绝。工具示例为 `{"channel":"loopback/demo","recipient":"demo-user","text":"收到"}`。Smart 和 Ask 模式向用户请求确认，Auto 模式依会话策略执行。工具返回 `queued` 代表已写入插件管道，平台送达状态由适配器管理。

## 更新和移除

更新时先停用插件，替换目录内容，再启用。启停会刷新本地会话的扩展配置，正在执行的轮次结束后应用变更。移除时先停用，再删除该插件目录。用户自己的 Skills 和全局 MCP 设置分别保存。

本地会话和本地侧聊均可使用插件提供的用户技能和 MCP 工具。SSH 子 Agent 通过桌面端访问已启用的 MCP 服务。SSH 文件夹会话使用远端工作区自身的技能。内置 `marisa_docs` 在这些会话中均可使用。
