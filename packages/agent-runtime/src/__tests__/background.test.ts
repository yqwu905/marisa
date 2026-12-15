import { expect, it, vi } from "vitest";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { BackgroundTasks } from "../background.js";
import type { HostClient } from "../host-client.js";
import { openParams } from "./fixtures.js";

function fixture() {
  const messages: Record<string, unknown>[] = [];
  const call = vi.fn(async (_method: string, args: Record<string, unknown>) => {
    messages.push(args);
    return { id: "one" };
  });
  return { jobs: new BackgroundTasks({ call } as unknown as HostClient, { ...openParams().session, nodeHost: "local" }), messages };
}
it("streams real shell stdout and stderr, survives the foreground signal and stops on request", async () => {
  const { jobs, messages } = fixture();
  const definition = jobs.shellTool(process.cwd(), { exposeSessionEnvironment: false });
  const windows = process.platform === "win32";
  expect(definition.name).toBe("bash");
  expect(definition.description).toContain(windows ? "PowerShell" : "bash");
  const shell = jobs.wrap(definition as unknown as ToolDefinition<any>);
  const foreground = new AbortController();
  const task = await shell.execute(
    "abc",
    {
      background: true,
      command: windows
        ? "[Console]::Write('READY'); [Console]::Error.Write('ERROR'); Start-Sleep 30"
        : "printf READY; printf ERROR >&2; sleep 30",
      wakePattern: "READY",
      wakeOnExit: false,
    },
    foreground.signal,
    undefined,
    {} as never
  );
  expect(task.details).toMatchObject({ jobId: "one" });
  foreground.abort();
  expect(messages[0]).toMatchObject({
    projectId: "p",
    sessionId: "s",
    action: "start",
    wakePattern: "READY",
    wakeOnExit: false,
  });
  try {
    await vi.waitFor(() => {
      const log = messages
        .filter((m) => m.action === "output")
        .map((m) => m.output)
        .join("");
      expect(log).toContain("READY");
      expect(log).toContain("ERROR");
    }, { timeout: 5000 });
    expect(jobs.running).toBe(true);
    expect(jobs.stop("one").stopped).toBe(true);
  } finally {
    await jobs.close();
  }
  expect(jobs.running).toBe(false);
  expect(messages.at(-1)).toMatchObject({ action: "finish", state: "stopped" });
}, 15000);
it("detaches a long MCP tool, strips the reserved options and reports its final result", async () => {
  const { jobs, messages } = fixture();
  let release!: () => void;
  const wait = new Promise<void>((r) => {
    release = r;
  });
  const execute = vi.fn(async () => {
    await wait;
    return { content: [{ type: "text", text: "done" }] };
  });
  const wrapped = jobs.wrap({
    name: "mcp__test__compute",
    parameters: { properties: {} },
    execute,
  } as unknown as ToolDefinition<any>);
  await wrapped.execute(
    "x",
    { marisaBackground: { wakeOnExit: true }, value: 42 },
    undefined,
    undefined,
    {} as never
  );
  expect(jobs.running).toBe(true);
  expect(execute).toHaveBeenCalledWith(
    "x",
    { value: 42 },
    expect.any(AbortSignal),
    expect.any(Function),
    expect.anything()
  );
  release();
  await vi.waitFor(() =>
    expect(messages.at(-1)).toMatchObject({ action: "finish", state: "completed", output: "done" })
  );
  await jobs.close();
});
