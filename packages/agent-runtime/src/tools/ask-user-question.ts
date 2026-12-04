import { randomUUID } from "node:crypto";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { AskUserQuestionItem, AskUserQuestionRequest, AskUserQuestionResponse } from "@marisa/shared";
import { Type, type Static } from "typebox";
import type { HostClient } from "../host-client.js";
import { isRecord } from "../rpc-transport.js";
import { prepareItems } from "./prepare-arguments.js";
import { buildQuestionnaireResponse } from "./question-envelope.js";

const questionSchema = Type.Object({
  questions: Type.Array(Type.Object({
    question: Type.String(), header: Type.String({ maxLength: 16 }), multiSelect: Type.Optional(Type.Boolean()),
    options: Type.Array(Type.Object({
      label: Type.String({ maxLength: 60 }), description: Type.String(), preview: Type.Optional(Type.String()),
    }), { minItems: 2, maxItems: 4 }),
  }), { minItems: 1, maxItems: 4 }),
}, { additionalProperties: false });
const normalize = (text: string) => text.replace(/\r\n?/g, "\n");
const reserved = ["Other", "Type something.", "Next"];

type ValidationError = [code: string, message: string];

function boundsError(questions: unknown[]): ValidationError | undefined {
  if (!questions.length) return ["no_questions", "At least one question is required"];
  if (questions.length > 4) return ["too_many_questions", "At most 4 questions are allowed per invocation"];
  if (questions.some(q => isRecord(q) && Array.isArray(q.options) && (q.options.length < 2 || q.options.length > 4))) {
    return ["empty_options", "Each question requires 2 to 4 options"];
  }
}

function failure([error, message]: ValidationError) {
  return { content: [{ type: "text" as const, text: "Error: " + message }], details: { cancelled: true, answers: [], error } };
}

function validate(questions: AskUserQuestionItem[]): ValidationError | undefined {
  const bounds = boundsError(questions);
  if (bounds) return bounds;
  if (new Set(questions.map(q => q.question)).size !== questions.length)
    return ["duplicate_question", "Question text must be unique within an invocation"];
  for (const { options } of questions) {
    const labels = options.map(o => o.label);
    if (labels.some(l => reserved.includes(l))) return ["reserved_label", "Option label is reserved (Other, Type something., Next)"];
    if (new Set(labels).size !== labels.length) return ["duplicate_option_label", "Option labels must be unique within a question"];
  }
}

export class Questions {
  // Pi rejects array bounds before invoking execute. Retain the corresponding
  // envelope through tool_execution_end (live card) and message_end (model/history).
  private invalid = new Map<string, ValidationError>();
  captureBounds(id: string, args: unknown) {
    const prepared = prepareItems(args, "questions");
    if (!isRecord(prepared) || !Array.isArray(prepared.questions)) return;
    const invalid = boundsError(prepared.questions);
    if (invalid) this.invalid.set(id, invalid);
  }
  validationResult(id: string, consume = false) {
    const invalid = this.invalid.get(id);
    if (consume) this.invalid.delete(id);
    return invalid && failure(invalid);
  }

  private pending = new Map<string, (r: AskUserQuestionResponse) => void>();
  resolve(response: AskUserQuestionResponse) {
    const resolve = this.pending.get(response.requestId);
    resolve?.(response);
    return !!resolve;
  }

  tool(host: HostClient, context: Pick<AskUserQuestionRequest, "sessionId" | "rootSessionId" | "cwd" | "nodeHost">, currentTurn: () => number) {
    return defineTool({
      name: "ask_user_question", label: "Ask user", description: "Ask the user one to four questions and wait for answers.",
      parameters: questionSchema,
      prepareArguments: args => prepareItems(args, "questions") as Static<typeof questionSchema>,
      execute: async (toolCallId, params, signal) => {
        const questions = params.questions.map(q => ({
          ...q, question: normalize(q.question), header: normalize(q.header),
          options: q.options.map(o => ({ label: normalize(o.label), description: normalize(o.description),
            ...(o.preview === undefined ? {} : { preview: normalize(o.preview) }) })),
        }));
        const invalid = validate(questions);
        if (invalid) return failure(invalid);
        const id = randomUUID();
        const request = { ...context, id, toolCallId, questions, createdAt: new Date().toISOString() };
        const controller = new AbortController();
        const wait = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
        try {
          wait.throwIfAborted();
          const separate = new Promise<AskUserQuestionResponse>(resolve => this.pending.set(id, resolve));
          const { requestId, ...answer } = await Promise.race([separate, host.call("host.question.request", { request, turnId: currentTurn() }, wait)]);
          return buildQuestionnaireResponse(requestId === id ? answer : null, { questions });
        } catch (error) {
          if (!wait.aborted && !/abort|cancel|interrupt|disconnect|closed|paused/i.test(String(error))) throw error;
          return buildQuestionnaireResponse(null, { questions });
        } finally { this.pending.delete(id); controller.abort(); }
      },
    });
  }
}
