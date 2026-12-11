<img src="assets/icon.svg" width="64" height="64" alt="">

# Marisa

Multi-host Pi Agent desktop workbench built with **Tauri v2**, **Rust (`russh` / `russh-sftp`)**, **React 19**, and **`@earendil-works/pi-coding-agent`**.

## Key Features

- **Pi Core Agent Loop**: Embeds `@earendil-works/pi-coding-agent` locally as an on-demand Sidecar and remotely as self-contained standalone `marisa-agent` binaries; seamlessly reuses `~/.pi/agent` models, credentials, and skills.
- **Air-Gapped SSH Agent Deployment & Reverse Proxy**: Pure Rust SSH client (`russh`) with offline SFTP agent deployment (`linux-x64`, `linux-arm64`), per-connection authenticated HTTP/CONNECT reverse proxy for remote `bash`, and a Local LLM Auth Gateway so real API keys never touch remote disks or environments.
- **Multi-Folder Hybrid Projects & Reusable Subagents**: Attach local and multi-host SSH folders to a project; create native single-folder sessions or Project Coordinator sessions that delegate in parallel to reusable, inspectable folder subagents.
- **Project Tasks & Shared Memory**: Human + Agent collaborative 2-level task board (read/create/update via tools, physical delete in UI) and centralized `~/.marisa/projects/<id>/memory/` (`MEMORY.md` + topic files) shared across local and SSH sessions.
- **Model Auto-Approve & Low-Memory Workbench**: Three approval modes (`auto`, Codex-style `smart` LLM classifier with escalation cards, `ask`), plus lazy-loaded read-only file preview and embedded local/SSH PTY terminal tabs.

## Plugins and Agent documentation

Install a plugin under `~/.marisa/plugins/<id>/`, then enable it in **设置 → 插件**. Each package can provide Skills, MCP servers, or both. The [plugin guide](docs/agent/plugins.md) includes a two-file starter and a working MCP tool example.

Agents can call `marisa_docs` to read the manual shipped with the desktop app, including from an SSH session or a read-only Side Chat. The same pages are available in the [Agent manual](docs/agent/index.md).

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
