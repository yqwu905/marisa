import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isRecord } from "../rpc-transport.js";

const intentSchema = Type.String({
  description: "A short sentence in the user's language explaining why you are making this tool call.",
});

export function splitToolArguments(input: Record<string, unknown>) {
  const { intent: rawIntent, ...args } = input;
  const intent = typeof rawIntent === "string" ? rawIntent.trim() || undefined : undefined;
  return { args, intent };
}

export function withToolIntent(tool: ToolDefinition<any>): ToolDefinition<any> {
  return {
    ...tool,
    parameters: { ...tool.parameters, properties: { ...tool.parameters.properties, intent: intentSchema } },
    prepareArguments(input) {
      if (!isRecord(input)) return tool.prepareArguments ? tool.prepareArguments(input) : input;
      const { args, intent } = splitToolArguments(input);
      const prepared = tool.prepareArguments ? tool.prepareArguments(args) : args;
      return intent !== undefined && isRecord(prepared) ? { ...prepared, intent } : prepared;
    },
    execute(id, input, signal, onUpdate, ctx) {
      return tool.execute(id, isRecord(input) ? splitToolArguments(input).args : input, signal, onUpdate, ctx);
    },
  };
}
