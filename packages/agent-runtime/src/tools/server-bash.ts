import { backgroundSchema } from "../background.js";
import { permits } from "../role.js";
import type { AgentSessionRecord } from "@marisa/shared";
import type { guardedTools } from "../approval.js";
import { Type } from "typebox";
import type { HostClient } from "../host-client.js";

export function serverBashTool(
  host: HostClient,
  session: AgentSessionRecord,
  currentTurn: () => number,
  guarded: ReturnType<typeof guardedTools>
) {
  const string = Type.String({ minLength: 1 });
  const shell = process.platform === "win32" ? "PowerShell for local targets and Bash for SSH targets" : "Bash";
  const description = `Run a one-off shell command on a project server or in a project folder. Use ${shell}. Specify a server ID/name or folder ID/alias.`;
  return guarded({
    name: "server_bash",
    label: "Server shell",
    description,
    promptSnippet: description,
    parameters: Type.Object(
      {
        command: string,
        serverIdOrName: Type.Optional(string),
        folderIdOrAlias: Type.Optional(string),
        cwd: Type.Optional(string),
        timeoutSec: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: 604800,
            description: "Foreground max 300s, background max 7 days.",
          })
        ),
        ...backgroundSchema,
      },
      { additionalProperties: false }
    ),
    async execute(toolCallId, args, signal, _update, _ctx, entry) {
      const { command, serverIdOrName, folderIdOrAlias, cwd, timeoutSec } = args;
      const { background, wakePattern, wakeRegex, wakeOnExit } = args;
      if (background && !permits(session.role, "background"))
        throw new Error("Tool disabled for this role");
      if (!command.trim()) throw new Error("command must not be blank");
      if (!serverIdOrName && !folderIdOrAlias)
        throw new Error("Specify serverIdOrName or folderIdOrAlias");
      if (!entry.target || entry.turnId !== currentTurn() || !toolCallId.trim())
        throw new Error("Missing active server_bash authorization");
      const result = await host.call(
        "host.server.bash",
        {
          projectId: session.projectId,
          sessionId: session.id,
          turnId: entry.turnId,
          toolCallId,
          expectedTargetFingerprint: entry.target.targetFingerprint,
          evaluatedApprovalMode: entry.mode,
          approvedByUser: entry.approvedByUser,
          command,
          serverIdOrName,
          folderIdOrAlias,
          cwd,
          timeoutSec,
          ...(background ? { background, wakePattern, wakeRegex, wakeOnExit } : {}),
        },
        signal
      );
      if ("jobId" in result)
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      const isError = result.timedOut || result.exitCode !== 0;
      const parts = [result.output || (isError ? "" : "(no output)")];
      if (result.truncated) parts.push("[Output truncated to last 64KB]");
      if (result.timedOut) parts.push(`Command timed out after ${timeoutSec ?? 60} seconds`);
      else if (isError) parts.push(`Command exited with code ${result.exitCode ?? "unknown"}`);
      return {
        content: [{ type: "text", text: parts.filter(Boolean).join("\n\n") }],
        details: result,
        isError,
      };
    },
  });
}
