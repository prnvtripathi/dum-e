import { CommandId, type ThreadId } from "@dume/contracts/baseSchemas";
import { routineSpan } from "@dume/shared/observability";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DecisionLog from "../decisionLog/DecisionLog.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as RunGate from "./RunGate.ts";
import * as RunLimits from "./RunLimits.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/**
 * Counts working time on the shared five-second tick, stops each thread that reached a limit with
 * the Stop a person would use, once, and starts what waited for a place among the running agents.
 */
export const makeSweep = Effect.gen(function* () {
  const runLimits = yield* RunLimits.make;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const runGate = yield* RunGate.RunGate;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const recordDecision = yield* DecisionLog.recorder;

  const stop = Effect.fn("RunLimitWorker.stop")(function* (pending: {
    readonly threadId: ThreadId;
    readonly hitAt: string;
    readonly title: string;
    readonly detail: string;
    readonly label: string;
  }) {
    const result = yield* threads.dispatch({
      type: "thread.stop",
      // One per limit reached, so a retry after a crash stops nothing twice.
      commandId: CommandId.make(`run-limit:${pending.hitAt}:${pending.threadId}`),
      threadId: pending.threadId,
      reason: `${pending.title}.`,
      notice: { title: pending.title, detail: pending.detail },
    });
    if (!result.replayed) {
      yield* recordDecision({
        kind: "run_limit",
        outcome: "limit_reached",
        action: pending.label,
        rule: "Run limit",
        actor: { kind: "rule", name: "Dum-E" },
        threadId: pending.threadId,
      });
    }
    yield* runLimits.markStopped(pending.threadId);
  });

  return Effect.fn("RunLimitWorker.sweep", { attributes: routineSpan })(function* () {
    yield* runLimits.countWorkingTime;
    // Stop everything has already ended the work, so nothing waits to start either.
    if ((yield* runGate.current) !== null) return yield* runLimits.clearAllWaits;
    yield* Effect.forEach(
      yield* runLimits.pendingStops,
      (pending) =>
        stop(pending).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not stop a thread at its run limit", {
              threadId: pending.threadId,
              cause,
            }),
          ),
        ),
      { discard: true },
    );
    yield* orchestrator.releaseAgentWaits;
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("run-limits", sweep());
  }),
).pipe(Layer.provide(RunGate.layer));
