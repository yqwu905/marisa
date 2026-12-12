import { type ToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentSessionRecord } from "@marisa/shared";
import { Type } from "typebox";
import type { HostClient } from "../host-client.js";

import { tool } from "./definition.js";
import type { guardedTools } from "../approval.js";
import { serverBashTool } from "./server-bash.js";
import { scheduleTaskTool } from "./schedule-task.js";
import { sessionTools } from "./sessions.js";
import { subagentTool } from "./subagent.js";
import { taskTools } from "./tasks.js";
import { withToolIntent } from "./intent.js";

const readOnlyNames = new Set([
  "marisa_docs",
  "server_list",
  "server_get",
  "project_get",
  "folder_list",
  "folder_get",
  "session_list",
  "session_read",
  "task_list",
  "task_get",
  "memory_search",
  "memory_list",
  "memory_read",
]);

export function marisaTools(
  host: HostClient,
  session: AgentSessionRecord,
  currentTurn: () => number,
  guarded: ReturnType<typeof guardedTools>,
  readOnly = false
): ToolDefinition<any>[] {
  const project = { projectId: session.projectId };
  const empty = Type.Object({}, { additionalProperties: false });
  const str = Type.String();
  const scope = {
    serverId: Type.Optional(
      Type.String({ description: "SSH server ID for shared server memory. Omit for project memory." })
    ),
  };
  const memory = (serverId?: string) => (serverId === undefined ? project : { ...project, serverId });
  const tools = [
    tool(
      "marisa_docs",
      "Read the Marisa application manual. Omit topic for the index or choose workbench, configuration, plugins, skills, or mcp.",
      Type.Object({ topic: Type.Optional(str) }, { additionalProperties: false }),
      ({ topic }, signal) => host.call("host.docs.read", { ...project, topic }, signal)
    ),
    tool("server_list", "List project SSH servers.", empty, (_, s) =>
      host.call("host.server.list", project, s)
    ),
    tool(
      "server_get",
      "Get public details of an SSH server.",
      Type.Object({ serverIdOrName: str }, { additionalProperties: false }),
      ({ serverIdOrName }, s) => host.call("host.server.get", { ...project, serverIdOrName }, s)
    ),
    tool("project_get", "Read the current project and its folders.", empty, (_, s) =>
      host.call("host.project.get", project, s)
    ),
    tool("folder_list", "List project folders.", empty, (_, s) =>
      host.call("host.folder.list", project, s)
    ),
    tool(
      "folder_get",
      "Read a folder and its host.",
      Type.Object({ folderIdOrAlias: str }, { additionalProperties: false }),
      ({ folderIdOrAlias }, s) => host.call("host.folder.get", { ...project, folderIdOrAlias }, s)
    ),
    ...sessionTools(host, session),
    ...taskTools(host, session),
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
  if (readOnly) return tools.filter((tool) => readOnlyNames.has(tool.name));
  return [
    ...tools,
    ...(session.nodeHost === "local" ? [serverBashTool(host, session, currentTurn, guarded)] : []),
    subagentTool(host, session),
    scheduleTaskTool(host, session),
  ];
}

export function registerTools(pi: ExtensionAPI, tools: ToolDefinition<any>[]) {
  for (const tool of tools) pi.registerTool(withToolIntent(tool));
}
