import { defineTool } from "@earendil-works/pi-coding-agent";
import type { SessionTodoState, TodoAction } from "@marisa/shared";
import type { Static } from "typebox";
import { prepareItems } from "./prepare-arguments.js";
import { applyTaskMutation, buildToolResult, changesState, TodoParamsSchema } from "./todo-state.js";

export function todoTool(initial: SessionTodoState, persist: (details: SessionTodoState & { action: TodoAction }) => void) {
  let state = initial;
  return defineTool({
    name: "todo", label: "Todo", description: "Track this session's tasks. Create one task or an atomic batch, update fields and dependencies, list, get, delete or clear.",
    parameters: TodoParamsSchema,
    prepareArguments: args => prepareItems(args, "tasks") as Static<typeof TodoParamsSchema>,
    async execute(_id, params) {
      const { op, state: next } = applyTaskMutation(state, params.action, params);
      const result = buildToolResult(params.action, params, next, op);
      if (changesState(op)) {
        persist(result.details);
        state = next;
      }
      return result;
    },
  });
}
