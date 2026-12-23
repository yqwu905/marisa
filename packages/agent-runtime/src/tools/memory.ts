import type { AgentSessionRecord } from "@marisa/shared";
import { Type } from "typebox";
import type { HostClient } from "../host-client.js";
import { tool } from "./definition.js";

export function memoryTools(host: HostClient, session: AgentSessionRecord) {
  const project = { projectId: session.projectId };
  const str = Type.String();
  const scope = {
    serverId: Type.Optional(
      Type.String({ description: "SSH server ID for shared server memory. Omit for project memory." })
    ),
  };
  const memory = (serverId?: string) => (serverId === undefined ? project : { ...project, serverId });
  return [
    tool(
      "memory_search",
      "Search project or SSH server memory by literal text.",
      Type.Object({ ...scope, query: str }, { additionalProperties: false }),
      ({ serverId, query }, s) => host.call("host.memory.search", { ...memory(serverId), query }, s)
    ),
    tool(
      "memory_list",
      "List memory files.",
      Type.Object(scope, { additionalProperties: false }),
      ({ serverId }, s) => host.call("host.memory.list", memory(serverId), s)
    ),
    tool(
      "memory_read",
      "Read a project-relative memory file.",
      Type.Object({ ...scope, path: str }, { additionalProperties: false }),
      ({ serverId, path }, s) => host.call("host.memory.read", { ...memory(serverId), path }, s)
    ),
    tool(
      "memory_write",
      "Write a project-relative memory file.",
      Type.Object({ ...scope, path: str, content: str }, { additionalProperties: false }),
      ({ serverId, path, content }, s) =>
        host.call("host.memory.write", { ...memory(serverId), sessionId: session.id, path, content }, s)
    ),
    tool(
      "memory_edit",
      "Replace matching text in project memory.",
      Type.Object({ ...scope, path: str, oldText: str, newText: str }, { additionalProperties: false }),
      ({ serverId, path, oldText, newText }, s) =>
        host.call(
          "host.memory.edit",
          { ...memory(serverId), sessionId: session.id, path, oldText, newText },
          s
        )
    ),
  ];
}
