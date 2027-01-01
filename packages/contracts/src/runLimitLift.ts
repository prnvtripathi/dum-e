import * as Schema from "effect/Schema";

import { IsoDateTime, ThreadId } from "./baseSchemas.ts";

export const RunLimitLiftInput = Schema.Struct({
  threadId: ThreadId,
  /** The server sets how long it lasts. */
  on: Schema.Boolean,
});
export type RunLimitLiftInput = typeof RunLimitLiftInput.Type;

export const RunLimitLiftState = Schema.Struct({
  /** Until when the thread has no time or turn limit; null when it has its usual ones. */
  until: Schema.NullOr(IsoDateTime),
  /** The limit that holds the thread now, which a lift would end for `time` and `turns`. */
  reached: Schema.NullOr(Schema.Literals(["time", "turns", "tokens"])),
});
export type RunLimitLiftState = typeof RunLimitLiftState.Type;
