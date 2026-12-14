import { StringDecoder } from "node:string_decoder";
import {
  createBashToolDefinition,
  createLocalBashOperations,
  createLocalPowerShellOperations,
  createPowerShellToolDefinition,
  type BashOperations,
  type BashToolOptions,
  type ExtensionFactory,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { AgentSessionRecord, WakeSettings } from "@marisa/shared";
import { Type } from "typebox";
import type { HostClient } from "./host-client.js";
import { tool } from "./tools/definition.js";
import { isRecord } from "./rpc-transport.js";

export const wakeSchema = {
  wakePattern: Type.Optional(
    Type.String({ maxLength: 512, description: "Wake once on this stdout/stderr substring (or regex)." })
  ),
  wakeRegex: Type.Optional(Type.Boolean({ description: "Interpret wakePattern as a Rust regex." })),
  wakeOnExit: Type.Optional(
    Type.Boolean({ description: "Wake on completion or failure. Default true." })
  ),
};
export const backgroundSchema = {
  background: Type.Optional(
    Type.Boolean({ description: "Return a job ID immediately. Use background to read or stop it." })
  ),
  ...wakeSchema,
};

type Active = { controller: AbortController; done: Promise<void> };
type Tool = ToolDefinition<any>;
type JobResult = Awaited<ReturnType<Tool["execute"]>> & { isError?: boolean };
function text(result: JobResult) {
  return result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
}

// Each session owns its jobs. A fresh signal lets jobs outlive a single model turn.
// Only the original tools are wrapped: argument validation and approvals still run.
export class BackgroundTasks {
  private jobs = new Map<string, Active>();
  private pipes = new WeakMap<AbortSignal, (data: Buffer) => void>();
  private closed = false;
  constructor(
    private host: HostClient,
    private session: AgentSessionRecord
  ) {}
  get running() {
    return this.jobs.size > 0;
  }
  private get scope() {
    return { projectId: this.session.projectId, sessionId: this.session.id };
  }
  stop(id: string) {
    const active = this.jobs.get(id);
    active?.controller.abort();
    return { stopped: !!active };
  }
  async close() {
    this.closed = true;
    for (const { controller } of this.jobs.values()) controller.abort();
    await Promise.allSettled([...this.jobs.values()].map((job) => job.done));
  }
  shellTool(cwd: string, options: BashToolOptions): ReturnType<typeof createBashToolDefinition> {
    const windows = this.session.nodeHost === "local" && process.platform === "win32";
    const original = windows ? createLocalPowerShellOperations() : createLocalBashOperations(options);
    const operations: BashOperations = {
      exec: (cmd, cwd, options) => {
        const pipe = options.signal && this.pipes.get(options.signal);
        return original.exec(
          cmd,
          cwd,
          !pipe
            ? options
            : {
                ...options,
                onData: (buf) => {
                  pipe(buf);
                  options.onData(buf);
                },
              }
        );
      },
    };
    if (windows) {
      // Roles, approval receipts and background jobs use the stable tool ID.
      return { ...createPowerShellToolDefinition(cwd, { ...options, operations }), name: "bash" };
    }
    return createBashToolDefinition(cwd, { ...options, operations });
  }
  control() {
    return tool(
      "background",
      "List, read, stop or rearm output watches for this session's background jobs. Use action watch to replace all wake settings for future output.",
      Type.Object(
        {
          action: Type.Union([
            Type.Literal("list"),
            Type.Literal("read"),
            Type.Literal("stop"),
            Type.Literal("watch"),
          ]),
          id: Type.Optional(Type.String()),
          ...wakeSchema,
        },
        { additionalProperties: false }
      ),
      (input, signal) => this.host.call("host.background", { ...input, ...this.scope }, signal)
    );
  }
  mcp(factory: ExtensionFactory, allowed: (name: string) => boolean): ExtensionFactory {
    return (pi) =>
      factory(
        new Proxy(pi, {
          get: (api, key) => {
            if (key !== "registerTool") return Reflect.get(api, key);
            return (definition: Tool) => {
              if (allowed(definition.name))
                api.registerTool(allowed("background") ? this.wrap(definition) : definition);
            };
          },
        })
      );
  }
  wrap(definition: Tool): Tool {
    const mcp = definition.name.startsWith("mcp__");
    const props = definition.parameters.properties;
    if (
      !props ||
      (mcp
        ? "marisaBackground" in props
        : !["bash", "web_fetch", "web_search", "find", "grep"].includes(definition.name))
    )
      return definition;
    const extra = mcp
      ? {
          marisaBackground: Type.Optional(
            Type.Object(
              { ...wakeSchema },
              { additionalProperties: false, description: "Run in background and return a job ID." }
            )
          ),
        }
      : backgroundSchema;
    const self = this;
    return {
      ...definition,
      parameters: { ...definition.parameters, properties: { ...props, ...extra } },
      async execute(id, raw, signal, update, ctx) {
        if (!isRecord(raw)) return definition.execute(id, raw, signal, update, ctx);
        const args = raw as Record<string, unknown> & WakeSettings & { marisaBackground?: WakeSettings };
        if (!(mcp ? args.marisaBackground : args.background === true))
          return definition.execute(id, args, signal, update, ctx);
        const { wakePattern, wakeRegex, wakeOnExit }: WakeSettings = mcp ? args.marisaBackground! : args;
        const input = { ...args };
        if (mcp) delete input.marisaBackground;
        const label = String(args.command ?? args.query ?? args.url ?? args.pattern ?? definition.name);
        return self.start(
          definition.name,
          label,
          { wakePattern, wakeRegex, wakeOnExit },
          signal,
          (stop, progress) => definition.execute(id, input, stop, progress, ctx)
        );
      },
    };
  }
  private async start(
    name: string,
    label: string,
    wake: WakeSettings,
    signal: AbortSignal | undefined,
    execute: (signal: AbortSignal, progress: (result: JobResult) => void) => Promise<JobResult>
  ): Promise<JobResult> {
    signal?.throwIfAborted();
    if (this.closed) throw new Error("Session closed");
    const created = await this.host.call("host.background", {
      ...this.scope,
      action: "start",
      tool: name,
      label,
      ...wake,
    });
    if (!isRecord(created) || typeof created.id !== "string")
      throw new Error("Invalid background job ID");
    const id = created.id,
      controller = new AbortController(),
      decoder = new StringDecoder("utf8");
    const call = (output: string, state?: string) =>
      this.host.call("host.background", {
        ...this.scope,
        id,
        action: state ? "finish" : "output",
        output,
        state,
      });
    const executeJob = async () => {
      let streamed = false,
        pending = "",
        sending: Promise<void> | undefined;
      let failure: unknown;
      const flush = () => {
        if (sending || !pending || failure) return;
        const chunk = pending.slice(0, 60000);
        pending = pending.slice(chunk.length);
        sending = call(chunk)
          .then(
            () => {},
            (error) => {
              failure = error;
              controller.abort();
            }
          )
          .finally(() => {
            sending = undefined;
            flush();
          });
      };
      const progress = (str: string) => {
        if (!str || failure) return;
        streamed = true;
        pending += str;
        // Bound the backlog on slow links without losing the tail of a busy log.
        if (pending.length > 512 * 1024) pending = "[...]\n" + pending.slice(-256 * 1024);
        flush();
      };
      if (name === "bash") this.pipes.set(controller.signal, (buf) => progress(decoder.write(buf)));
      let state = "completed",
        output = "";
      try {
        if (this.closed || signal?.aborted) controller.abort();
        controller.signal.throwIfAborted();
        const result = await execute(controller.signal, (part) => {
          if (name !== "bash") progress(text(part));
        });
        if (result.isError) state = "failed";
        if (!streamed || name !== "bash") output = text(result);
      } catch (error) {
        state = "failed";
        output = "\n" + String(error);
      } finally {
        this.pipes.delete(controller.signal);
      }
      progress(decoder.end());
      while (sending) await sending;
      if (failure) {
        state = "failed";
        output = String(failure);
      } else if (controller.signal.aborted) state = "stopped";
      await call(output.slice(-64000), state);
    };
    const done = executeJob()
      .catch((error) => console.error("Background job failed", error))
      .finally(() => {
        this.jobs.delete(id);
      });
    this.jobs.set(id, { controller, done });
    const details = { jobId: id, tool: name, state: "running" };
    return { content: [{ type: "text", text: JSON.stringify(details) }], details };
  }
}
