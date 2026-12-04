import { type ToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentSessionRecord } from "@marisa/shared";
import { Type } from "typebox";
import type { HostClient } from "../host-client.js";

import { tool } from "./definition.js";
import { taskTools } from "./tasks.js";

export function marisaTools(host: HostClient, session: AgentSessionRecord): ToolDefinition<any>[] {
  const project = { projectId: session.projectId };
  const parent = { ...project, parentSessionId: session.id };
  const empty = Type.Object({}, { additionalProperties: false });
  const str = Type.String();
  const nullableId = Type.Optional(Type.Union([str, Type.Null()]));
  const tools = [
    tool("server_list", "List project SSH servers.", empty, (_, s) => host.call("host.server.list", project, s)),
    tool("server_get", "Get public details of an SSH server.", Type.Object({ serverIdOrName: str }, { additionalProperties: false }),
      ({ serverIdOrName }, s) => host.call("host.server.get", { ...project, serverIdOrName }, s)),
    tool("project_get", "Read the current project and its folders.", empty, (_, s) => host.call("host.project.get", project, s)),
    tool("folder_list", "List project folders.", empty, (_, s) => host.call("host.folder.list", project, s)),
    tool("folder_get", "Read a folder and its host.", Type.Object({ folderIdOrAlias: str }, { additionalProperties: false }),
      ({ folderIdOrAlias }, s) => host.call("host.folder.get", { ...project, folderIdOrAlias }, s)),
    ...taskTools(host, session),
    tool("memory_list", "List project memory files.", empty, (_, s) => host.call("host.memory.list", project, s)),
    tool("memory_read", "Read a project-relative memory file.", Type.Object({ path: str }, { additionalProperties: false }),
      ({ path }, s) => host.call("host.memory.read", { ...project, path }, s)),
    tool("memory_write", "Write a project-relative memory file.", Type.Object({ path: str, content: str }, { additionalProperties: false }),
      ({ path, content }, s) => host.call("host.memory.write", { ...project, path, content }, s)),
    tool("memory_edit", "Replace matching text in project memory.", Type.Object({ path: str, oldText: str, newText: str }, { additionalProperties: false }),
      ({ path, oldText, newText }, s) => host.call("host.memory.edit", { ...project, path, oldText, newText }, s)),
  ];
  if (session.scope === "project") return [...tools,
    tool("folder_delegate", "Delegate to a folder or continue its existing subSessionId.", Type.Object({
      folderIdOrAlias: str, prompt: str, subSessionId: nullableId, title: nullableId,
    }, { additionalProperties: false }), ({ folderIdOrAlias, prompt, subSessionId, title }, s) => host.call("host.subagent.delegate", { ...parent, folderIdOrAlias, prompt, subSessionId, title }, s)),
    tool("folder_subsession_read", "Read recent messages from a delegated session.", Type.Object({
      subSessionId: str, maxMessages: Type.Optional(Type.Integer({ minimum: 1 })),
    }, { additionalProperties: false }), ({ subSessionId, maxMessages }, s) => host.call("host.subagent.read", { ...parent, subSessionId, maxMessages }, s)),
  ];
  return tools;
}

export function registerTools(pi: ExtensionAPI, tools: ReturnType<typeof marisaTools>) {
  for (const tool of tools) pi.registerTool(tool);
}
