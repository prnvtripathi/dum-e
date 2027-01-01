import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Something a stop could not stop. */
export const RunStopFailure = Schema.Struct({
  kind: Schema.Literals(["thread", "session"]),
  id: TrimmedNonEmptyString,
  message: Schema.String,
});
export type RunStopFailure = typeof RunStopFailure.Type;

export const RunStopReport = Schema.Struct({
  stoppedThreadIds: Schema.Array(ThreadId),
  heldMessages: NonNegativeInt,
  failures: Schema.Array(RunStopFailure),
  /** Workflow runs that do not move until release. Older servers send none. */
  pausedWorkflows: Schema.optional(NonNegativeInt),
});
export type RunStopReport = typeof RunStopReport.Type;

export const RunStop = Schema.Struct({
  stoppedAt: IsoDateTime,
  /** What asked for the stop, such as a device name. */
  stoppedBy: Schema.String,
  /** The saved stop could not be read, so the server assumes it is stopped. */
  unreadable: Schema.optional(Schema.Boolean),
  report: Schema.optional(RunStopReport),
});
export type RunStop = typeof RunStop.Type;

export const RunStopState = Schema.Struct({ stop: Schema.NullOr(RunStop) });
export type RunStopState = typeof RunStopState.Type;

export const RunStopInput = Schema.Struct({
  from: Schema.optional(TrimmedNonEmptyString),
});
export type RunStopInput = typeof RunStopInput.Type;

export const RunStopResult = Schema.Struct({
  stop: RunStop,
  report: RunStopReport,
});
export type RunStopResult = typeof RunStopResult.Type;

export class RunStopError extends Schema.TaggedError<RunStopError>()(
  "RunStopError",
  { message: Schema.String },
  { httpApiStatus: 500 },
) {}
