import type { AgentSessionRecord } from "@marisa/shared";
import { Type } from "typebox";
import type { HostClient } from "../host-client.js";
import { tool } from "./definition.js";

const MAX_MESSAGE_CHARS = 16_000;
const MAX_DELAY_SECONDS = 365 * 24 * 60 * 60;

export function scheduleTaskTool(host: HostClient, session: AgentSessionRecord) {
  return tool(
    "schedule_task",
    "Schedule a message to be sent to this session at a specified future time, or list/cancel this session's scheduled tasks. For create, provide message and exactly one of delaySeconds (relative seconds from now) or runAt (ISO-8601 timestamp, e.g. '2026-12-08T21:00:00+08:00' or local '2026-12-08T21:00:00'). Use list to inspect pending tasks and the current host time.",
    Type.Object({
      action: Type.Unsafe<"create" | "list" | "cancel">({
        type: "string",
        enum: ["create", "list", "cancel"],
      }),
      message: Type.Optional(Type.String({
        minLength: 1,
        maxLength: MAX_MESSAGE_CHARS,
        description: "Message text to send to yourself when the scheduled task triggers (required for create).",
      })),
      runAt: Type.Optional(Type.String({
        minLength: 1,
        description: "Target time in ISO-8601 / RFC 3339 format (with timezone offset or local time). Mutually exclusive with delaySeconds.",
      })),
      delaySeconds: Type.Optional(Type.Integer({
        minimum: 1,
        maximum: MAX_DELAY_SECONDS,
        description: "Relative delay in seconds from now before sending the message. Mutually exclusive with runAt.",
      })),
      taskId: Type.Optional(Type.String({
        minLength: 1,
        description: "Scheduled task ID to cancel (required for cancel).",
      })),
      includeCompleted: Type.Optional(Type.Boolean({
        description: "When true for list, include delivered and cancelled tasks (defaults to false).",
      })),
    }, { additionalProperties: false }),
    (params, signal) => {
      const owner = { projectId: session.projectId, sessionId: session.id };
      const { action } = params;
      if (action === "list") {
        return host.call("host.schedule.list", {
          ...owner,
          includeCompleted: params.includeCompleted ?? false,
        }, signal);
      }
      if (action === "cancel") {
        const taskId = params.taskId?.trim();
        if (!taskId) throw new Error("cancel requires taskId");
        return host.call("host.schedule.cancel", { ...owner, taskId }, signal);
      }
      const message = params.message?.trim();
      if (!message) throw new Error("create requires a non-empty message");
      if (message.length > MAX_MESSAGE_CHARS) {
        throw new Error(`message exceeds ${MAX_MESSAGE_CHARS} characters`);
      }
      const runAt = params.runAt !== undefined ? params.runAt.trim() : undefined;
      if (params.runAt !== undefined && !runAt) {
        throw new Error("runAt cannot be blank");
      }
      const hasRunAt = runAt !== undefined;
      const hasDelay = params.delaySeconds !== undefined;
      if (hasRunAt === hasDelay) {
        throw new Error("create requires exactly one of runAt or delaySeconds");
      }
      if (hasDelay) {
        const delay = params.delaySeconds!;
        if (!Number.isInteger(delay) || delay < 1 || delay > MAX_DELAY_SECONDS) {
          throw new Error(`delaySeconds must be an integer between 1 and ${MAX_DELAY_SECONDS}`);
        }
      }
      return host.call("host.schedule.create", {
        ...owner,
        message,
        ...(hasRunAt ? { runAt } : {}),
        ...(hasDelay ? { delaySeconds: params.delaySeconds } : {}),
      }, signal);
    },
  );
}
