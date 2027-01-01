import { CommandId, ThreadId } from "@dume/contracts/baseSchemas";
import { isOrchestrationV2WorkActive } from "@dume/contracts/orchestrationV2";
import {
  RunStopError,
  type RunStopFailure,
  type RunStopReport,
  type RunStopResult,
  type RunStopState,
} from "@dume/contracts/runStop";
import { derivePendingBackgroundWork } from "@dume/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { DecisionActor } from "../decisionLog/DecisionActor.ts";
import * as DecisionLog from "../decisionLog/DecisionLog.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { isLiveRun } from "./CommandPolicy.ts";
import * as RunGate from "./RunGate.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";

/** How long one thread's Stop may take, and how long to let interrupts land before closing. */
const THREAD_STOP_TIMEOUT = Duration.seconds(10);
const INTERRUPT_GRACE = Duration.seconds(5);

/**
 * Stop everything and Release, for every way in (RPC, HTTP, CLI). RunGate holds the answer to
 * "may this start?"; this stops what already did.
 */
export class RunStopService extends Context.Service<
  RunStopService,
  {
    readonly state: Effect.Effect<RunStopState>;
    readonly changes: Stream.Stream<RunStopState>;
    /**
     * Saves the stop, stops the threads, then closes every agent session. Safe to repeat.
     * `alongside` is saved together with the stop.
     */
    readonly stop: (
      from: string,
      alongside?: Parameters<RunGate.RunGate["Service"]["stop"]>[1],
    ) => Effect.Effect<RunStopResult, RunStopError>;
    /** Lets work start again. It starts none itself. */
    readonly release: Effect.Effect<RunStopState, RunStopError>;
    /** At startup, sweeps again for a stop a crash may have cut short. Never fails. */
    readonly finishStop: Effect.Effect<void>;
  }
>()("dume/orchestration-v2/RunStopService") {}

export const make = Effect.gen(function* () {
  const runGate = yield* RunGate.RunGate;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const random = yield* SecureRandom.SecureRandom;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const scope = yield* Effect.scope;
  const turn = yield* Semaphore.make(1);
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const recordDecision = yield* DecisionLog.recorder;

  // With the Labs switch off they were not running before the stop either.
  const pausedWorkflows = Effect.gen(function* () {
    if (!(yield* settings.getSettings).workflowsEnabled) return 0;
    const [row] = yield* sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM workflow_runs
      WHERE ended_at IS NULL AND status IN ('running', 'waiting')
    `;
    return row?.count ?? 0;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not count the paused workflows", { cause }).pipe(Effect.as(0)),
    ),
  );

  const candidateThreadIds = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const [runtime, queued, armed, unread, wakes, limited] = yield* Effect.all([
      projections.getRecoveryThreadIds("runtime"),
      projections.getRecoveryThreadIds("queued-runs"),
      projections.getRecoveryThreadIds("armed-resume"),
      projections.getRecoveryThreadIds("unread-steers"),
      projections.getRecoveryThreadIds("delegated-completions"),
      projections.getLimitRecoveryCandidates({ now, autoResume: true, snooze: false }),
    ]);
    // Nothing runs there, but something would start by itself after release.
    const owed = new Set([...armed, ...unread, ...wakes, ...limited.map((thread) => thread.id)]);
    return { ids: [...new Set([...runtime, ...queued, ...owed])], owed };
  });

  /** Stops one thread if anything there would run or resume. An idle thread is left alone. */
  const stopThread = Effect.fn("RunStopService.stopThread")(function* (
    threadId: ThreadId,
    sweepId: string,
    owed: boolean,
    atStartup: boolean,
  ) {
    const records = yield* threads.getThreadRecords(
      threadId,
      ["runs", "providerThreads", "turnItems", "subagents", "runtimeRequests"],
      {
        turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
        turnItemStatuses: ["pending", "running", "waiting"],
      },
    );
    if (records.thread.deletedAt !== null) return undefined;
    const queued = records.runs.filter((run) => run.status === "queued").length;
    const working =
      records.runs.some(isLiveRun) ||
      records.runtimeRequests.some((request) => request.status === "pending") ||
      records.subagents.some((task) => isOrchestrationV2WorkActive(task.status)) ||
      derivePendingBackgroundWork({
        latestRun: records.runs.findLast((run) => run.status !== "queued"),
        providerThreads: records.providerThreads,
        turnItems: records.turnItems,
        activeProviderThreadId: records.thread.activeProviderThreadId,
        runs: records.runs,
      }).length > 0;
    // Held messages alone, with no watch to end, mean an earlier sweep or recovery got here.
    const toHold =
      atStartup &&
      !records.thread.pullRequests?.some(
        (link) => link.watch !== undefined && link.watch.stoppedAt === undefined,
      )
        ? records.runs.filter((run) => run.status === "queued" && run.queueHeld !== true).length
        : queued;
    // A continuation that failed to start waits minutes to try again, with nothing running.
    const backingOff = yield* outbox.hasPendingRestartContinuation(threadId);
    if (!working && toHold === 0 && !owed && !backingOff) return undefined;
    yield* threads.dispatch({
      type: "thread.stop",
      commandId: CommandId.make(`run-stop:${sweepId}:${threadId}`),
      threadId,
      reason: "Everything was stopped.",
      stopAll: true,
    });
    return { threadId, queued, working };
  });

  const hasRunningRun = (threadId: ThreadId) =>
    threads.getThreadRecords(threadId, ["runs"]).pipe(
      Effect.map(({ runs }) => runs.some(isLiveRun)),
      Effect.orElseSucceed(() => false),
    );

  /** Tasks these threads handed to another machine that has not confirmed it stopped them. */
  const unconfirmedRemoteTasks = (threadIds: ReadonlyArray<ThreadId>) =>
    Effect.forEach(
      threadIds,
      (threadId) =>
        threads.getThreadRecords(threadId, ["subagents"]).pipe(
          Effect.map(({ subagents }) =>
            subagents.flatMap((task) =>
              task.remoteChild !== undefined &&
              task.remoteChild.stoppedThere !== true &&
              (task.result === null ||
                task.status === "cancelled" ||
                task.status === "interrupted" ||
                task.remoteChild.stoppedThere === false)
                ? [task.remoteChild.threadId]
                : [],
            ),
          ),
          Effect.orElseSucceed((): ReadonlyArray<ThreadId> => []),
        ),
      { concurrency: 8 },
    ).pipe(Effect.map((found) => [...new Set(found.flat())]));

  const sweep = Effect.fn("RunStopService.sweep")(function* (waitForInterrupts: boolean) {
    const sweepId = yield* random.uuidV4().pipe(Effect.orDie);
    const failures: Array<RunStopFailure> = [];
    const { ids, owed } = yield* candidateThreadIds.pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Could not list the threads to stop", { cause }).pipe(
          Effect.andThen(
            Effect.sync(() => {
              failures.push({
                kind: "thread",
                id: "all",
                message: "Could not list the threads to stop.",
              });
              return { ids: [], owed: new Set<ThreadId>() };
            }),
          ),
        ),
      ),
    );
    const stopped = yield* Effect.forEach(
      ids,
      (threadId) =>
        stopThread(threadId, sweepId, owed.has(threadId), !waitForInterrupts).pipe(
          Effect.timeout(THREAD_STOP_TIMEOUT),
          Effect.catchCause((cause) =>
            Effect.logWarning("Stop everything could not stop a thread", { threadId, cause }).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  failures.push({
                    kind: "thread",
                    id: threadId,
                    message: userFacingDispatchErrorMessage(cause) ?? "Could not stop the thread.",
                  });
                  return undefined;
                }),
              ),
            ),
          ),
        ),
      { concurrency: 8 },
    );
    const done = stopped.filter((entry) => entry !== undefined);
    const working = done.filter((entry) => entry.working).map((entry) => entry.threadId);
    if (waitForInterrupts && working.length > 0) {
      // Closing a session cuts its turn off, so give each provider time to end it cleanly.
      yield* Effect.forEach(working, hasRunningRun, { concurrency: 8 }).pipe(
        Effect.repeat({
          while: (running) => running.includes(true),
          schedule: Schedule.spaced(Duration.millis(100)),
        }),
        Effect.timeoutOption(INTERRUPT_GRACE),
      );
    }
    const sessionFailures = yield* providerSessions.closeAll;
    const stoppedIds = done.map((entry) => entry.threadId);
    // The stops for other machines go out after the threads stop here, so give them time too.
    // At startup nothing is sending them yet.
    const unconfirmed = yield* unconfirmedRemoteTasks(stoppedIds).pipe(
      Effect.repeat({
        while: (remaining) => waitForInterrupts && remaining.length > 0,
        schedule: Schedule.spaced(Duration.millis(250)),
      }),
      Effect.timeoutOption(INTERRUPT_GRACE),
      Effect.flatMap(
        Option.match({
          onNone: () => unconfirmedRemoteTasks(stoppedIds),
          onSome: Effect.succeed,
        }),
      ),
    );
    const report: RunStopReport = {
      pausedWorkflows: yield* pausedWorkflows,
      stoppedThreadIds: working,
      heldMessages: done.reduce((total, entry) => total + entry.queued, 0),
      failures: [
        ...failures,
        ...unconfirmed.map((id): RunStopFailure => ({
          kind: "thread",
          id,
          message: "The other machine has not confirmed that it stopped this thread.",
        })),
        ...sessionFailures.map((failure): RunStopFailure => ({
          kind: "session",
          id: failure.providerSessionId,
          message: failure.message,
        })),
      ],
    };
    return report;
  });

  /** One stop or release at a time, and a caller that goes away does not cut a stop short. */
  const inTurn = <A, E>(effect: Effect.Effect<A, E>) =>
    turn.withPermit(effect).pipe(Effect.forkIn(scope), Effect.flatMap(Fiber.join));

  const stopAndSweep = Effect.fnUntraced(function* (
    from: string,
    waitForInterrupts: boolean,
    alongside?: Parameters<RunGate.RunGate["Service"]["stop"]>[1],
  ) {
    // Saved first: a failure to save is reported, but the sweep still runs.
    const saved = yield* Effect.exit(runGate.stop(from, alongside));
    const report = yield* sweep(waitForInterrupts);
    const recorded = yield* Effect.exit(runGate.record(report));
    // Recording saves the whole stop, so only both failing leaves it unsaved.
    if (Exit.isFailure(recorded)) {
      yield* Exit.isFailure(saved)
        ? saved
        : Effect.logError("The result of the stop could not be saved", { cause: recorded.cause });
    }

    return {
      stop: (yield* runGate.current) ?? (yield* saved),
      report,
    } satisfies RunStopResult;
  });

  const state = Effect.map(runGate.current, (stop) => ({ stop }));
  return RunStopService.of({
    state,
    changes: Stream.map(runGate.changes, (stop) => ({ stop })),
    stop: Effect.fn("RunStopService.stop")(function* (from, alongside) {
      return yield* inTurn(
        Effect.gen(function* () {
          // Stopping again changes nothing, so only the first is a decision.
          const stopped = (yield* runGate.current) !== null;
          // A named way in, such as Telegram, is the actor itself, not what a device said.
          const named = (yield* DecisionActor).kind === "rule";
          const result = yield* stopAndSweep(from, true, alongside);
          if (!stopped) {
            yield* recordDecision({
              kind: "stop",
              outcome: "stopped",
              action: "Stop everything",
              ...(named ? {} : { saidToBe: from }),
            });
          }
          return result;
        }),
      );
    }),
    release: inTurn(
      Effect.gen(function* () {
        const stopped = (yield* runGate.current) !== null;
        yield* runGate.release;
        if (stopped) {
          yield* recordDecision({
            kind: "stop",
            outcome: "released",
            action: "Release the stop",
          });
        }
        return yield* state;
      }),
    ),
    finishStop: inTurn(
      Effect.flatMap(runGate.current, (stop) =>
        // An unreadable stop refuses new work, but may not be a stop at all: change nothing.
        stop === null || stop.unreadable === true
          ? Effect.void
          : // No session is live yet and the effect worker has not started, so nothing to wait for.
            stopAndSweep(stop.stoppedBy, false),
      ),
    ).pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logError("Could not finish a saved stop at startup", { cause }),
      ),
    ),
  });
});

export const layer = Layer.effect(RunStopService, make).pipe(Layer.provide(RunGate.layer));
