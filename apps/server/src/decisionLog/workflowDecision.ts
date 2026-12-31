import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { DecisionInput } from "./DecisionLog.ts";

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const Titled = Schema.Struct({ title: Schema.String });
const decodeTitled = Schema.decodeUnknownOption(Titled);
const Answer = Schema.Struct({
  choice: Schema.optional(Schema.Unknown),
  reason: Schema.optional(Schema.String),
});
const decodeAnswer = Schema.decodeUnknownOption(Answer);

/** The words of an answer: its choice and reason, or the whole value when it has neither. */
const answerWords = (answer: unknown): string | undefined => {
  if (answer === undefined || answer === null) return undefined;
  if (typeof answer === "string") return answer;
  const given = Option.getOrUndefined(decodeAnswer(answer));
  const words = [given?.choice, given?.reason].filter((part) => part !== undefined);
  return words.length === 0
    ? JSON.stringify(answer)
    : words.map((part) => (typeof part === "string" ? part : JSON.stringify(part))).join(": ");
};

export function workflowDecision(
  question: { readonly runId: string; readonly token: string; readonly request: string },
  decision: { readonly outcome: "answered" | "withdrawn"; readonly answer: unknown },
): DecisionInput {
  const request = Option.getOrUndefined(decodeJson(question.request));
  const title = Option.getOrUndefined(decodeTitled(request))?.title;
  return {
    kind: "workflow",
    outcome: decision.outcome,
    action: title ?? "Workflow question",
    answer: answerWords(decision.answer),
    runId: question.runId,
    requestId: question.token,
  };
}
