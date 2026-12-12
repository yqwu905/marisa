import { it, expect, vi } from "vitest";
import { pageText, webFetchTool } from "../tools/web-fetch.js";
import { guardedTools } from "../approval.js";
import { openParams } from "./fixtures.js";
it("extracts readable text, respects the limit and keeps the source", async () => {
  const html =
    "<title>A &amp; B</title><style>body{}</style><p>测试</p><script>bad</script><div>ok</div>";
  expect(pageText(html)).toEqual({ title: "A & B", text: "测试\nok" });
  const url = "https://example.org";
  const call = vi.fn(async () => ({
    text: html + "a".repeat(200),
    url,
    mime: "text/html",
    truncated: false,
  }));
  const guard = guardedTools({
    executeGuarded: (_id, _s, _tool, run) => run({ mode: "ask", approvedByUser: true, turnId: 1 }),
  });
  const tool = webFetchTool({ call } as never, openParams().session, guard);
  const reply = await tool.execute("id", { url, maxChars: 100 }, undefined, undefined, {} as never);
  expect(reply.details).toMatchObject({ url, title: "A & B", truncated: true });
  expect(call).toHaveBeenCalledWith("host.web.fetch", { sessionId: "s", projectId: "p", url }, undefined);
});
