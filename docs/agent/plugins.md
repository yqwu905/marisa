# 开发和安装插件

Marisa v1 插件是桌面用户安装的目录包。一个插件可组合分发 Skills、MCP 服务和 IM 通道。要添加可执行的 Agent 工具，在插件中声明 MCP 服务。只有用户在「设置 → 插件」启用插件后，它才会向会话提供能力。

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

[回环插件](../../examples/plugins/loopback/) 展示完整的本地适配器。将 `loopback` 目录复制到 `~/.marisa/plugins/`，确保桌面主机能调用 Node.js。启用插件，打开「全局设置 → IM 通道」，选择项目、主会话并填写联系人 `demo-user`，点击「连接」。在面板输入一条测试消息，回环适配器将这条消息作为入站事件返回。已配置的会话会被唤醒。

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

**进程约定**　每个 `插件 ID/通道名` 同时绑定一个项目主会话，允许 1 到 100 个联系人 ID。通道名使用与插件 ID 相同的格式。连接时在插件目录启动进程，`command` 和 `args` 直接传给操作系统。主机仅传入基础环境和 `env` 字符串映射。适配器负责从安全存储读取凭据、校验平台签名、识别真实发送者并管理服务连接。停用插件、归档或删除目标会话、退出应用都会断开连接。

**协议 v1**　标准输入和标准输出使用 UTF-8 JSON Lines，每帧含换行最多 65,536 字节，文本最多 16,384 字节。标准输出只写协议帧。握手时限 10 秒，主机写入时限 5 秒。入站消息 ID 和联系人 ID 均为非空、无控制字符、最多 256 字节的字符串。

| 方向 | 示例 | 语义 |
| --- | --- | --- |
| 主机 → 插件 | `{"type":"start","protocol":1,"channel":"loopback/demo"}` | 指定通道与版本 |
| 插件 → 主机 | `{"type":"ready","protocol":1}` | 插件就绪 |
| 插件 → 主机 | `{"type":"message","id":"e1","sender":"demo-user","text":"进度如何？"}` | 入站消息 |
| 主机 → 插件 | `{"type":"ack","id":"e1","status":"queued"}` | 回执状态见下文 |
| 主机 → 插件 | `{"type":"send","id":"m1","recipient":"demo-user","text":"测试已完成"}` | 交由适配器投递 |
| 插件 → 主机 → 插件 | `{"type":"ping"}` → `{"type":"pong"}` | 可选心跳 |

主机按会话、通道、发送人和外部消息 ID 持久去重。`queued` 表示入站消息已进入会话邮箱，`duplicate` 表示已处理，`rejected` 表示发送人不在允许列表，`busy` 表示可稍后用原 ID 重试。单会话邮箱积压达到 100 项时暂停接收入站消息。插件应对出站 ID 做幂等处理，负责平台投递、回执和重试。面板展示最近 50 条记录，每条保留前 1,024 个字符。

入站文本以外部消息标注。主机只在用户点击发送或 Agent 调用 `im_send` 时向指定联系人投递。工具示例为 `{"channel":"loopback/demo","recipient":"demo-user","text":"收到"}`。Smart 和 Ask 模式向用户请求确认，Auto 模式依会话策略执行。工具返回 `queued` 代表已写入插件管道，平台送达状态由适配器管理。

## 更新和移除

更新时先停用插件，替换目录内容，再启用。启停会刷新本地会话的扩展配置，正在执行的轮次结束后应用变更。移除时先停用，再删除该插件目录。用户自己的 Skills 和全局 MCP 设置分别保存。

插件提供的用户技能可用于本地会话。插件 MCP 只在本地可写会话加载。SSH 文件夹会话使用远端工作区自身的技能。内置 `marisa_docs` 在这些会话中均可使用。
