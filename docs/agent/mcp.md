# MCP 服务

Marisa 的本地会话和 SSH 子 Agent 支持 stdio 和流式 HTTP MCP 服务。用户可以在「设置 → MCP」添加、启停、测试和导入全局服务，也可以通过已启用插件的 `mcpServers` 声明服务。里边的键是服务名，可使用 ASCII 字母、数字、下划线和连字符。项目协调会话和本地文件夹会话共用这些来源。

## 全局配置示例

`<Pi 用户目录>/mcp.json`

```json
{
  "mcpServers": {
    "team-docs": {
      "type": "http",
      "url": "https://docs.example.org/mcp",
      "exposure": "deferred",
      "timeout": 30
    },
    "local-catalog": {
      "command": "node",
      "args": ["server.mjs"],
      "cwd": "catalog",
      "exposure": "direct"
    }
  }
}
```

示例中的 URL 和服务程序需要替换为实际值。全局 stdio 服务的相对 `cwd` 以 Pi 用户目录为基准；插件服务以插件根目录为基准。省略 `cwd` 时使用对应的基准目录。程序参数由进程直接接收。HTTP 可以配置 `headers`，stdio 可以配置 `env`。本地会话和本地侧聊均可使用桌面端的 MCP 服务。SSH 子 Agent 自动继承桌面端的全局和插件 MCP 服务，沿用角色权限、工具曝光策略和审批模式。工具搜索、调用调度、文件读写和 shell 命令在 SSH 主机执行。MCP 请求通过 SSH 通道交给桌面端，stdio 服务在桌面端启动，HTTP 地址以桌面主机为准。密钥和服务启动配置保留在桌面端。SSH 主会话和 SSH 侧聊保持原有工具集。

## 发现与验证

`direct` 直接提供工具，`deferred` 通过 `tool_search` 按需发现，`hidden` 隐藏工具。Marisa 将默认曝光和 `codemode` 映射为按需发现。工具名采用 `mcp__<服务名>__<工具名>`，服务名中的连字符会转换为下划线。全局配置优先于插件，各插件按 ID 排序，同一命名空间只取第一个有效定义。「设置 → 插件」列出每个插件提供的服务名。目录插件的服务定义保存在各自清单中。

测试全局服务时使用 MCP 设置的连接测试，查看返回的工具和错误。[内置 OpenViking](plugins.md#内置-openviking) 可在「设置 → 插件」直接测试连接。测试目录插件时在本地普通会话中搜索并调用其工具。若无法发现，检查插件和服务是否同时启用、进程能否从桌面环境启动、相对目录、工具曝光策略以及同名服务。MCP 运行日志在 `<Pi 用户目录>/mcp.log`。
