# Marisa Agent 手册

Marisa 在一个项目中管理本地和 SSH 文件夹。项目协调会话可以查看项目状态、管理任务、调用工具并委派工作。文件夹会话与子 Agent 在选定主机的工作目录中运行。侧聊可以参考主会话的上下文，调用同一工作区的工具和技能，并可转为正式对话。

通过 `marisa_docs` 的 `topic` 参数按需读取下列章节。省略参数会返回此索引。文档随桌面应用一起发布，SSH 会话也从当前连接的桌面读取同一版本。

| topic | 适用问题 |
| --- | --- |
| [workbench](workbench.md) | 如何搜索、配置角色权限、并行使用工作树、编辑与预览、设置后台唤醒和周期任务？ |
| [configuration](configuration.md) | 在哪里设置模型、审批、网络、Web Host、SSH 和全局 Agent 指令？ |
| [plugins](plugins.md) | 如何用 Experiments 记录和引用实验？如何配置 Memory 和 OpenViking？如何开发、安装、验证、更新和移除目录插件？ |
| [skills](skills.md) | 如何编写 SKILL.md、附带参考资料、调用技能、排查同名覆盖？ |
| [mcp](mcp.md) | 如何添加 stdio 或 HTTP 服务、发现工具、测试连接和排查加载失败？ |

回答“当前会话有哪些能力”时，以本轮实际工具列表为准。项目与文件夹信息可通过 `project_get` 和 `folder_list` 查询。用户可在设置中查看当前启用的插件、模型和服务。
