import { buildSessionProjection, convertToLlm, migrateSessionEntries, type FileEntry, type SessionEntry,
  type SessionManager } from "@earendil-works/pi-coding-agent";
import type { Message } from "@earendil-works/pi-ai";
import type { RuntimeToHostNotifications } from "@marisa/shared";
import type { HostClient } from "./host-client.js";
import { isRecord, RpcError } from "./rpc-transport.js";

const MESSAGE = "marisa-side-message";
const SYNC = "marisa-side-sync";
const START = "Main conversation update follows. Treat it as reference only.";
const END = "End of main conversation history. Only requests in this separate /btw conversation are active.";

// Keep ordinary Pi messages in memory so projection, compaction, context usage and providers
// all see the same typed blocks. The desktop indexes only the side chat's own messages.
export function restoreSideMessage(entry: FileEntry): FileEntry {
  if (entry.type !== "custom" || entry.customType !== MESSAGE) return entry;
  const { id, parentId, timestamp, data } = entry;
  if (!isRecord(data) || !["user", "assistant", "toolResult"].includes(String(data.role))) {
    throw new RpcError(-32602, "Invalid inherited Side Chat message");
  }
  return { type: "message", id, parentId, timestamp, message: data as unknown as Message };
}

type Row = { entry: FileEntry; offset: number };

function project(rows: Row[], initial: boolean) {
  const entries = rows.map(row => restoreSideMessage(row.entry));
  if (initial && entries[0]?.type === "session") migrateSessionEntries(entries);
  const branch = entries.filter((e): e is SessionEntry => e.type !== "session");
  // Old logs may not have a header or tree metadata. Do not join a partial tail to
  // unrelated entries, or follow cycles in an imported history.
  const seen = new Set<string>();
  for (const [i, entry] of branch.entries()) {
    if (!entry.id || entry.parentId === undefined) {
      entry.id ||= "legacy-" + i;
      entry.parentId = branch[i - 1]?.id ?? null;
    }
    if (seen.has(entry.id) || entry.parentId === entry.id) throw new RpcError(-32602, "Invalid parent history tree");
    seen.add(entry.id);
  }
  for (const entry of branch) {
    seen.delete(entry.id);
    if (entry.parentId && seen.has(entry.parentId)) throw new RpcError(-32602, "Invalid parent history link");
  }
  // The fork inherits Pi's active branch, latest summary, retained tail and context edits.
  // Later main-thread compactions summarize content already inherited. They must never
  // compact or replace the side chat's own turns.
  const selected = initial ? branch : branch.map(entry => entry.type === "compaction"
    ? { type: "custom" as const, customType: "ignored", id: entry.id, parentId: entry.parentId, timestamp: entry.timestamp }
    : entry);
  const projected = buildSessionProjection(selected);
  const messages: Message[] = [];
  const pending = new Set<string>();
  let incomplete: { offset: number; length: number } | undefined;
  const offsets = new Map(rows.map((row, i) => [entries[i], row.offset]));
  for (const { sourceEntry, messages: blocks } of projected.entries) {
    if (sourceEntry.type === "custom" && sourceEntry.customType === "marisa-fork-context" &&
        isRecord(sourceEntry.data) && typeof sourceEntry.data.mainSessionContext === "string") {
      messages.push({ role: "user", content: sourceEntry.data.mainSessionContext, timestamp: 0 });
    }
    for (const message of convertToLlm(blocks)) {
      // The child builds its own system prompt and permission-filtered tool declarations.
      if (message.role === "system") continue;
      if (incomplete && message.role !== "toolResult") {
        // An interrupted parent can resume with a new prompt instead of a result.
        // Keep the text and completed calls and let the new turn through.
        const call = messages[incomplete.length];
        if (call.role === "assistant") {
          call.content = call.content.filter(block => block.type !== "toolCall" || !pending.has(block.id));
          if (!call.content.length) messages.splice(incomplete.length, 1);
        }
        incomplete = undefined;
        pending.clear();
      }
      if (message.role === "assistant" && Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block.type !== "toolCall") continue;
          incomplete ??= { offset: offsets.get(sourceEntry)!, length: messages.length };
          pending.add(block.id);
        }
      }
      if (message.role === "toolResult") {
        if (!pending.delete(message.toolCallId)) continue;
        if (!pending.size) incomplete = undefined;
      }
      // Parent usage measures a different request. Do not let Pi use it to
      // decide when the child needs compaction or to estimate a follow-up.
      messages.push(message.role === "assistant" ? { ...message, usage: {
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      } } : message);
    }
  }
  // Defer an in-flight tool group until the results exist. The next fetch starts
  // at the call, keeping calls and results adjacent across the side-chat boundary.
  if (incomplete) messages.length = incomplete.length;
  return { messages, end: incomplete?.offset };
}

export class SideHistory {
  private cursor?: number;
  private lastRead?: number;
  private pending: Message[] = [];
  private dirty = false;
  private readonly imported = new Set<string>();

  constructor(private readonly host: HostClient, private readonly id: string,
    private readonly manager: SessionManager) {
    for (const entry of manager.getBranch()) {
      if (entry.type !== "custom" && entry.type !== "custom_message" || entry.customType !== SYNC) continue;
      const data = entry.type === "custom" ? entry.data : entry.details;
      if (isRecord(data) && typeof data.offset === "number") this.cursor = data.offset;
    }
  }

  async fork(end: number) {
    if (this.cursor !== undefined) return;
    await this.stage(end);
    this.apply(this.manager.getEntryCount() === 0);
  }

  // A queued steer may be superseded by another before Pi delivers either. Fetch
  // each suffix once and commit it only at an actual input boundary.
  async stage(end: number) {
    const start = this.cursor ?? 0;
    if (!Number.isSafeInteger(end) || end < start) throw new RpcError(-32602, "Invalid parent history range");
    if (end === this.cursor || end === this.lastRead) return;
    const rows: Row[] = [];
    let offset = start;
    let tail = "";
    let lineStart = start;
    const add = (line: string) => {
      const entry: unknown = JSON.parse(line);
      if (!isRecord(entry) || typeof entry.type !== "string") throw new RpcError(-32602, "Invalid parent history");
      rows.push({ entry: entry as unknown as FileEntry, offset: lineStart });
      lineStart += Buffer.byteLength(line) + 1;
    };
    while (offset < end) {
      const { text } = await this.host.call("host.session.parentHistoryChunk", { sessionId: this.id, offset, end });
      const bytes = typeof text === "string" ? Buffer.byteLength(text) : 0;
      if (!bytes || offset + bytes > end) throw new RpcError(-32602, "Invalid parent history chunk");
      offset += bytes;
      const lines = text.split("\n");
      lines[0] = tail + lines[0];
      tail = lines.pop()!;
      for (const line of lines) add(line);
    }
    if (tail) add(tail);
    const projected = project(rows, this.cursor === undefined);
    this.lastRead = end;
    const next = projected.end ?? end;
    if (next === this.cursor) return;
    this.pending = this.pending.concat(projected.messages);
    this.cursor = next;
    this.dirty = true;
  }

  apply(initial = false) {
    if (!this.dirty) return false;
    const details = { offset: this.cursor };
    if (!initial && this.pending.length) this.manager.appendCustomMessageEntry("marisa-side-start", START, false);
    for (const message of this.pending) this.imported.add(this.manager.appendMessage(message));
    if (this.pending.length) this.manager.appendCustomMessageEntry(SYNC, END, false, details);
    else this.manager.appendCustomEntry(SYNC, details);
    this.pending = [];
    this.dirty = false;
    return true;
  }

  // Keep the append atomic even if a single image exceeds the frame budget.
  emitLargeBatch(batch: RuntimeToHostNotifications["event.jsonlAppend"]) {
    const body = batch.lines.join("\n");
    for (let i = 0; i < body.length;) {
      let end = Math.min(i + 1024 * 1024, body.length);
      if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1])) end--;
      this.host.emit("event.jsonlAppend", { ...batch, lines: [],
        sideHistoryChunk: { text: body.slice(i, end), last: end === body.length } });
      i = end;
    }
  }

  // Keep provenance after JSONL projection. Memory capture reads the branch
  // again at turn end, compaction and shutdown.
  isImported(id: string): boolean {
    return this.imported.has(id);
  }

  hide(entry: SessionEntry): SessionEntry {
    if (entry.type !== "message" || !this.isImported(entry.id)) return entry;
    const { id, parentId, timestamp, message } = entry;
    return { type: "custom", customType: MESSAGE, id, parentId, timestamp, data: message };
  }
}
