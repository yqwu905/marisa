# 开发和安装插件

Marisa v1 插件是桌面用户安装的目录包。一个插件可以分发 Skills、MCP 服务，或同时分发两者。要添加可执行的 Agent 工具，在插件中声明 MCP 服务。只有用户在「设置 → 插件」启用插件后，它才会向会话提供能力。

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

## 更新和移除

更新时先停用插件，替换目录内容，再启用。启停会刷新本地会话的扩展配置，正在执行的轮次结束后应用变更。移除时先停用，再删除该插件目录。用户自己的 Skills 和全局 MCP 设置分别保存。

插件提供的用户技能可用于本地会话。插件 MCP 只在本地可写会话加载。SSH 文件夹会话使用远端工作区自身的技能。内置 `marisa_docs` 在这些会话中均可使用。
