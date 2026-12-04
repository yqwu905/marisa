import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TSchema, Static } from "typebox";

export function tool<P extends TSchema>(name: string, description: string, parameters: P,
  run: (args: Static<P>, signal?: AbortSignal) => Promise<unknown>): ToolDefinition<any> {
  return defineTool({
    name, label: name, description, promptSnippet: description, parameters,
    executionMode: name === "folder_delegate" ? "parallel" : undefined,
    async execute(_id, args, signal) {
      const result = await run(args, signal);
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  });
}
