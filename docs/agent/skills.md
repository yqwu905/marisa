# Skills

技能是一组可复用的 Agent 指令。在「设置 → Skills」可以查看来源、启停状态、同名覆盖和附属文件，并创建自己的技能。

## 编写和调用

将入口命名为 `SKILL.md`，放在技能自己的目录内，使用 UTF-8 和 YAML frontmatter。

```markdown
---
name: release-review
description: 审查发版变更和验证结果。在用户要求发版前检查时使用。
---
先核对版本和变更记录，再按 references/checklist.md 检查验证结果。
```

`description` 是必填字段，供 Agent 判断何时使用。省略 `name` 时，目录型技能取目录名。可设置 `disable-model-invocation: true`，仅允许显式选择。用户可以从输入框的技能候选项选择，或在消息开头输入 `/skill:release-review` 并附上任务。附属资料放在技能目录内，指令中使用相对路径。

## 发现顺序

文件夹会话优先使用当前工作区的 `.pi/skills`、`.agents/skills`、`.claude/skills`。本地用户级来源按以下顺序匹配启用的同名技能。

1. `~/.marisa/skills`
2. `<Pi 用户目录>/skills`
3. `~/.agents/skills` 和 `~/.claude/skills`
4. Pi 的 `settings.json` 中的 `skills` 路径
5. 在 Marisa 中添加的自定义路径
6. 已启用插件的 `skills/`，按插件 ID 排序

SSH 文件夹读取远端工作区技能。桌面安装的插件技能归属本地用户。插件技能可以在 Skills 设置中单独停用，修改其内容时编辑插件源文件并重新启用插件。技能入口文件上限为 256 KiB。

排查未出现的技能时，请确认会话所在主机、插件开关、清单的 `skills` 字段，以及 Skills 面板中的解析错误和同名覆盖信息。
