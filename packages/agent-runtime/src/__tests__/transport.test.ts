import { PassThrough } from "node:stream";
import { describe, it, expect, vi } from "vitest";
import { RpcTransport } from "../rpc-transport.js";

describe("stdio JSON-RPC", () => {
  it("multiplexes callbacks while servicing a host request, keeping UTF-8 and Unicode separators intact", async () => {
    const input = new PassThrough(), output = new PassThrough();
    const frames: any[] = [];
    output.on("data", chunk => frames.push(JSON.parse(chunk.toString())));
    const rpc = new RpcTransport(input, output);
    rpc.on("work", async params => await Promise.all([rpc.request("first", params), rpc.request("second", {})]));
    const value = "日\u2028本\u2029語";
    const buf = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: "host-2", method: "work", params: { value } }) + "\n");
    for (const byte of buf) input.write(Buffer.from([byte]));
    expect(frames).toMatchObject([{ id: "rt-1", params: { value } }, { id: "rt-2" }]);
    input.write('{"jsonrpc":"2.0","id":"rt-2","result":2}\n{"jsonrpc":"2.0","id":"rt-1","result":1}\n');
    await vi.waitFor(() => expect(frames[2]).toEqual({ jsonrpc: "2.0", id: "host-2", result: [1, 2] }));
  });
  it("preserves error data, ignores late replies and never acknowledges notifications", async () => {
    const input = new PassThrough(), output = new PassThrough(), rpc = new RpcTransport(input, output);
    const frames: any[] = [];
    output.on("data", chunk => frames.push(JSON.parse(chunk.toString())));
    const notify = vi.fn();
    rpc.on("sample", notify);
    const reply = rpc.request("remote", {});
    input.write('{"jsonrpc":"2.0","id":"rt-1","error":{"code":41,"message":"bad","data":3}}\n');
    await expect(reply).rejects.toMatchObject({ code: 41, data: 3 });
    input.write('{"jsonrpc":"2.0","method":"sample","params":{}}\n{"jsonrpc":"2.0","id":"rt-99","result":3}\n');
    expect(notify).toHaveBeenCalledOnce();
    expect(frames).toHaveLength(1);
    input.write('broken\n{"jsonrpc":"2.0","id":"host-5","method":"missing"}\n');
    expect(frames.slice(1)).toMatchObject([{ id: null, error: { code: -32700 } }, { id: "host-5", error: { code: -32601 } }]);
    const pending = rpc.request("never", {});
    input.end();
    await expect(pending).rejects.toThrow("disconnected");
  });
});

it.each([{ result: "ok", error: { code: 1, message: "bad" } }, {}, { method: "wrong", result: true }, { jsonrpc: "1.0", result: true }])("rejects malformed response envelopes %j", async fields => {
  const input = new PassThrough(), output = new PassThrough(), rpc = new RpcTransport(input, output);
  const response = rpc.request("host.task.list", {});
  input.write(JSON.stringify({ jsonrpc: "2.0", id: "rt-1", ...fields }) + "\n");
  await expect(response).rejects.toMatchObject({ code: -32600 });
  rpc.close();
});

it("disconnects at the byte limit even for an unterminated multibyte frame", async () => {
  const input = new PassThrough(), output = new PassThrough();
  const rpc = new RpcTransport(input, output, { maxFrameBytes: 5 });
  const response = rpc.request("host.task.list", {});
  input.write("日");
  input.write("本");
  await expect(response).rejects.toThrow("disconnected");
  await rpc.disconnected;
});

it("times out ordinary callbacks and keeps approvals and delegations cancellable", async () => {
  const input = new PassThrough(), output = new PassThrough();
  const rpc = new RpcTransport(input, output, { callbackTimeoutMs: 10 });
  const cancel = new AbortController();
  const approval = rpc.request("host.approval.request", {});
  const waits = ["host.subagent.create", "host.subagent.resume", "host.question.request", "host.server.bash"].map(method => rpc.request(method, {}, cancel.signal));
  await expect(rpc.request("host.task.list", {})).rejects.toThrow("timed out");
  input.write('{"jsonrpc":"2.0","id":"rt-1","result":"approved"}\n');
  await expect(approval).resolves.toBe("approved");
  cancel.abort(new Error("cancelled"));
  await Promise.all(waits.map(wait => expect(wait).rejects.toThrow("cancelled")));
  rpc.close();
});
