import { type ToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentSessionRecord, SessionInitContext } from "@marisa/shared";
import { Type } from "typebox";
import type { HostClient } from "../host-client.js";

import { tool } from "./definition.js";
import type { guardedTools } from "../approval.js";
import { serverBashTool } from "./server-bash.js";
import { scheduleTaskTool } from "./schedule-task.js";
import { sessionTools } from "./sessions.js";
import { subagentTool } from "./subagent.js";
import { memoryTools } from "./memory.js";
import { experimentTools } from "./experiments.js";
import { taskTools } from "./tasks.js";
import { withToolIntent } from "./intent.js";

export function marisaTools(
  host: HostClient,
  session: AgentSessionRecord,
  currentTurn: () => number,
  guarded: ReturnType<typeof guardedTools>,
  context: SessionInitContext
): ToolDefinition<any>[] {
  const project = { projectId: session.projectId };
  const empty = Type.Object({}, { additionalProperties: false });
  const str = Type.String();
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
    ...(context.experimentsEnabled ? experimentTools(host, session) : []),
    ...(context.memoryIndexContent === undefined ? [] : memoryTools(host, session)),
  ];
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
