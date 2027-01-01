import { RunStop, RunStopError, RunStopReport } from "@dume/contracts/runStop";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

/** Why nothing may start: everything is stopped, or a run limit was reached. */
export class RunRefusedError extends Schema.TaggedError<RunRefusedError>()("RunRefusedError", {
  reason: Schema.Literals(["stopped", "limit", "agents"]),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const isRunRefusedError = Schema.is(RunRefusedError);

/** The refusal under a wrapping error, so a client is told why rather than only what failed. */
export function findRunRefusal(cause: unknown): RunRefusedError | undefined {
  for (let value = cause, depth = 0; depth < 6; depth++) {
    if (isRunRefusedError(value)) return value;
    if (typeof value !== "object" || value === null || !("cause" in value)) return undefined;
    value = value.cause;
  }
  return undefined;
}

const RELEASE_HINT =
  "Nothing can start until a person releases the stop with `dume stop-all --release` in a terminal outside Dum-E.";

const stopRefusalDetail = (stop: RunStop): string =>
  stop.unreadable === true
    ? `The saved stop could not be read, so everything is treated as stopped. ${RELEASE_HINT}`
    : `Everything was stopped at ${stop.stoppedAt.slice(0, 16).replace("T", " ")} UTC from ${stop.stoppedBy}. ${RELEASE_HINT}`;

/**
 * The one answer to "may this start?". The stop is read once, when the server is built, so it is in
 * force before recovery runs; after that every check is a memory read and the database is its copy.
 */
export class RunGate extends Context.Service<
  RunGate,
  {
    /** Fails when nothing may start. */
    readonly check: Effect.Effect<void, RunRefusedError>;
    readonly current: Effect.Effect<RunStop | null>;
    /** Stops since this server started, so work can tell that one came and went while it waited. */
    readonly stops: Effect.Effect<number>;
    /**
     * Runs `hook` on each stop, before `stop` returns and so before threads are swept. It is not
     * run for a stop already in force when added: check `current` for that.
     */
    readonly onStop: (hook: Effect.Effect<void>) => Effect.Effect<void, never, Scope.Scope>;
    /** The current stop, then each change. */
    readonly changes: Stream.Stream<RunStop | null>;
    /**
     * Saves the stop. An existing one keeps its time, device and counts. `alongside` is saved in
     * the same transaction, so that what asked for a stop is never taken up twice.
     */
    readonly stop: (
      from: string,
      alongside?: Effect.Effect<unknown, SqlError.SqlError>,
    ) => Effect.Effect<RunStop, RunStopError>;
    /** Adds what a sweep stopped to the saved stop. */
    readonly record: (report: RunStopReport) => Effect.Effect<void, RunStopError>;
    readonly release: Effect.Effect<void, RunStopError>;
  }
>()("dume/orchestration-v2/RunGate") {}

const HOOK_TIMEOUT = Duration.seconds(10);
const ReportJson = Schema.fromJsonString(RunStopReport);
const decodeReport = Schema.decodeUnknownEffect(ReportJson);
const encodeReport = Schema.encodeEffect(ReportJson);

const UNREADABLE: RunStop = {
  stoppedAt: "1970-01-01T00:00:00.000Z",
  stoppedBy: "unknown",
  unreadable: true,
};

const mergeReports = (previous: RunStopReport | undefined, next: RunStopReport): RunStopReport => ({
  stoppedThreadIds: [...new Set([...(previous?.stoppedThreadIds ?? []), ...next.stoppedThreadIds])],
  heldMessages: Math.max(previous?.heldMessages ?? 0, next.heldMessages),
  pausedWorkflows: Math.max(previous?.pausedWorkflows ?? 0, next.pausedWorkflows ?? 0),
  // Only the last sweep knows what is still running.
  failures: next.failures,
});

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const writes = yield* Semaphore.make(1);

  const load = Effect.gen(function* () {
    const [row] = yield* sql<{
      readonly stopped_at: string;
      readonly stopped_by: string;
      readonly report_json: string | null;
    }>`SELECT stopped_at, stopped_by, report_json FROM run_stop WHERE id = 1`;
    if (row === undefined) return null;
    const report = row.report_json === null ? undefined : yield* decodeReport(row.report_json);
    return {
      stoppedAt: row.stopped_at,
      stoppedBy: row.stopped_by,
      ...(report === undefined ? {} : { report }),
    } satisfies RunStop;
  }).pipe(
    // One busy read must not turn into a stop that nobody asked for.
    Effect.retry({ times: 3, schedule: Schedule.spaced(Duration.millis(100)) }),
    Effect.catchCause((cause) =>
      Effect.logError("Could not read the saved stop; treating the server as stopped", {
        cause,
      }).pipe(Effect.as(UNREADABLE)),
    ),
  );
  const state = yield* SubscriptionRef.make<RunStop | null>(yield* load);

  let stopCount = 0;
  const hooks = new Set<Effect.Effect<void>>();
  // Forked, so one that cannot be interrupted still does not hold the stop past its time.
  const runHooks = Effect.suspend(() =>
    Effect.forEach(
      hooks,
      (hook) =>
        Effect.forkDetach(
          hook.pipe(
            Effect.catchCause((cause) => Effect.logWarning("A stop hook failed", { cause })),
          ),
        ).pipe(
          Effect.flatMap((fiber) => Fiber.join(fiber).pipe(Effect.timeoutOption(HOOK_TIMEOUT))),
        ),
      { concurrency: "unbounded", discard: true },
    ),
  );

  const save = Effect.fn("RunGate.save")(function* (stop: RunStop) {
    const report = stop.report === undefined ? null : yield* encodeReport(stop.report);
    yield* sql`
        INSERT OR REPLACE INTO run_stop (id, stopped_at, stopped_by, report_json)
        VALUES (1, ${stop.stoppedAt}, ${stop.stoppedBy}, ${report})
      `;
  });
  const failed = (message: string) => (cause: unknown) =>
    Effect.logError(message, { cause }).pipe(
      Effect.andThen(Effect.fail(new RunStopError({ message }))),
    );

  const onStop = Effect.fn("RunGate.onStop")((hook: Effect.Effect<void>) =>
    Effect.acquireRelease(
      Effect.sync(() => void hooks.add(hook)),
      () => Effect.sync(() => void hooks.delete(hook)),
    ),
  );
  const current = SubscriptionRef.get(state);
  return RunGate.of({
    check: Effect.flatMap(current, (stop) =>
      stop === null
        ? Effect.void
        : Effect.fail(new RunRefusedError({ reason: "stopped", detail: stopRefusalDetail(stop) })),
    ),
    current,
    changes: SubscriptionRef.changes(state),
    stops: Effect.sync(() => stopCount),
    onStop,
    stop: Effect.fn("RunGate.stop")(function* (from, alongside = Effect.void) {
      return yield* writes.withPermit(
        Effect.gen(function* () {
          const existing = yield* current;
          if (existing !== null && existing.unreadable !== true) {
            yield* alongside.pipe(
              Effect.catchCause((cause) =>
                Effect.logError("Could not save what came with a stop", { cause }),
              ),
            );
            return existing;
          }
          const stop: RunStop = {
            stoppedAt: DateTime.formatIso(yield* DateTime.now),
            stoppedBy: from,
          };
          // In force even when it cannot be saved: a failing disk must not keep agents running.
          stopCount += 1;
          yield* SubscriptionRef.set(state, stop);
          const saved = yield* Effect.exit(
            sql.withTransaction(save(stop).pipe(Effect.andThen(alongside))),
          );
          // Run even when the save failed: the stop is in force either way.
          yield* runHooks;
          if (Exit.isFailure(saved)) {
            return yield* failed(
              "Everything is stopped, but the stop could not be saved, so a restart would release it.",
            )(saved.cause);
          }
          return stop;
        }),
      );
    }),
    record: Effect.fn("RunGate.record")(function* (report) {
      yield* writes.withPermit(
        Effect.gen(function* () {
          const existing = yield* current;
          // Writing would replace a stop that may still be readable next time.
          if (existing === null || existing.unreadable === true) return;
          const stop: RunStop = { ...existing, report: mergeReports(existing.report, report) };
          yield* save(stop).pipe(
            Effect.catchCause(failed("The result of the stop could not be saved.")),
          );
          yield* SubscriptionRef.set(state, stop);
        }),
      );
    }),
    release: writes.withPermit(
      sql`DELETE FROM run_stop`.pipe(
        Effect.catchCause(failed("The stop could not be released, so it stays in force.")),
        Effect.andThen(SubscriptionRef.set(state, null)),
      ),
    ),
  });
});

export const layer = Layer.effect(RunGate, make);
