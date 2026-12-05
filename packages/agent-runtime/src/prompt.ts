import type { SessionInitContext, SessionScope } from "@marisa/shared";

export function orientation(scope: SessionScope, context: SessionInitContext, readOnly = false): string {
  const { project, currentFolder, linkedTask, folders, memoryIndexContent } = context;
  const alias = currentFolder?.alias ?? "?";
  const role = scope === "project" ? "Project Coordinator"
    : (scope === "subagent" ? "Folder Subagent" : "Folder Agent") + " [" + alias + "]";
  const cell = (s: string) => s.replaceAll("|", "\\|").replace(/[\r\n]+/g, " ");
  return [
    "Role: " + role, "Project: " + project.name,
    "Include intent in every tool call. In one short sentence in the user's language, explain what the call is meant to accomplish for the current task.",
    readOnly ? "This is a read-only /btw side conversation. Answer independently using the main transcript as reference. Only inspection tools are available." : "Use subagent to create or manage child agents. Project sessions must select a folder when creating a child.",
    linkedTask && "Linked task: " + linkedTask.key + " [" + linkedTask.status + "] "
      + linkedTask.title + (linkedTask.description ? " — " + linkedTask.description : ""),
    "Folders\n| Alias | Host | Directory | Description |\n| --- | --- | --- | --- |",
    ...folders.map(f => "| " + [f.alias, f.sshServerId ?? "local", f.path, f.description].map(cell).join(" | ") + " |"),
    "MEMORY.md\n" + memoryIndexContent.split("\n", 200).join("\n"),
  ].filter(Boolean).join("\n");
}
