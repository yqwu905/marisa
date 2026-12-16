import { Type } from "typebox";
import type { AgentSessionRecord } from "@marisa/shared";
import type { HostClient } from "../host-client.js";
import { tool } from "./definition.js";

export function subagentTool(host: HostClient, session: AgentSessionRecord) {
  const str = Type.Optional(Type.String({ minLength: 1 }));
  return tool(
    "subagent",
    "Manage descendant agents. Background create and resume automatically report their final answer or error to the parent. Use members to list the team, and message with to (a member session ID, parent or root) and prompt to contact a teammate. Use subscribe with source (session ID from session_list with includeSubagents=true) and events to wake this session across teams in the same project. Events: started, completed, failed, aborted or custom.<name>. First match consumes the hook unless once=false. Optional prompt is your reminder. List with subscriptions, cancel with unsubscribe and subscriptionId. Use emit with event custom.<name> and prompt to report progress to subscribers. Set wait to true to receive the result in this call. Delegate multi-step or substantial folder work. Project agents must select a folder.",
    Type.Object(
      {
        action: Type.Unsafe<
          "create" | "read" | "pause" | "resume" | "steer" | "list" | "members" | "message" | "subscribe" | "subscriptions" | "unsubscribe" | "emit"
        >({
          type: "string",
          enum: ["create", "read", "pause", "resume", "steer", "list", "members", "message", "subscribe", "subscriptions", "unsubscribe", "emit"],
        }),
        roleName: Type.Optional(
          Type.String({ description: "Use a named role from the available roles list." })
        ),
        isolation: Type.Optional(
          Type.Literal("worktree", {
            description:
              "Start in a fresh Git worktree and branch from HEAD. Does not include uncommitted edits.",
          })
        ),
        source: str,
        events: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 16 })),
        once: Type.Optional(Type.Boolean()),
        subscriptionId: str,
        event: str,
        to: str,
        folderIdOrAlias: str,
        prompt: str,
        model: str,
        thinkingLevel: str,
        title: str,
        subSessionId: str,
        wait: Type.Optional(Type.Boolean()),
        maxMessages: Type.Optional(Type.Integer({ minimum: 1 })),
      },
      { additionalProperties: false }
    ),
    (params, signal) => {
      const {
        action,
        folderIdOrAlias,
        prompt,
        model,
        thinkingLevel,
        title,
        subSessionId,
        wait,
        maxMessages,
      } = params;
      const parent = { projectId: session.projectId, parentSessionId: session.id };
      if (action === "subscribe") {
        const { source, events, once = true } = params;
        if (!source?.trim() || !events?.length) throw new Error("subscribe requires source and events");
        return host.call("host.subagent.subscribe", { ...parent, source, events, once, prompt }, signal);
      }
      if (action === "subscriptions") return host.call("host.subagent.subscriptions", parent, signal);
      if (action === "unsubscribe") {
        if (!params.subscriptionId?.trim()) throw new Error("unsubscribe requires subscriptionId");
        return host.call("host.subagent.unsubscribe", { ...parent, subscriptionId: params.subscriptionId }, signal);
      }
      if (action === "emit") {
        if (!params.event?.startsWith("custom.") || !prompt?.trim()) throw new Error("emit requires custom.<name> event and prompt");
        return host.call("host.subagent.emit", { ...parent, event: params.event, prompt }, signal);
      }
      if (action === "members") return host.call("host.subagent.members", parent, signal);
      if (action === "message") {
        if (!params.to?.trim() || !prompt?.trim()) throw new Error("message requires to and prompt");
        return host.call("host.subagent.message", { ...parent, to: params.to, prompt }, signal);
      }
      if (action === "list") return host.call("host.subagent.list", parent, signal);
      if (action === "create") {
        if (!prompt?.trim()) throw new Error("create requires prompt");
        if (!folderIdOrAlias && session.scope === "project")
          throw new Error("create requires folderIdOrAlias in project scope");
        return host.call(
          "host.subagent.create",
          {
            ...parent,
            folderIdOrAlias,
            prompt,
            model,
            thinkingLevel,
            title,
            wait,
            ...(params.roleName ? { roleName: params.roleName } : {}),
            ...(params.isolation ? { isolation: params.isolation } : {}),
          },
          signal
        );
      }
      if (!subSessionId) throw new Error(action + " requires subSessionId");
      const target = { ...parent, subSessionId };
      switch (action) {
        case "resume":
          return host.call(
            "host.subagent.resume",
            { ...target, prompt, model, thinkingLevel, wait },
            signal
          );
        case "pause":
          return host.call("host.subagent.pause", target, signal);
        case "read":
          return host.call("host.subagent.read", { ...target, maxMessages }, signal);
        case "steer":
          if (!prompt?.trim()) throw new Error("steer requires prompt");
          return host.call("host.subagent.steer", { ...target, prompt }, signal);
      }
    }
  );
}
