import type { RuntimeMode } from "@dume/contracts/providerPolicy";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
} from "@dume/contracts/orchestrationV2";

import type { DecisionInput } from "./DecisionLog.ts";

const PERMISSION_MODE_NAMES: Readonly<Record<RuntimeMode, string>> = {
  "approval-required": "Supervised",
  "auto-accept-edits": "Auto-accept edits",
  auto: "Auto",
  "full-access": "Full access",
};

const APPROVAL_OUTCOMES = {
  accept: "allowed_once",
  acceptForSession: "allowed_session",
  acceptAlways: "allowed_always",
  decline: "denied",
  cancel: "cancelled",
} as const;

type Item<Type extends OrchestrationV2TurnItem["type"]> = Extract<
  OrchestrationV2TurnItem,
  { readonly type: Type }
>;

const answerText = (question: Item<"user_input_request">["questions"][number], answer: unknown) => {
  const label = (value: unknown) =>
    question.options.find((option) => option.value === value)?.label ?? String(value);
  return Array.isArray(answer) ? answer.map(label).join(", ") : label(answer);
};

const questionDecision = (item: Item<"user_input_request">, dismissed: boolean) => {
  const answers = item.questionAnswer?.answers ?? {};
  const answer = item.questions
    .flatMap((question) => {
      const value = answers[question.id];
      return value === undefined || value === "" ? [] : [answerText(question, value)];
    })
    .join("\n");
  return {
    kind: "question" as const,
    outcome: dismissed ? ("dismissed" as const) : ("answered" as const),
    action: item.questions.map((question) => question.question).join("\n"),
    ...(dismissed || answer === "" ? {} : { answer }),
  };
};

/**
 * What a committed command decided, read from the events it wrote. `previousMode` is the thread's
 * permission mode before the command.
 */
export function threadDecision(
  command: OrchestrationV2ServerCommand,
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
  previousMode: RuntimeMode | undefined,
): DecisionInput | undefined {
  const items = events.flatMap((event) =>
    event.type === "turn-item.updated" ? [event.payload] : [],
  );
  switch (command.type) {
    case "thread.runtime-mode.set": {
      if (command.runtimeMode === previousMode) return undefined;
      const to = PERMISSION_MODE_NAMES[command.runtimeMode];
      return {
        kind: "permission_mode",
        outcome: "changed",
        action: previousMode === undefined ? to : `${PERMISSION_MODE_NAMES[previousMode]} → ${to}`,
        threadId: command.threadId,
      };
    }
    case "runtime-request.respond":
    case "thread.user-input.dismiss": {
      const item = items.find(
        (candidate): candidate is Item<"approval_request"> | Item<"user_input_request"> =>
          (candidate.type === "approval_request" || candidate.type === "user_input_request") &&
          candidate.requestId === command.requestId,
      );
      if (item === undefined) return undefined;
      const base = { threadId: command.threadId, requestId: command.requestId };
      if (item.type === "user_input_request") {
        return { ...questionDecision(item, item.status === "cancelled"), ...base };
      }
      const decision = command.type === "runtime-request.respond" ? command.decision : "cancel";
      return {
        kind: "approval",
        outcome: APPROVAL_OUTCOMES[decision ?? "accept"],
        action: item.prompt ?? item.reason ?? `${item.appName ?? ""} ${item.requestKind}`.trim(),
        ...base,
      };
    }
    case "secret_request.record": {
      // Only that a value was given: the card's answer never reaches a command.
      if (command.secretStatus !== "saved" && command.secretStatus !== "declined") return undefined;
      return {
        kind: "question",
        outcome: command.secretStatus === "saved" ? "answered" : "dismissed",
        action: `${command.label}\n${command.reason}`,
        ...(command.secretStatus === "saved" ? { answer: "A secret value was given." } : {}),
        threadId: command.threadId,
        requestId: command.turnItemId,
      };
    }
    default:
      return undefined;
  }
}
