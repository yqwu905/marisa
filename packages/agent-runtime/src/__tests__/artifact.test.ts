import { it, expect, vi } from "vitest";
import { artifactTool } from "../tools/artifact.js";
import { guardedTools } from "../approval.js";
import { openParams } from "./fixtures.js";
it("pages without splitting UTF-16 pairs and never exposes content in the tool details", async () => {
  const call = vi.fn(async () => ({ item: { id: "doc", version: 1, content: "A🪶B" } }));
  const guard = guardedTools({
    executeGuarded: (_id, _s, _tool, run) => run({ mode: "ask", approvedByUser: true, turnId: 1 }),
  });
  const tool = artifactTool({ call } as never, openParams().session, guard);
  async function read(offset: number) {
    const result = await tool.execute(
      "id",
      { action: "read", id: "doc", offset, limit: 2 },
      undefined,
      undefined,
      {} as never
    );
    expect(result.details).toEqual({ item: { id: "doc", version: 1 } });
    return JSON.parse((result.content[0] as { text: string }).text);
  }
  const first = await read(0);
  expect(first).toMatchObject({ content: "A🪶", truncated: true, nextOffset: 3 });
  expect(await read(first.nextOffset)).toMatchObject({ content: "B", truncated: false });
  expect(call).toHaveBeenCalledWith(
    "host.artifact",
    { projectId: "p", sessionId: "s", id: "doc", action: "read" },
    undefined
  );
});
