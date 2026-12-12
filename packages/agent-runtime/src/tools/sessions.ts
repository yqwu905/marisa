import type { AgentSessionRecord } from "@marisa/shared";
import { Type } from "typebox";
import type { HostClient } from "../host-client.js";
import { tool } from "./definition.js";

export function sessionTools(host: HostClient, session: AgentSessionRecord) {
  const project = { projectId: session.projectId };
  const nonEmpty = (description: string) => Type.String({ minLength: 1, description });
  return [
    tool(
      "session_list",
      "List sessions in the current project and its folders, optionally filtered by folder, scope, or search query.",
      Type.Object({
        folderIdOrAlias: Type.Optional(nonEmpty("Filter to sessions belonging to a specific folder ID or alias.")),
        currentFolderOnly: Type.Optional(Type.Boolean({ description: "When true, list only sessions in the current session's folder." })),
        scope: Type.Optional(Type.Enum(["project", "folder", "subagent"] as const, { description: "Filter by session scope." })),
        includeSubagents: Type.Optional(Type.Boolean({ description: "Include subagent sessions (defaults to false, or true when scope is 'subagent')." })),
        includeArchived: Type.Optional(Type.Boolean({ description: "Include archived sessions and their children (defaults to false)." })),
        includeSideChats: Type.Optional(Type.Boolean({ description: "Include read-only side chat sessions (defaults to false)." })),
        query: Type.Optional(nonEmpty("Case-insensitive substring filter matching session title, message content or folder alias.")),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "Maximum number of sessions to return (default 50, max 200)." })),
      }, { additionalProperties: false }),
      ({ folderIdOrAlias, currentFolderOnly, scope, includeSubagents, includeSideChats, includeArchived = false, query, limit }, s) => {
        if (folderIdOrAlias && currentFolderOnly) {
          throw new Error("cannot combine folderIdOrAlias and currentFolderOnly");
        }
        if (currentFolderOnly && !session.folderId) {
          throw new Error("current session does not belong to a folder");
        }
        return host.call("host.session.list", {
          ...project,
          sessionId: session.id,
          folderIdOrAlias,
          currentFolderOnly,
          scope,
          includeSubagents,
          includeSideChats,
          includeArchived,
          query,
          limit,
        }, s);
      },
    ),
    tool(
      "session_read",
      "Read a same-project session's metadata, todo state, and conversation context (messages and optional tool calls).",
      Type.Object({
        sessionId: nonEmpty("ID of the session to read (from session_list)."),
        from: Type.Optional(Type.Enum(["end", "start"] as const, { description: "Read from the most recent messages ('end', default) or from the beginning ('start')." })),
        offset: Type.Optional(Type.Integer({ minimum: 0, description: "Message offset from the chosen end (default 0)." })),
        maxMessages: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "Maximum number of messages to return (default 30, max 200)." })),
        maxChars: Type.Optional(Type.Integer({ minimum: 500, maximum: 120000, description: "Maximum total character budget for returned messages (default 40000)." })),
        includeToolCalls: Type.Optional(Type.Boolean({ description: "Include summarized tool calls and outputs in messages (default true)." })),
        includeThinking: Type.Optional(Type.Boolean({ description: "Include assistant thinking blocks (default false)." })),
      }, { additionalProperties: false }),
      ({ sessionId, from, offset, maxMessages, maxChars, includeToolCalls, includeThinking }, s) => {
        const trimmed = sessionId.trim();
        if (!trimmed) throw new Error("sessionId cannot be blank");
        return host.call("host.session.read", {
          ...project,
          callerSessionId: session.id,
          sessionId: trimmed,
          from,
          offset,
          maxMessages,
          maxChars,
          includeToolCalls,
          includeThinking,
        }, s);
      },
    ),
  ];
}
