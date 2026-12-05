import { describe, expect, it, vi } from "vitest";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { generateSessionTitle, sanitizeSessionTitle } from "../session-title.js";

const stubModel = {
  id: "claude-haiku-4-5",
  name: "Claude Haiku 4.5",
  provider: "anthropic",
  api: "anthropic-messages",
} as unknown as Model<Api>;

function mockRuntime(reply: Partial<AssistantMessage>) {
  const completeSimple = vi.fn<
    (model: Model<Api>, context: { systemPrompt?: string; messages: Array<{ role: string; content: string }> }, options?: unknown) => Promise<AssistantMessage>
  >(async () => ({
    role: "assistant" as const,
    api: "anthropic-messages" as const,
    provider: "anthropic",
    model: "claude-haiku-4-5",
    content: [{ type: "text" as const, text: "重构会话命名逻辑" }],
    usage: { input: 10, output: 8, cacheRead: 0, cacheWrite: 0, totalTokens: 18, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop" as const,
    timestamp: Date.now(),
    ...reply,
  }));
  return { runtime: { completeSimple } as unknown as ModelRuntime, completeSimple };
}

describe("sanitizeSessionTitle", () => {
  it("strips think blocks, prefixes, quotes, markdown, and trailing punctuation", () => {
    expect(sanitizeSessionTitle("<think>思考一下</think>\n标题：「优化登录 Token 刷新」。")).toBe(
      "优化登录 Token 刷新",
    );
    expect(sanitizeSessionTitle('  - Title: "Fix OAuth callback race!"  ')).toBe(
      "Fix OAuth callback race",
    );
    expect(sanitizeSessionTitle("```\n`实现 /recap 会话重命名`\n```")).toBe(
      "实现 /recap 会话重命名",
    );
  });

  it("clips long titles cleanly by Unicode characters", () => {
    const longTitle = "🚀".repeat(60);
    expect(Array.from(sanitizeSessionTitle(longTitle))).toHaveLength(48);
  });
});

describe("generateSessionTitle", () => {
  it("generates an initial title from the opening message", async () => {
    const { runtime, completeSimple } = mockRuntime({
      content: [{ type: "text", text: "「排查 SSH 代理断连问题」" }],
    });
    const title = await generateSessionTitle(runtime, stubModel, {
      mode: "initial",
      projectName: "Marisa",
      folderAlias: "desktop",
      messages: [{ role: "user", text: "帮我排查一下 SSH 代理频繁断连的原因" }],
    });
    expect(title).toBe("排查 SSH 代理断连问题");
    expect(completeSimple).toHaveBeenCalledTimes(1);
    const [, ctx] = completeSimple.mock.calls[0]!;
    expect(ctx.systemPrompt).toContain("opening message");
    expect(ctx.messages[0].content).toContain("Project: Marisa");
    expect(ctx.messages[0].content).toContain("Folder: desktop");
    expect(ctx.messages[0].content).toContain("User: 帮我排查一下 SSH 代理频繁断连的原因");
  });

  it("generates a recap title with previous title and optional hint", async () => {
    const { runtime, completeSimple } = mockRuntime({
      content: [{ type: "text", text: "修复侧边栏拖拽与自动命名" }],
    });
    const title = await generateSessionTitle(runtime, stubModel, {
      mode: "recap",
      currentTitle: "新会话",
      hint: "突出自动命名",
      messages: [
        { role: "user", text: "帮我加一个自动命名会话的功能" },
        { role: "assistant", text: "好的，我已经完成了自动命名和 /recap 重命名。" },
      ],
    });
    expect(title).toBe("修复侧边栏拖拽与自动命名");
    const [, ctx] = completeSimple.mock.calls[0]!;
    expect(ctx.systemPrompt).toContain("recaps the main topic");
    expect(ctx.messages[0].content).toContain("Previous title: 新会话");
    expect(ctx.messages[0].content).toContain("User naming hint: 突出自动命名");
  });

  it("rejects empty messages and model errors", async () => {
    const { runtime } = mockRuntime({});
    await expect(
      generateSessionTitle(runtime, stubModel, { mode: "initial", messages: [] }),
    ).rejects.toThrow("Conversation messages are required");

    const { runtime: errorRuntime } = mockRuntime({
      stopReason: "error",
      errorMessage: "upstream rate limit",
      content: [],
    });
    await expect(
      generateSessionTitle(errorRuntime, stubModel, {
        mode: "recap",
        messages: [{ role: "user", text: "hello" }],
      }),
    ).rejects.toThrow("upstream rate limit");
  });
});
