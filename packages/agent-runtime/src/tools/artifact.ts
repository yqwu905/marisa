import { Type } from "typebox";
import type { AgentSessionRecord, ArtifactInput } from "@marisa/shared";
import type { HostClient } from "../host-client.js";
import type { guardedTools } from "../approval.js";

export function artifactTool(
  host: HostClient,
  session: AgentSessionRecord,
  guard: ReturnType<typeof guardedTools>
) {
  return guard({
    name: "artifact",
    label: "Artifact",
    description:
      "Create, list, read, update, delete or inspect history of project deliverables. Include title, kind, content (up to 2 MiB) for create/update. For update/delete include id and latest version. Read large files in pages using nextOffset as offset in the next read. HTML runs in a network-isolated sandbox. Use self-contained HTML, CSS and inline JS.",
    parameters: Type.Object(
      {
        action: Type.Union(
          ["create", "list", "read", "update", "delete", "history"].map((v) => Type.Literal(v))
        ),
        id: Type.Optional(Type.String()),
        version: Type.Optional(Type.Integer({ minimum: 1 })),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 60000 })),
        kind: Type.Optional(
          Type.Union(
            ["html", "markdown", "code", "text", "json", "svg", "image"].map((v) => Type.Literal(v))
          )
        ),
        title: Type.Optional(Type.String()),
        content: Type.Optional(Type.String()),
      },
      { additionalProperties: false }
    ),
    async execute(_id, args, signal) {
      const { offset = 0, limit = 60000, ...payload } = args;
      const input = { ...payload, projectId: session.projectId, sessionId: session.id } as ArtifactInput;
      const result = await host.call("host.artifact", input, signal);
      const { content, ...meta } = result.item ?? {};
      const details = result.item ? { item: meta } : result;
      let body: unknown = details;
      if (args.action === "read" && content !== undefined) {
        let end = Math.min(offset + limit, content.length);
        // Do not split a supplementary codepoint between pages.
        if (end < content.length && /[\uD800-\uDBFF]/.test(content[end - 1]!)) end++;
        const truncated = end < content.length;
        body = {
          ...details,
          content: content.slice(offset, end),
          truncated,
          ...(truncated ? { nextOffset: end } : {}),
        };
      }
      return { content: [{ type: "text", text: JSON.stringify(body) }], details };
    },
  });
}
