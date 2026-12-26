# Marisa Cross-Layer Protocol Specification

## Desktop and daemon

The React UI calls the native desktop through Tauri commands and events defined in `packages/shared/src/ipc.ts`. The native shell handles installation, system notifications and opening external URLs. It forwards work to the per-user Rust daemon. The daemon owns the database, Web Host, scheduler, pending decisions, terminals, SSH connections and Pi peers. The same executable runs in headless mode with `--marisa-daemon`.

The shell stages the executable and packaged agents together under `~/.marisa/daemon/versions/<id>/`. Each desktop holds a shared lease on its copy. Only the holder of `owner.lock` opens the core. On startup it removes unused copies under the staging lock before accepting clients. A desktop exit closes its IPC sockets and leaves the daemon running.

### Local IPC version 1

- The daemon publishes an ephemeral loopback port, protocol version and per-launch secret in the private `daemon/endpoint.json`. Both peers authenticate a fresh challenge with HMAC-SHA256. The secret stays in native code. This channel is independent of Web Host and its browser credentials.
- Requests are UTF-8 JSON with a four-byte big-endian length prefix. A socket serves one command or one subscription. The daemon acknowledges admission before reading a request. The client retries connection setup only and never repeats a submitted command.
- The initial `Attach` selects the staged release. A `Subscribe` begins with `marisa://daemon-sync` and then delivers events in publication order. Reconnecting clients reload persisted sessions, approvals and questions. The snapshot contains partial assistant text and thinking. Desktop terminals reattach by ID with a sequence number and up to 256 KiB of recent output.
- A new release routes new sessions to its local or SSH runtime. Busy sessions retain their existing peer generation for input, approvals, callbacks and cancellation. Once idle they can reopen from history on the new runtime. The daemon defers its own replacement during requests, active sessions, pending decisions, background work, open terminals and active IM connections. The successor waits for the owner lock before starting services.
- Keep the desktop command and runtime contracts backward compatible while a previous daemon can serve new windows. A protocol mismatch rejects attachment and leaves the running service intact.

## 1. JSON-RPC 2.0 Framing (Rust Core ↔ Agent Runtime)

- Transport: `stdin` / `stdout` of the child process (local Sidecar process or SSH Exec Channel running `~/.marisa/bin/marisa-agent-<id> --mode remote-agent` for a packaged release).
- Framing: Strict LF (`\n`) delimited JSON lines (NDJSON). Never split on Unicode U+2028/U+2029.
- A frame from the host to the runtime may contain up to 16 MiB of serialized UTF-8 JSON, excluding the LF. The host rejects an oversized request before enqueueing it and answers an oversized callback result with a JSON-RPC error carrying the original ID. The host accepts up to 32 MiB in the reverse direction.
- Logging: Diagnostics/logs from `agent-runtime` MUST go strictly to `stderr` so `stdout` carries only valid JSON-RPC frames.
- Bidirectional: Both Rust Core and Agent Runtime may initiate JSON-RPC requests (`id` + `method` + `params`) and notifications (`method` + `params`, no `id`) over the same stdio stream. Use distinct ID prefixes (`host-*` from Rust, `rt-*` from Runtime) so request IDs never collide.

---

## 2. Remote SSH Proxy & Zero-Disk API Key Gateway

When Rust Core connects to an SSH server with `proxyEnabled: true`:
1. Rust opens an SSH `tcpip-forward` listener bound on remote `127.0.0.1:0` (ephemeral port `P_proxy`) routed to Rust's embedded HTTP/CONNECT forward proxy (which connects directly or chains to `upstreamProxyUrl` / system proxy).
2. Rust opens a second SSH `tcpip-forward` listener bound on remote `127.0.0.1:0` (ephemeral port `P_gateway`) routed to Rust's embedded **Local LLM Auth Gateway**, with a random per-connection 256-bit hex token `T_conn`.
3. Rust passes `RemoteProxyConfig` in `session.open`:
   - `httpProxyUrl` uses the authenticated forward URL when Bash proxying is enabled and is `null` otherwise.
   - `proxyBashEnabled`: boolean (if `true`, Agent Runtime injects `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` via `createBashTool` `spawnHook`).
   - `fetchProxyUrl` is `"http://marisa:<T_forward>@127.0.0.1:<P_proxy>"`. Local sidecar sessions also receive an authenticated loopback URL, including in direct mode. The desktop forwarder applies `proxyNoProxy` and selects the direct, system or custom upstream route.
     - For `web_search` and streamable-HTTP MCP, Bun passes this URL to `fetch` and Node installs an undici dispatcher.
     - The built-in browser skips loopback destinations. It passes the proxy server and decoded credentials to Playwright separately. The Chromium patch restricts credentials to proxy authentication challenges from this forwarder (407). Website login challenges (401) are cancelled.
   - `llmGatewayUrl`: `"http://127.0.0.1:<P_gateway>"`
   - `llmGatewayToken`: `"<T_conn>"`
4. In `remote-agent` mode:
   - Remote `marisa-agent` NEVER reads or stores real API keys on remote disk.
   - Using Pi's `before_provider_request` / custom fetch / provider baseUrl rewriting, outbound LLM provider requests are redirected to:
     `http://127.0.0.1:<P_gateway>/llm/<providerId>/<encodedTargetUrl>`
     with header `X-Marisa-Gateway-Token: <T_conn>`.
   - Rust's Local LLM Auth Gateway validates `X-Marisa-Gateway-Token`, strips it, looks up the real credential for `<providerId>` from local `~/.pi/agent/auth.json` or local environment variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, etc.), injects the proper provider auth header, and streams the upstream HTTP/SSE response back transparently!

---

## 3. Sessions and agent tools

The desktop requires local and SSH agents to advertise `agentTools: true`, `teamMail: true`, `sideChatTools: true`, `sideChatHistory: true`, `turnIds: true`, `approvalRecheck: true`, `memoryPlugin: true`, `desktopMcp: true` and `historyChunks: true` in `runtime.ping`. The local sidecar must also advertise `codexLogin: true` and `serverBash: true`. After a startup or handshake failure, the desktop closes the failed candidate and tries the next available binary. For SSH it deploys the next `marisa-agent-<os>-<arch>` candidate over SFTP. Setting `MARISA_AGENT_BINARY` selects a single local executable.

`session.open` carries exactly one history source. The desktop sends `initialJsonlLines` for snapshots up to 2 MiB. For larger histories it sends `initialJsonlBytes`, the UTF-8 byte count of the same immutable snapshot used for the binding digest. Only the bound runtime can call `host.session.historyChunk({ sessionId, offset })` during that open. Starting at byte offset zero, the runtime advances by the UTF-8 length of each returned `{ text }` until it reaches the declared size. Each chunk contains up to 2 MiB and ends at a UTF-8 character boundary. A JSONL entry can span multiple chunks. The runtime validates the complete history before creating the Pi session.

A Side Chat opens with `session.sessionKind = "side_chat"` and the same tools, skill sources and role checks as its parent scope. The runtime rejects legacy `readOnly: true` requests. The Side Chat owns its history and agent team. Approval policy includes the parent and host minimums. Promotion closes its runtime binding, preserves the session ID and JSONL history, and clears the parent link. Subsequent turns open as a standard session.

On `session.open`, `session.prompt` and non-queued `session.teamMessage`, `parentHistoryBytes` bounds the parent JSONL snapshot. The runtime reads from its last cursor via `host.session.parentHistoryChunk({ sessionId, offset, end })`. The desktop verifies the requesting peer and resolves the parent from the bound Side Chat. The initial fork uses Pi's current branch, compaction summary, retained messages and context edits. Later turns append only new messages, keeping tools and the system prompt stable. Unfinished tool groups wait for their results.

In the Side Chat JSONL, `marisa-side-message` entries store typed messages outside the visible conversation and its usage index. `marisa-side-sync` records the committed byte offset. Large batches use ordered `event.jsonlAppend.sideHistoryChunk` frames with a shared batch ID and commit on the final fragment. Reopening, promoting and forking restore those messages at their original positions. Pre-upgrade replies use the saved text snapshot or timestamp cutoff when forked.

For `/compact`, the desktop acquires an exclusive session lock and checks `manualCompaction: true` in `runtime.ping`. It calls `session.compact` with the session ID, current model settings and optional `customInstructions`. The runtime acknowledges admission with `{ accepted: true }`. Pi persists a successful summary through `event.jsonlAppend` and refreshes context usage. An idle `status_changed` event with an outcome and no `turnId` releases the lock. `session.abort` cancels an in-flight summary.

Host RPC callbacks authenticate the runtime peer by its connection generation. Sessions sharing a runtime process share that trust boundary. The host uses `owned(gen, sessionId)` and `input_turn(gen, sessionId, turnId)` to bind execution to the active turn of a session hosted on that peer.

Each Pi `agent_start` allocates a strictly increasing numeric `turnId` within its runtime process. The runtime includes it in the running and settled `status_changed` payloads and alongside `request` in `host.question.request` and `host.approval.request`. The host accepts these callbacks only for the active turn of the bound session and peer. Opening and closing an idle session can emit status without a turn ID.

Project sessions run on the local sidecar. Folder and subagent sessions run in the selected folder on its local or SSH host, with Pi file and shell tools. All three scopes have access to project, folder, server, task and session tools. The built-in Memory and Experiments plugins add their respective tools to all three scopes.

| Tool | Protocol and persistence |
| --- | --- |
| `marisa_docs` | Calls `host.docs.read({ projectId, topic? })` for a bundled manual page. The default is `index`; other topics are `workbench`, `configuration`, `plugins`, `skills`, and `mcp`. Side Chats follow the same role restrictions. |
| `ask_user_question` | Sends 1–4 questions with 2–4 choices each to `host.question.request`. The host supplies ancestry and display metadata, sets `waiting_input`, and emits `question_required` and `marisa://question-required`. Desktop restores pending requests with `list_pending_questions` and submits `respond_question({ response })`. `question_resolved` carries answers, cancellation, optional global note and unanswered indexes. Abort, pause, close, settle and disconnect release pending requests. |
| `todo` | Manages a session-local list using `create`, `update`, `list`, `get`, `delete` and `clear`. Mutations append a `rpiv-todo-state` custom JSONL entry and emit `todo_updated` with `tasks`, `nextId` and `action`. Replay and `get_session_todos({ sessionId })` prefer the latest valid custom snapshot, falling back to the latest valid todo result. |
| `server_bash` | Available only to Project Coordinators and local folder or subagent sessions on the trusted desktop sidecar. Runs a foreground or background shell command directly on a project server or in a project folder. The optional `servers` array in the `session.open` context lists project-visible SSH servers. |
| `session_list` | Read-only tool calling `host.session.list`. Lists sessions within the current project (both project-level and folder-level), with optional filtering by `folderIdOrAlias`, `currentFolderOnly`, `scope`, `includeSubagents`, `includeSideChats`, `query`, and `limit` (default 50, max 200). The `query` filter includes message bodies. Returns session metadata, `folderAlias`, `isCurrent`, `messageCount`, and a truncated `latestSummary`. |
| `session_read` | Read-only tool calling `host.session.read`. Reads a same-project session's metadata, `folderAlias`, `linkedTask`, `todos`, and paginated conversation context (`from`: `end`/`start`, `offset`, `maxMessages`, `maxChars`, `includeToolCalls`, `includeThinking`). Compacts wire prompt wrappers and enforces same-project isolation. |
| `subagent` | Calls `host.subagent.{create,read,pause,resume,steer,list,members,message,subscribe,subscriptions,unsubscribe,emit}`. The host binds the caller to its peer. Management actions operate on descendants. Members lists the current team tree. Message addresses another member by session ID, `parent` or `root`. Create accepts a folder ID or alias, an optional `roleName` and `isolation: "worktree"`. Folder and subagent callers default to their own folder, and project callers supply a folder. The maximum depth is three below a root. |
| `schedule_task` | `host.schedule.{create,list,pause,resume,cancel}` manages self-messages. Use `runAt` or `delaySeconds` with optional `intervalSeconds`, or `cron` alone. SQLite stores `pending`, `paused`, `delivered` and `cancelled` rows. Each due tick enqueues one scheduled mailbox message and updates the next deadline or completion in one transaction. |
| `experiment_list`, `experiment_get` | Call `host.experiment.list` and `host.experiment.get` with the current `projectId`. Get accepts `experimentIdOrKey` and returns `{ experiment: null }` for a missing record. |
| `experiment_create`, `experiment_update` | Call `host.experiment.create` and `host.experiment.update` with the calling session and project IDs. Update sends `experimentIdOrKey` and a partial `patch`. A null `parentId` detaches the experiment. Passing `metrics` replaces the map. |
| `memory_search` | `host.memory.search` searches file names and Markdown contents. `serverId` selects a server linked to the project and is also accepted by list, read, write and edit. |
| `web_fetch` | `host.web.fetch` fetches public textual HTTP(S) responses through the desktop network policy. The runtime extracts the title and page text. |
| `browser` | The guarded agent tool shares a page with the panel. Tool clicks use viewport pixels, while `session.browser` pointer events use fractions of the frame. Only the tool accepts page JavaScript and file uploads. The latter also require the role's `read` permission. See the [browser actions](agent/workbench.md#网页和图片). |
| `background` | `host.background` tracks a session's detached commands and tool calls. `session.backgroundStop` aborts a runtime-owned job. Rust observes host command output directly. Pattern and exit wakes use the mailbox. |
| `artifact` | `host.artifact` lists, reads, versions or deletes project deliverables. Updates and deletes check the latest version inside the transaction. |
| `im_send` | `host.im.send` checks that the recipient is allowed and the calling root session is the fixed target or that contact’s current selection. The host handles navigation commands before mailbox delivery. See [IM protocol](agent/plugins.md). |

Desktop and Web Host expose `im_channels`. The `start` action requires a channel and an allowlist of senders. Mode `fixed` (default) requires `projectId` and `sessionId`, `project` requires only `projectId`, and `global` takes neither. An unfiltered `list` returns all channels and their per-contact `routes`. The adapter continues to use protocol v1.

See the [workbench manual](agent/workbench.md) and [typed workbench inputs](../packages/shared/src/workbench.ts) for parameters and limits. `runtime.ping` advertises `roles` and `images`. The desktop resolves role files before opening a session. Role restrictions apply before tool registration and during tool-call dispatch. Session metadata stores the effective role. `session.prompt` carries optional `images` with `type`, `mimeType` and Base64 `data`. Native file tools emit `event.fileWrite`. The host keeps these notifications and manual editor saves in the same bounded log as optional local filesystem events.

Both local and SSH runtimes advertise `marisaDocs: true`. The local sidecar additionally requires `pluginMcp: true` and `openVikingMemory: true`. Desktop discovers enabled packages in its user plugin directory. Their skills are part of local `session.open.skillsConfig`; local sessions also receive `mcpConfig.pluginSources` with each package's absolute `baseDir` and validated `mcpServers`. The runtime reads the user MCP file first and resolves package stdio working directories against their package base. Desktop and Web Host expose `get_plugins` and `set_plugin_enabled({ id, enabled })`. Directory plugin changes invalidate local Skills and MCP snapshots and SSH subagent MCP snapshots.

For SSH subagents the desktop calls `runtime.openMcp` on the local sidecar. Only public server metadata and the built-in memory flag travel in `session.open.desktopMcp`. The remote runtime handles tool selection, approval, execution and output conversion. Its MCP transport uses `host.mcp` callbacks. The host validates the binding generation and project and supplies the lease for `runtime.requestMcp`. The sidecar owns stdio processes, HTTP connections, credentials and OpenViking memory hooks. Dropping the binding releases the lease via `runtime.closeMcp`. SSH folder roots and Side Chats keep their previous tool sets.

`builtin:memory` defaults to enabled, including for existing `plugin-settings.json` files without `memoryEnabled`. When enabled, `session.open.context.memoryIndexContent` contains the project index or an empty string. When disabled, the desktop omits the field, the runtime omits the entire `MEMORY.md` prompt section and all five `memory_*` tools, and the host rejects `host.memory.*` calls. `list_memory_files` returns `null` while disabled. Toggling Memory emits a `memory` state change and refreshes local and SSH bindings once idle. OpenViking has its own switch.

`builtin:experiments` defaults to disabled. Enabling it requires local and SSH agents to advertise `experimentsPlugin: true` in `runtime.ping`. When `session.open.context.experimentsEnabled` is true, the runtime registers the four experiment tools according to role permissions. Desktop and Web Host expose `list_experiments`, `create_experiment`, `update_experiment` and `delete_experiment`. Plugin changes and writes emit a state change with scope `experiments`. Disabling the plugin preserves the records, makes `list_experiments` return `null` and blocks `host.experiment.*` calls.

The desktop sets `builtinId: "builtin:openviking"` only on its built-in OpenViking source. When that source wins namespace resolution, the local runtime uses its HTTP server and credentials for both MCP tools and the official Pi memory extension. A global MCP server or package with the same name gets only tools. The extension uses the REST API under the same base path, captures new branch entries and commits before compaction and during `session_shutdown`.

The host rejects `host.server.bashTarget`, `host.server.bash` and `server_bash` approval requests from SSH peers for every target. Remote sessions use their native Pi `bash` on their own host. On Windows, the local `bash` tool and `server_bash` calls targeting a local folder run PowerShell commands. Both prefer PowerShell 7 (`pwsh.exe`) and fall back to Windows PowerShell (`powershell.exe`).

`host.server.bashTarget` takes `projectId`, `sessionId`, a server ID/name or folder ID/alias, and optional `cwd`. Both selectors may be supplied if they identify the same host. Local execution requires a local project folder. Relative directories require a folder. The default directory is the selected folder, the SSH user's home, or the sole local project folder (otherwise the local user's home). The response identifies `nodeHost`, `serverName`, `folderAlias`, `cwd`, `targetFingerprint` and `effectiveApprovalMode`.

`host.server.bash` takes the same target, a `command`, `turnId`, a non-empty `toolCallId`, `expectedTargetFingerprint`, `evaluatedApprovalMode`, `approvedByUser` and optional `timeoutSec` (1–300, default 60). It returns the resolved location, `exitCode` (null if unavailable), the last 64 KiB of combined stdout and stderr in `output`, `truncated`, `timedOut`, and `durationMs`. Aborting or settling the session cancels active commands. The deadline covers SSH setup and command execution. A connected agent shares its SSH transport. A cold target opens a temporary SSH connection and, when configured, a Bash HTTP proxy forward. Both paths use a dedicated exec channel. Cancellation sends TERM and waits for channel closure. An unconfirmed close retires the shared transport.

Create and resume accept optional `model` and `thinkingLevel`. By default both return the reserved session, its ID, folder alias and `starting` status before runtime startup. The parent receives subsequent updates and completion on its stream. With `wait: true` they also return the final status, summary, error flag and pause flag. A new runtime `running` turn ID starts a fresh attempt. The final attempt supplies the summary or error. Read returns recent messages (default 20, maximum 1000) and the child's todos. List returns descendant records with absolute depth and the latest assistant summary when available.

Background turns send their final assistant text or error to the direct parent. A synchronous caller receives its result in the tool response. Peer messages and automatic reports enter the recipient's SQLite mailbox with a stable message ID and host-attributed sender. `session.teamMessage` steers a running recipient or starts a turn for an idle recipient. Pi records the envelope as a `marisa-team-message` custom message. The host acknowledges persisted messages and recovers pending mail on startup. Paused recipients receive queued mail when resumed. Aborting a tree clears its pending inboxes.

Project hooks use the same mailbox. Use `session_list` with `includeSubagents: true` to find another session ID, including an agent under a different root in this project. Run the following calls on the subscriber and source respectively.

```json
{"action":"subscribe","source":"<session-id>","events":["custom.ready","failed"],"prompt":"Check the build logs"}
```

```json
{"action":"emit","event":"custom.ready","prompt":"Build artifacts are ready"}
```

The host publishes `started`, `completed`, `failed` and `aborted` for runtime turns. Lifecycle messages carry the event and optional status detail. Use `session_read` for the result. Only the source may emit its own `custom.<name>` events. A hook envelope contains the source ID and title, subscription ID, event, subscriber reminder and event text. Direct messages retain their team boundary.

The first matching event consumes the subscription atomically with mailbox insertion. Set `once: false` for recurring delivery. The host rejects recurring cycles including automatic child-to-parent reports. Repeating an identical registration returns the existing subscription. Use `subscriptions` to list your hooks and `unsubscribe` with `subscriptionId` to cancel future deliveries. Archived or closed endpoints skip events. Deleting either session removes the subscription.

The host emits `subagent_spawned`, `subagent_updated` and `subagent_completed` on the direct parent's stream. Every stream event carries its originating `sessionId` and top-level `rootSessionId`. Approvals, questions and token usage also use this root. Desktop can call `pause_subagent`, `resume_subagent` and `steer_subagent` with `sessionId`. Pause retains JSONL history, resume starts a new turn, and `session.steer` and `session.followUp` synchronously queue literal input on the active Pi turn. Both RPCs return `{ accepted: false }` after the queue closes. The desktop reports a resume error for late queued input. Fresh subagent prompts use the monitored resume lifecycle. Aborting or deleting a parent covers its full subtree.

The desktop commands `delete_project`, `remove_folder`, and `delete_session` return `{ deleted, deletedSessionIds }`. The array contains each removed session once, including descendants in other folders. Folder and project teardown block new sessions targeting that container until deletion finishes. The host closes the affected runtime sessions before committing the SQLite cascade. History and project memory cleanup is best effort after commit.

After a cancelled or timed-out `session.open`, the host orders the next open of the same session behind `session.close`. A close received during creation waits for the runtime to dispose the pending session. An unconfirmed close retires the runtime peer.

Session statuses are `idle`, `starting`, `running`, `waiting_approval`, `waiting_input`, `paused`, `error` and `closed`. Both waiting states count as active work. Paused sessions are settled. The UI displays a session as running while any subagent descendant has active work. Composer input and turn admission use the session’s own status. Object-valued tool `details` are available on live `tool_end` events and replayed `ChatToolCallView` records.

---

## 4. Approval Modes (`auto` | `smart` | `ask`)

For `server_bash`, the effective mode is the stricter of the session policy and the target server's approval floor. Rust resolves the target for the approval card and resolves it again before execution. An endpoint, credential, folder or authorizing membership change invalidates the prepared target. Routine SSH status changes preserve the fingerprint. A session policy change triggers fresh evaluation of automated decisions. Explicit human approval remains valid for the same target and command. Ask and human-escalated smart decisions require a single-use receipt bound to the active session turn, tool call, host, working directory, target fingerprint and exact command. Settling or cancelling a session clears its receipts.

Implemented inside Pi extension `tool_call` hook:
- Read-only tools (`read`, `grep`, `find`, `ls`, `server_list`, `server_get`, `project_*`, `folder_list`, `folder_get`, `session_list`, `session_read`, `task_list`, `task_get`, `experiment_list`, `experiment_get`, `memory_list`, `memory_read`) ALWAYS execute without blocking.
- Mutating / shell tools (`bash`, `server_bash`, `write`, `edit`):
  - `auto`: Allow immediately.
  - `ask`: Call `host.approval.request` -> UI displays ApprovalCard -> allow or block with user reason.
  - `smart` (Model Auto-Approve, Codex-style):
    1. Run a fast deterministic pre-check + lightweight LLM safety classifier (using configured `smartApprovalModel` or current session model with strict JSON `{ decision: "allow" | "escalate", reason: string }`).
    2. If `allow`: proceed silently.
    3. If `escalate` (or classifier fails/times out): call `host.approval.request` with `source: "smart_escalated"` and `riskSummary` so the user decides in UI!

A running session applies approval mode changes to new calls, active classifiers and outstanding approval requests. Switching to `auto` resolves pending cards and allows the tools to proceed. Switching to `ask` interrupts smart classification and keeps pending cards available for a human decision. Switching to `smart` re-evaluates pending `ask_mode` requests and preserves existing `smart_escalated` cards. Changing the global `smartApprovalModel` restarts active classifiers with the newly selected model. Before starting a prepared tool in a parallel batch, the runtime checks for a policy or classifier change. A host reply with `approvedByUser: true` preserves explicit consent for that call. Tool executions that already began continue.

The desktop dispatches tighter policies to the entire subtree concurrently. Relaxations proceed from parent to children after each parent acknowledges its update. Each session retains its own requested minimum separately from its effective mode. The desktop requires human approval while a binding’s policy is unconfirmed and closes a running session if it cannot confirm a stricter policy. The desktop persists a relaxation before sending it to the runtime. An explicit rejection restores the previous configuration. If the acknowledgement is lost, the desktop keeps the committed configuration, closes the session and stops propagation to its descendants. An unconfirmed close retires the peer. If persistence fails after the runtime acknowledges a tighter or same-level configuration, the desktop also closes the session. Each child checks the effective mode of its ancestor chain at prompt admission, subject to the SSH server's minimum strictness (`auto < smart < ask`).

Local and SSH agents must advertise `approvalRecheck: true` in `runtime.ping`. This capability covers pending `ask` to `smart` rechecks and policy revalidation immediately before each prepared tool starts in a parallel batch. For an eligible pending request the host emits `approval_resolved` to close the card and replies with `{ requestId, approved: false, recheck: true }`. A matching runtime retries the same tool under the current policy, using a fresh request ID if another card is needed. Only the host can initiate a recheck. Agents missing this capability trigger the candidate fallback described in section 3.

---

## 5. Local Storage Layout (`~/.marisa/`)

- `~/.marisa/marisa.db`: SQLite database (WAL mode, foreign keys enabled).
- `~/.marisa/projects/<projectId>/memory/MEMORY.md` (+ topic `.md` files, strict relative path validation rejecting `..` or absolute paths).
- `~/.marisa/sessions/<sessionId>.jsonl`: Appended in real time via `event.jsonlAppend` notifications from Local Sidecar & Remote SSH Agents.
- `~/.marisa/cache/agents/marisa-agent-<os>-<arch>`: Fallback binaries for targets without a staged runtime. SSH uses `~/.marisa/bin/marisa-agent` for these targets.
- `~/.marisa/settings.json`: AppSettings JSON.
