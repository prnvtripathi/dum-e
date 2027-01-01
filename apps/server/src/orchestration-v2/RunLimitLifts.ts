import type { ThreadId } from "@dume/contracts/baseSchemas";
import type { RunLimitLiftInput, RunLimitLiftState } from "@dume/contracts/runLimitLift";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as DecisionLog from "../decisionLog/DecisionLog.ts";

const LIFT_HOURS = 24;

/**
 * Threads a person took the time and turn limits off for a day. Only the app's connection sets
 * them: no command or tool does, so an agent cannot lift its own limits.
 */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const recordDecision = yield* DecisionLog.recorder;

  /** Until when the thread has no time or turn limit, if it has none now. */
  const until = Effect.fn("RunLimitLifts.until")(function* (threadId: ThreadId) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const [row] = yield* sql<{ readonly until: string }>`
      SELECT until FROM run_limit_lifts WHERE thread_id = ${threadId} AND until > ${now}
    `.pipe(Effect.orDie);
    return row?.until;
  });

  const state = Effect.fn("RunLimitLifts.state")(function* (threadId: ThreadId) {
    const [row] = yield* sql<{ readonly hit: RunLimitLiftState["reached"] }>`
      SELECT hit FROM run_limits WHERE thread_id = ${threadId}
    `.pipe(Effect.orDie);
    return {
      until: (yield* until(threadId)) ?? null,
      reached: row?.hit ?? null,
    } satisfies RunLimitLiftState;
  });

  const set = Effect.fn("RunLimitLifts.set")(function* ({ threadId, on }: RunLimitLiftInput) {
    if (on) {
      const end = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: LIFT_HOURS }));
      yield* sql
        .withTransaction(
          Effect.andThen(
            sql`INSERT OR REPLACE INTO run_limit_lifts (thread_id, until) VALUES (${threadId}, ${end})`,
            // A limit reached just now must not stop the thread after all.
            sql`
              UPDATE run_limits SET hit = NULL, hit_at = NULL, stopped = 0
              WHERE thread_id = ${threadId} AND hit IN ('time', 'turns')
            `,
          ),
        )
        .pipe(Effect.orDie);
    } else {
      yield* sql`DELETE FROM run_limit_lifts WHERE thread_id = ${threadId}`.pipe(Effect.orDie);
    }
    yield* recordDecision({
      kind: "safety_setting",
      outcome: "changed",
      action: on
        ? `No time or turn limit on this thread for ${LIFT_HOURS} hours`
        : "Time and turn limits on again for this thread",
      threadId,
    });
    return yield* state(threadId);
  });

  return { until, state, set };
});
