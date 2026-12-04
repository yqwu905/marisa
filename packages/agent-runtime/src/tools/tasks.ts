import type { AgentSessionRecord } from "@marisa/shared";
import { Type } from "typebox";
import type { HostClient } from "../host-client.js";
import { tool } from "./definition.js";

export function taskTools(host: HostClient, session: AgentSessionRecord) {
  const project = { projectId: session.projectId };
  const author = { ...project, sessionId: session.id };
  const str = Type.String();
  const ids = Type.Optional(Type.Array(str));
  const nullableId = Type.Optional(Type.Union([str, Type.Null()]));
  const status = Type.Optional(Type.Enum(["todo", "in_progress", "blocked", "in_review", "done", "cancelled"] as const));
  const priority = Type.Optional(Type.Enum(["low", "medium", "high", "urgent"] as const));
  const fields = { description: Type.Optional(str), status, priority, blockedBy: ids, folderIds: ids };
  return [
    tool("task_list", "List tasks with optional status, folder and parent filters.",
      Type.Object({ status, folderId: Type.Optional(str), parentTaskId: nullableId }, { additionalProperties: false }),
      ({ status, folderId, parentTaskId }, s) => host.call("host.task.list", {
        ...project, status, folderId, parentTaskId,
      }, s)),
    tool("task_get", "Read a task and its subtasks.", Type.Object({ taskIdOrKey: str }, { additionalProperties: false }),
      ({ taskIdOrKey }, s) => host.call("host.task.get", {
        ...project, taskIdOrKey,
      }, s)),
    tool("task_create", "Create a project task or subtask.", Type.Object({ title: str, parentTaskId: nullableId, ...fields }, { additionalProperties: false }),
      ({ title, parentTaskId, description, status, priority, blockedBy, folderIds }, s) => host.call("host.task.create", {
        ...author, title, parentTaskId, description, status, priority, blockedBy, folderIds,
      }, s)),
    tool("task_update", "Update a task or append an agent note.", Type.Object({
      taskIdOrKey: str, title: Type.Optional(str), ...fields, appendNote: Type.Optional(str),
    }, { additionalProperties: false }), ({ taskIdOrKey, title, description, status, priority, blockedBy, folderIds, appendNote }, s) => host.call("host.task.update", {
      ...author, taskIdOrKey, patch: { title, description, status, priority, blockedBy, folderIds, appendNote: appendNote === undefined ? undefined :
        { author: "agent", sessionId: session.id, content: appendNote } },
    }, s)),
  ];
}
