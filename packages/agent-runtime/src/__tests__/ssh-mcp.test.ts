import { expect, it, vi } from "vitest";
import type { DesktopMcpRequest } from "@marisa/shared";
import { sshTransport } from "../ssh-mcp.js";

it("cancels only the aborted SSH MCP request and ignores its late response", async () => {
  const calls: DesktopMcpRequest[] = [];
  let resolve!: () => void;
  const pending = new Promise<void>(done => { resolve = done; });
  const transport = sshTransport("example", async request => {
    calls.push(request);
    return calls.length === 1 ? pending : {};
  });
  const reply = vi.fn();
  transport.onMessage(reply);
  const abort = new AbortController();
  const call = { jsonrpc: "2.0" as const, id: 1, method: "tools/call" };
  const first = transport.send(call, { signal: abort.signal });
  await transport.send({ ...call, id: 2 });
  abort.abort();
  resolve();
  await first;
  expect(calls[2]).toEqual({ id: calls[0].id, method: "cancel" });
  expect(calls[0].id).not.toBe(calls[1].id);
  expect(reply).toHaveBeenCalledExactlyOnceWith({ jsonrpc: "2.0", id: 2, result: {} });
  await transport.close();
});
