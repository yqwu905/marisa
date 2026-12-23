import type { Readable, Writable } from "node:stream";
import type { JsonRpcMessage } from "@marisa/shared";

export class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
  }
}

export type RpcId = string | number;
export type Handler = (params: unknown) => unknown;
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class RpcTransport {
  private buffer = "";
  private bufferedBytes = 0;
  private sequence = 0;
  private closed = false;
  private handlers = new Map<string, Handler>();
  private pending = new Map<RpcId, {
    resolve(value: unknown): void;
    reject(error: Error): void;
  }>();
  private end!: () => void;
  readonly disconnected = new Promise<void>(resolve => { this.end = resolve; });

  constructor(private input: Readable, private output: Writable, private options: {
    maxFrameBytes?: number; callbackTimeoutMs?: number;
  } = {}) {
    // Node's streaming UTF-8 decoder preserves multibyte characters across chunks.
    input.setEncoding("utf8");
    input.on("data", this.consume);
    input.once("end", this.close);
    input.once("close", this.close);
    input.on("error", this.close);
    output.on("error", this.close);
    output.once("close", this.close);
    output.once("finish", this.close);
    if (output.destroyed || output.writableEnded) this.close();
  }

  on(method: string, handler: Handler) {
    this.handlers.set(method, handler);
  }

  request<T>(method: string, params: unknown, signal?: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new Error("RPC disconnected"));
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = "rt-" + ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const cancel = () => settle(() => reject(signal?.reason));
      const settle = (finish: () => void) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        this.pending.delete(id);
        finish();
      };
      signal?.addEventListener("abort", cancel, { once: true });
      this.pending.set(id, {
        resolve: value => settle(() => resolve(value as T)),
        reject: error => settle(() => reject(error)),
      });
      if (![
        "host.approval.request",
        "host.question.request",
        "host.subagent.create",
        "host.subagent.resume",
        "host.server.bash",
        "host.mcp.listTools",
        "host.mcp.callTool",
        "host.mcp.listResources",
        "host.mcp.listResourceTemplates",
        "host.mcp.readResource",
      ].includes(method)) {
        timer = setTimeout(() => settle(() => reject(new Error("Host callback timed out: " + method))),
          this.options.callbackTimeoutMs ?? 30_000);
      }
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        settle(() => reject(error));
      }
    });
  }

  notify(method: string, params: unknown) {
    this.send({ jsonrpc: "2.0", method, params });
  }

  close = () => {
    if (this.closed) return;
    this.closed = true;
    this.input.off("data", this.consume);
    this.input.pause();
    this.buffer = "";
    this.bufferedBytes = 0;
    for (const item of this.pending.values()) item.reject(new Error("RPC disconnected"));
    this.pending.clear();
    this.end();
  };

  private send(message: JsonRpcMessage) {
    // A stdin half-close can still receive final history and replies on stdout.
    if (!this.output.destroyed && !this.output.writableEnded) this.output.write(JSON.stringify(message) + "\n");
  }

  private fail(id: RpcId | null, code: number, message: string, data?: unknown) {
    this.send({ jsonrpc: "2.0", id, error: { code, message, data } });
  }

  private consume = (chunk: string) => {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      const part = chunk.slice(start, newline === -1 ? chunk.length : newline);
      this.bufferedBytes += Buffer.byteLength(part);
      if (this.bufferedBytes > (this.options.maxFrameBytes ?? 16 * 1024 * 1024)) {
        this.close();
        this.fail(null, -32600, "RPC frame exceeds size limit");
        return;
      }
      this.buffer += part;
      if (newline === -1) return;
      const line = this.buffer;
      this.buffer = "";
      this.bufferedBytes = 0;
      void this.dispatch(line).catch(error => console.error(error));
      start = newline + 1;
    }
  };

  private async dispatch(line: string) {
    let frame: unknown;
    try { frame = JSON.parse(line); }
    catch { this.fail(null, -32700, "Parse error"); return; }
    if (!isRecord(frame)) {
      this.fail(null, -32600, "Invalid request");
      return;
    }
    const id = frame.id;
    const validId = typeof id === "string" || typeof id === "number";
    const pending = validId ? this.pending.get(id) : undefined;
    if (frame.jsonrpc !== "2.0" || ("method" in frame && ("result" in frame || "error" in frame))) {
      if (pending) pending.reject(new RpcError(-32600, "Invalid RPC response envelope"));
      else this.fail(validId ? id : null, -32600, "Invalid request");
      return;
    }
    if ("method" in frame) {
      if (typeof frame.method !== "string" || ("id" in frame && !validId)) {
        this.fail(validId ? id : null, -32600, "Invalid request");
        return;
      }
      try {
        const handler = this.handlers.get(frame.method);
        if (!handler) throw new RpcError(-32601, "Method not found: " + frame.method);
        if ("params" in frame && !isRecord(frame.params) && !Array.isArray(frame.params)) {
          throw new RpcError(-32602, "Invalid params");
        }
        const result = await handler(frame.params ?? {});
        if (validId) this.send({ jsonrpc: "2.0", id, result: result ?? null });
      } catch (error) {
        if (validId) this.fail(id, error instanceof RpcError ? error.code : -32603,
          error instanceof Error ? error.message : String(error), error instanceof RpcError ? error.data : undefined);
      }
      return;
    }
    if (("result" in frame) === ("error" in frame)) {
      if (pending) pending.reject(new RpcError(-32600, "Invalid RPC response envelope"));
      else if (!("result" in frame)) this.fail(validId ? id : null, -32600, "Invalid request");
      return;
    }
    if (!pending) return;
    if ("error" in frame) {
      const error = frame.error;
      if (!isRecord(error) || typeof error.code !== "number" || !Number.isInteger(error.code) || typeof error.message !== "string") {
        pending.reject(new RpcError(-32600, "Invalid RPC error object"));
      } else pending.reject(new RpcError(error.code, error.message, error.data));
    } else pending.resolve(frame.result);
  }
}
