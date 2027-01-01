import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const DECISION_LOG_PAGE = 100;
export const DECISION_LOG_ACTION_MAX = 2_000;
export const DECISION_LOG_ANSWER_MAX = 500;
/** How long an entry stays, and how many are kept; the oldest leave first. */
export const DECISION_LOG_KEEP_DAYS = 365;
export const DECISION_LOG_KEEP_ENTRIES = 20_000;

export const DecisionKind = Schema.Literals([
  "approval",
  "question",
  "permission_mode",
  "deny_list",
  "safety_setting",
  "stop",
  "run_limit",
  "push",
  "workflow",
]);
export type DecisionKind = typeof DecisionKind.Type;

export const DecisionOutcome = Schema.Literals([
  "allowed_once",
  "allowed_session",
  "allowed_always",
  "denied",
  "cancelled",
  "answered",
  "dismissed",
  "withdrawn",
  "changed",
  "blocked",
  "limit_reached",
  "stopped",
  "released",
  "pushed_anyway",
]);
export type DecisionOutcome = typeof DecisionOutcome.Type;

/** Set by the server at each way in. A client can never send it. */
export const DecisionActorKind = Schema.Literals(["client", "agent", "cli", "rule", "unknown"]);
export type DecisionActorKind = typeof DecisionActorKind.Type;

export const DecisionEntry = Schema.Struct({
  id: NonNegativeInt,
  at: IsoDateTime,
  kind: DecisionKind,
  outcome: DecisionOutcome,
  action: Schema.String,
  answer: Schema.NullOr(Schema.String),
  /** True when the action or the answer was cut. */
  shortened: Schema.Boolean,
  rule: Schema.NullOr(Schema.String),
  actor: Schema.Struct({
    kind: DecisionActorKind,
    /** The client's or agent's name, or the rule, as it was then. */
    name: Schema.NullOr(Schema.String),
    sessionId: Schema.NullOr(Schema.String),
    threadId: Schema.NullOr(ThreadId),
  }),
  /** The device named by the caller of Stop everything, which Dum-E cannot check. */
  saidToBe: Schema.NullOr(Schema.String),
  /** Times the same block repeated within a minute. */
  count: NonNegativeInt,
  projectId: Schema.NullOr(ProjectId),
  projectName: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(ThreadId),
  threadTitle: Schema.NullOr(Schema.String),
  /** False once that thread is deleted, so it is shown without a link. */
  threadExists: Schema.Boolean,
  runId: Schema.NullOr(Schema.String),
  requestId: Schema.NullOr(Schema.String),
});
export type DecisionEntry = typeof DecisionEntry.Type;

export const DecisionLogCursor = Schema.Struct({ at: IsoDateTime, id: NonNegativeInt });
export type DecisionLogCursor = typeof DecisionLogCursor.Type;

export const DecisionLogListInput = Schema.Struct({
  kind: Schema.optional(DecisionKind),
  projectId: Schema.optional(ProjectId),
  threadId: Schema.optional(ThreadId),
  runId: Schema.optional(TrimmedNonEmptyString),
  since: Schema.optional(IsoDateTime),
  until: Schema.optional(IsoDateTime),
  /** Lists entries older than this one. */
  cursor: Schema.optional(DecisionLogCursor),
});
export type DecisionLogListInput = typeof DecisionLogListInput.Type;

export const DecisionLogListResult = Schema.Struct({
  entries: Schema.Array(DecisionEntry),
  nextCursor: Schema.NullOr(DecisionLogCursor),
  /** Projects that have entries, deleted ones included, for the filter. */
  projects: Schema.Array(Schema.Struct({ id: ProjectId, name: Schema.String })),
});
export type DecisionLogListResult = typeof DecisionLogListResult.Type;

export class DecisionLogError extends Schema.TaggedError<DecisionLogError>()("DecisionLogError", {
  message: Schema.String,
}) {}
