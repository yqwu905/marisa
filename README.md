<img src="assets/icon.svg" width="64" height="64" alt="">

# Marisa

Multi-host Pi Agent desktop workbench built with **Tauri v2**, **Rust (`russh` / `russh-sftp`)**, **React 19**, and **`@earendil-works/pi-coding-agent`**.

## Key Features

- **Pi Core Agent Loop**: Embeds `@earendil-works/pi-coding-agent` locally as an on-demand Sidecar and remotely as self-contained standalone `marisa-agent` binaries; seamlessly reuses `~/.pi/agent` models, credentials, and skills.
- **Air-Gapped SSH Agent Deployment & Reverse Proxy**: Pure Rust SSH client (`russh`) with offline SFTP agent deployment (`linux-x64`, `linux-arm64`), per-connection authenticated HTTP/CONNECT reverse proxy for remote `bash`, and a Local LLM Auth Gateway so real API keys never touch remote disks or environments.
- **Multi-Folder Hybrid Projects & Reusable Subagents**: Attach local and multi-host SSH folders to a project; create native single-folder sessions or Project Coordinator sessions that delegate in parallel to reusable, inspectable folder subagents.
- **Project Tasks & Shared Memory**: Human + Agent collaborative 2-level task board (read/create/update via tools, physical delete in UI) and centralized `~/.marisa/projects/<id>/memory/` (`MEMORY.md` + topic files) shared across local and SSH sessions.
- **Model Auto-Approve & Low-Memory Workbench**: Three approval modes (`auto`, Codex-style `smart` LLM classifier with escalation cards, `ask`), plus a lazy-loaded CodeMirror editor and embedded local/SSH PTY terminal tabs.

## Updating while agents run

The per-user Marisa daemon owns local and SSH agents, terminals, scheduled work and Web Host. You can close or update the desktop during a turn. Reopening the desktop reconnects to the same daemon and restores the selected session, partial replies and pending approvals. A running turn keeps its runtime. New sessions use the runtime supplied by the updated desktop, and the daemon upgrades when idle.

For the first upgrade from v0.7.11 or an earlier desktop-only release, finish active work before installing. Those releases still own their agents in the desktop process. See the [daemon protocol](docs/protocol.md#desktop-and-daemon) for handoff and compatibility details.

## Agent tools

- Run `/compact` in an idle main session or Side Chat to summarize earlier context while keeping recent messages and the full chat history. Add a focus, for example `/compact Keep the API decisions and open bugs`.
- Open **Side Chat** or send `/btw /skill-name task` to use tools and enabled skills in a separate conversation that inherits the active main context and appends new main messages on each follow-up. Select **转为正式对话** when idle to keep its history and draft as an independent session.
- Search titles and messages from the left sidebar with `Ctrl/Cmd + Shift + F`. Switch to **项目目录** to filter the project tree.
- Use the list and topology toggle in **子 Agent** at the top right. Select a node to open its details.
- In the right panel, **Git** includes changes, branches and worktrees. **文件目录** includes file activity, **记忆** searches project and server notes, and **终端** includes background jobs. **定时任务** and **产物** have their own tabs.
- Open **浏览器** in the right panel to share a Playwright page with the current Agent. Install Chromium, Chrome or Edge on the session host, or set `MARISA_BROWSER_PATH` to its executable. The browser uses that host's network settings independently of Marisa's proxy. In SSH sessions it runs on the remote host.
- Configure **Agent 角色** and **IM 通道** in global settings. Keep a fixed session or let allowed contacts [choose projects, hosts and sessions from IM](docs/agent/plugins.md#在-im-里选择会话) and create sessions with `/new`.

The [feature guide](docs/agent/workbench.md) covers tool permissions, isolated worktrees, wake conditions, recurring schedules and interactive HTML previews. See the [comparison and verification matrix](docs/workbench-comparison.md) for design references and test coverage.

## Plugins and Agent documentation

In **设置 → 插件**, switch [Memory](docs/agent/plugins.md#内置-memory) and OpenViking on or off independently. Memory is on by default. Turning it off hides the **记忆** panel and removes the project `MEMORY.md` section and `memory_*` tools from local and SSH sessions. Existing notes stay on disk.

Enable [Experiments](docs/agent/plugins.md#内置-experiments) in **设置 → 插件** to open each project's **实验** board. Branch from a baseline, compare metrics, and record conclusions, machines and SwanLab links. Type `@` in chat or tasks to reference a run. Local and SSH agents can list, read, create and update experiments according to their role permissions.

Marisa ships with an [OpenViking plugin](docs/agent/plugins.md#内置-openviking). In **设置 → 插件 → OpenViking**, test the default local server at `http://127.0.0.1:1933/mcp` or save your server URL and user API key. Enabling the plugin also enables the bundled official Pi extension. It recalls context before model requests, sends new messages and tool activity from local sessions (including Side Chats) and SSH subagents to the configured service, and commits on compaction and session close. Marisa project memory stays separate.

SSH subagents inherit global and plugin MCP servers over the existing SSH channel. The desktop owns MCP transports and credentials. Native tools, including shell and filesystem operations, run on the SSH host.

Install a plugin under `~/.marisa/plugins/<id>/`, then enable it in **设置 → 插件**. Each package can provide Skills, MCP servers and IM channels. The [plugin guide](docs/agent/plugins.md) includes a two-file starter and a working MCP tool example.

Agents can call `marisa_docs` to read the manual shipped with the desktop app, including from an SSH session or a Side Chat. The same pages are available in the [Agent manual](docs/agent/index.md).

## Development

```bash
pnpm install
pnpm --filter @marisa/shared build
pnpm --filter @marisa/agent-runtime build
pnpm dev:tauri
```

## Testing

```bash
pnpm --filter @marisa/agent-runtime test
cd apps/desktop/src-tauri && cargo test
```

For the full browser test, run the following commands from the repository root after installing dependencies. Use a local Chromium by setting `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` or install it with Playwright. The test uses temporary directories, a loopback model, a local Git remote and an example IM adapter.

```bash
pnpm build:shared
pnpm build:runtime
pnpm build:desktop
pnpm exec playwright install chromium
cd apps/desktop/src-tauri
cargo test --locked --lib workbench_browser_smoke -- --ignored --nocapture
```
