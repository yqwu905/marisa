import type { RuntimeRpcMethods } from "@marisa/shared";
type InlineOpen = Extract<RuntimeRpcMethods["session.open"]["params"], { initialJsonlLines: string[] }>;
export function openParams(scope: "folder" | "project" | "subagent" = "folder"): InlineOpen {
  const project = { id: "p", name: "Example", description: "", defaultModel: null, defaultApprovalMode: "smart" as const, createdAt: "", updatedAt: "" };
  const folder = { id: "f", projectId: "p", alias: "source", locationType: "ssh" as const, sshServerId: "ssh-1", path: process.cwd(),
    description: "source files", createdAt: "", updatedAt: "" };
  const session = { id: "s", projectId: "p", folderId: scope === "project" ? null : "f", scope, linkedTaskId: null,
    title: "", model: null, thinkingLevel: null, approvalMode: "smart" as const, parentSessionId: scope === "subagent" ? "parent" : null,
    status: "idle" as const, nodeHost: scope === "project" ? "local" : "ssh-1", createdAt: "", updatedAt: "" };
  return { session, cwd: scope === "project" ? null : process.cwd(), initialJsonlLines: [], rootSessionId: session.parentSessionId ?? session.id,
    context: { project, currentFolder: scope === "project" ? null : folder, folders: [folder], linkedTask: null, memoryIndexContent: "" } };
}
