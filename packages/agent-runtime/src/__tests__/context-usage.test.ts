import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { contextInputs, estimateTextTokens, measureContextUsage, modelContextWindow, recordContextInputs } from "../context-usage.js";

function fixture(entries?: ReturnType<SessionManager["getEntries"]>) {
  const manager = entries
    ? SessionManager.inMemory(process.cwd(), { id: "s" }, [{ type: "session", version: 3, id: "s", timestamp: "2026-01-01T00:00:00.000Z", cwd: process.cwd() }, ...entries])
    : SessionManager.inMemory();
  const tool = { name: "read", description: "读取", parameters: { type: "object" } };
  const pi = { sessionManager: manager, agent: { state: { tools: [tool] } },
    model: { provider: "test", id: "tiny", contextWindow: 4096 } } as unknown as AgentSession;
  const signatures = new WeakMap<object, string>();
  const inputs = (prompt = "系统提示") => contextInputs(pi, prompt);
  return { manager, tool, pi, signatures, inputs, snapshot: (prompt = "系统提示") => measureContextUsage(pi, prompt, signatures) };
}

function assistant(total: number, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
  return { role: "assistant", provider: "test", model: "tiny", content: [{ type: "thinking", thinking: "abcd" },
    { type: "toolCall", id: "t", name: "read", arguments: {} }], stopReason, timestamp: 1,
    usage: { totalTokens: total, input: total, output: 0, cacheRead: 0, cacheWrite: 0 } } as AssistantMessage;
}

it("estimates CJK, non-BMP characters, empty text and positive model limits", () => {
  expect(["", "a", "abcde", "🙂🙂🙂🙂", "㐀漢カ한"].map(estimateTextTokens)).toEqual([0, 1, 1, 1, 3]);
  expect([undefined, NaN, Infinity, -3, 0, 0.3, 123.9].map(modelContextWindow)).toEqual([null, null, null, null, null, null, 123]);
});

it("measures the active prompt, tools and projected user, assistant, image and custom content", () => {
  const { manager, tool, inputs, snapshot } = fixture();
  manager.appendMessage({ role: "system", content: "old prompt that should be excluded", timestamp: 1 });
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "漢字漢字" },
    { type: "image", data: "abcdef", mimeType: "image/png" }], timestamp: 2 });
  manager.appendMessage(assistant(0));
  manager.appendCustomMessageEntry("extra", "abcd", false);
  const tools = estimateTextTokens(JSON.stringify(tool));
  expect(snapshot()).toEqual({
    systemPromptTokens: 3, toolDefinitionsTokens: tools, conversationTokens: 1207, usedTokens: 1210 + tools,
    isEstimated: true, model: "test/tiny", contextWindow: 4096, inputSignature: inputs().signature,
    updatedAt: expect.any(String),
  });
});

it("uses only provider usage from the active branch after compaction and includes Pi's estimated tail", () => {
  const { manager, signatures, inputs, snapshot } = fixture();
  const original = manager.appendMessage(assistant(999));
  manager.appendMessage(assistant(9999));
  manager.branchWithSummary(original, "分支摘要");
  const compact = manager.appendCompaction("压缩摘要", original, 999);
  for (const reason of ["error", "aborted"] as const) manager.appendMessage(assistant(888, reason));
  manager.appendMessage(assistant(0));
  const estimated = snapshot();
  expect(estimated.isEstimated).toBe(true);
  expect(estimated.conversationTokens).toBe(18); // four assistant messages plus the two summaries
  expect(estimated.usedTokens).toBe(estimated.systemPromptTokens! + estimated.toolDefinitionsTokens! + 18);
  const measured = assistant(512);
  manager.appendMessage(measured);
  signatures.set(measured, inputs().signature);
  manager.appendMessage({ role: "toolResult", toolCallId: "t", toolName: "read", isError: false, timestamp: 1,
    content: [{ type: "text", text: "文字文字" }, { type: "image", mimeType: "image/png", data: "abc" }] });
  expect(snapshot()).toMatchObject({ usedTokens: 512 + 1201, isEstimated: false });
  manager.branch(compact);
  expect(snapshot().isEstimated).toBe(true);
});

it("invalidates provider usage across model changes and request prompt or tool changes", () => {
  const { manager, tool, pi, signatures, inputs, snapshot } = fixture();
  const message = assistant(7000);
  message.model = "test/tiny";
  const firstId = manager.appendMessage(message);
  signatures.set(message, inputs().signature);
  recordContextInputs(manager, firstId, inputs().signature);
  expect(snapshot()).toMatchObject({ usedTokens: 7000, isEstimated: false });
  for (const prompt of ["提示系统", "长".repeat(10001)]) {
    const usage = snapshot(prompt);
    expect(usage.isEstimated).toBe(true);
    expect(usage.usedTokens).toBe(usage.systemPromptTokens! + usage.toolDefinitionsTokens! + usage.conversationTokens!);
  }
  tool.description = "搜索";
  expect(snapshot().isEstimated).toBe(true);
  tool.description = "读取";
  pi.model!.id = "next";
  pi.model!.contextWindow = 8192;
  expect(snapshot()).toMatchObject({ model: "test/next", contextWindow: 8192, isEstimated: true });
  pi.model!.id = "tiny";
  manager.appendModelChange("test", "tiny");
  expect(snapshot().isEstimated).toBe(true);
  const next = assistant(9000);
  manager.appendMessage(next);
  signatures.set(next, inputs().signature);
  expect(snapshot()).toMatchObject({ usedTokens: 9000, isEstimated: false });
  const tooSmall = assistant(1);
  manager.appendMessage(tooSmall);
  signatures.set(tooSmall, inputs().signature);
  expect(snapshot().isEstimated).toBe(true);
});

it("persists input signatures across reopens and never revives stale or unsigned counts", () => {
  const original = fixture();
  const reply = assistant(3000);
  const entryId = original.manager.appendMessage(reply);
  recordContextInputs(original.manager, entryId, original.inputs().signature);
  const saved = original.manager.getEntries();

  const reopenedSame = fixture(saved);
  expect(reopenedSame.snapshot()).toMatchObject({ usedTokens: 3000, isEstimated: false });

  const reopenedChangedPrompt = fixture(saved);
  const promptChanged = reopenedChangedPrompt.snapshot("新的系统提示词");
  expect(promptChanged.isEstimated).toBe(true);
  expect(promptChanged.usedTokens).toBe(
    promptChanged.systemPromptTokens! + promptChanged.toolDefinitionsTokens! + promptChanged.conversationTokens!,
  );

  const reopenedChangedTool = fixture(saved);
  reopenedChangedTool.tool.description = "新的读取工具";
  const toolChanged = reopenedChangedTool.snapshot();
  expect(toolChanged.isEstimated).toBe(true);
  expect(toolChanged.usedTokens).toBe(
    toolChanged.systemPromptTokens! + toolChanged.toolDefinitionsTokens! + toolChanged.conversationTokens!,
  );

  const unsigned = fixture();
  unsigned.manager.appendMessage(assistant(3000));
  const reopenedUnsigned = fixture(unsigned.manager.getEntries());
  expect(reopenedUnsigned.snapshot().isEstimated).toBe(true);
});

it("carries the active inputSignature and keeps the estimate when a delayed empty reply has a stale signature", () => {
  const { manager, signatures, inputs, snapshot } = fixture();
  const oldSig = inputs("旧提示词").signature;
  const newSig = inputs("新提示词").signature;
  expect(newSig).not.toBe(oldSig);

  const beforeDelayed = snapshot("新提示词");
  expect(beforeDelayed).toMatchObject({ isEstimated: true, inputSignature: newSig });

  const delayedEmpty: AssistantMessage = {
    ...assistant(9000),
    content: [],
    timestamp: 2,
  };
  const delayedId = manager.appendMessage(delayedEmpty);
  signatures.set(delayedEmpty, oldSig);
  recordContextInputs(manager, delayedId, oldSig);

  const afterDelayed = snapshot("新提示词");
  expect(afterDelayed).toMatchObject({
    isEstimated: true,
    usedTokens: beforeDelayed.usedTokens,
    inputSignature: newSig,
  });
});
