# Marisa Cross-Layer Protocol Specification

This document is the canonical contract between:
1. **Desktop UI** (`apps/desktop/src`) ↔ **Tauri Rust Control Plane** (`apps/desktop/src-tauri`) via Tauri Commands & Events (`packages/shared/src/ipc.ts`).
2. **Tauri Rust Control Plane** (`apps/desktop/src-tauri`) ↔ **Pi Agent Runtime** (`packages/agent-runtime`, running both as Local Sidecar and as deployed Remote SSH `marisa-agent`) via bidirectional JSON-RPC 2.0 over stdio (`packages/shared/src/rpc.ts`).

---

## 1. JSON-RPC 2.0 Framing (Rust Core ↔ Agent Runtime)

- Transport: `stdin` / `stdout` of the child process (local Sidecar process or SSH Exec Channel running `~/.marisa/bin/marisa-agent --mode remote-agent`).
- Framing: Strict LF (`\n`) delimited JSON lines (NDJSON). Never split on Unicode U+2028/U+2029.
- Logging: Diagnostics/logs from `agent-runtime` MUST go strictly to `stderr` so `stdout` carries only valid JSON-RPC frames.
- Bidirectional: Both Rust Core and Agent Runtime may initiate JSON-RPC requests (`id` + `method` + `params`) and notifications (`method` + `params`, no `id`) over the same stdio stream. Use distinct ID prefixes (`host-*` from Rust, `rt-*` from Runtime) so request IDs never collide.

---

## 2. Remote SSH Proxy & Zero-Disk API Key Gateway

When Rust Core connects to an SSH server with `proxyEnabled: true`:
1. Rust opens an SSH `tcpip-forward` listener bound on remote `127.0.0.1:0` (ephemeral port `P_proxy`) routed to Rust's embedded HTTP/CONNECT forward proxy (which connects directly or chains to `upstreamProxyUrl` / system proxy).
2. Rust opens a second SSH `tcpip-forward` listener bound on remote `127.0.0.1:0` (ephemeral port `P_gateway`) routed to Rust's embedded **Local LLM Auth Gateway**, with a random per-connection 256-bit hex token `T_conn`.
3. Rust passes `RemoteProxyConfig` in `session.open`:
   - `httpProxyUrl`: `"http://127.0.0.1:<P_proxy>"`
   - `proxyBashEnabled`: boolean (if `true`, Agent Runtime injects `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` via `createBashTool` `spawnHook`).
   - `llmGatewayUrl`: `"http://127.0.0.1:<P_gateway>"`
   - `llmGatewayToken`: `"<T_conn>"`
4. In `remote-agent` mode:
   - Remote `marisa-agent` NEVER reads or stores real API keys on remote disk.
   - Using Pi's `before_provider_request` / custom fetch / provider baseUrl rewriting, outbound LLM provider requests are redirected to:
     `http://127.0.0.1:<P_gateway>/llm/<providerId>/<encodedTargetUrl>`
     with header `X-Marisa-Gateway-Token: <T_conn>`.
   - Rust's Local LLM Auth Gateway validates `X-Marisa-Gateway-Token`, strips it, looks up the real credential for `<providerId>` from local `~/.pi/agent/auth.json` or local environment variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, etc.), injects the proper provider auth header, and streams the upstream HTTP/SSE response back transparently!

---

## 3. Session Architecture & Delegation

- **Folder Session (`scope: "folder"`)**:
  - `nodeHost === "local"` -> opened on Local Sidecar with `cwd = folder.path`.
  - `nodeHost === "<sshServerId>"` -> opened on that server's deployed `marisa-agent` with `cwd = folder.path`.
  - Enabled Pi built-ins: `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`.
  - Enabled Marisa tools: `server_list`, `server_get`, `project_get`, `folder_list`, `folder_get`, `task_list`, `task_get`, `task_create`, `task_update`, `memory_list`, `memory_read`, `memory_write`, `memory_edit`.
- **Project Coordinator Session (`scope: "project"`)**:
  - Always opened on Local Sidecar (`cwd = null`).
  - Pi built-ins: disabled (`noTools: "builtin"`), because coordinator delegates concrete directory work to Folder Subagents.
  - Enabled Marisa tools: all read/task/memory tools PLUS `folder_delegate` and `folder_subsession_read`.
- **Folder Subagent Session (`scope: "subagent"`)**:
  - Created or resumed by Rust Core when Project Coordinator calls `host.subagent.delegate`.
  - Runs on the target folder's native host (Local Sidecar or Remote SSH `marisa-agent`), with `parentSessionId = coordinatorSessionId` and `rootSessionId = coordinatorSessionId`.
  - Streams all events (`text_delta`, `tool_start`, `tool_end`, `approval_required`) with both `sessionId` (the subagent's ID) and `rootSessionId` (the parent Project Session ID) so the Desktop UI renders live expandable subagent cards and bubbles approval prompts!

---

## 4. Approval Modes (`auto` | `smart` | `ask`)

Implemented inside Pi extension `tool_call` hook:
- Read-only tools (`read`, `grep`, `find`, `ls`, `server_*`, `project_*`, `folder_list`, `folder_get`, `task_list`, `task_get`, `memory_list`, `memory_read`, `folder_subsession_read`) ALWAYS execute without blocking.
- Mutating / shell tools (`bash`, `write`, `edit`):
  - `auto`: Allow immediately.
  - `ask`: Call `host.approval.request` -> UI displays ApprovalCard -> allow or block with user reason.
  - `smart` (Model Auto-Approve, Codex-style):
    1. Run a fast deterministic pre-check + lightweight LLM safety classifier (using configured `smartApprovalModel` or current session model with strict JSON `{ decision: "allow" | "escalate", reason: string }`).
    2. If `allow`: proceed silently.
    3. If `escalate` (or classifier fails/times out): call `host.approval.request` with `source: "smart_escalated"` and `riskSummary` so the user decides in UI!

---

## 5. Local Storage Layout (`~/.marisa/`)

- `~/.marisa/marisa.db`: SQLite database (WAL mode, foreign keys enabled).
- `~/.marisa/projects/<projectId>/memory/MEMORY.md` (+ topic `.md` files, strict relative path validation rejecting `..` or absolute paths).
- `~/.marisa/sessions/<sessionId>.jsonl`: Appended in real time via `event.jsonlAppend` notifications from Local Sidecar & Remote SSH Agents.
- `~/.marisa/cache/agents/marisa-agent-<os>-<arch>`: Cached standalone binaries pushed via SFTP to remote `~/.marisa/bin/marisa-agent`.
- `~/.marisa/settings.json`: AppSettings JSON.
