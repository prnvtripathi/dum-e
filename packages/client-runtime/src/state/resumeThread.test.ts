import { PlanId } from "@dume/contracts/baseSchemas";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@dume/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import { findPlanFirstBlocker, holdsSavingMode, resolveInteractionMode } from "./planFirst.ts";
import { resumeThread } from "./resumeThread.ts";
import {
  buildPlanImplementationPrompt,
  buildPlanImplementationThreadTitle,
  findPlanImplementBlock,
  latestProposedPlan,
  resolvePlanCardState,
} from "./planImplement.ts";

const runId = RunId.make("run-limited");
const failure = AsyncResult.failure(Cause.fail(new Error("not connected")));

function setup(options: { readonly startTurnFails?: boolean } = {}) {
  const calls: Array<{ readonly command: string; readonly input: unknown }> = [];
  const record =
    (command: string, fails = false) =>
    async (request: { readonly input: unknown }) => {
      calls.push({ command, input: request.input });
      return fails ? failure : AsyncResult.success(undefined);
    };
  const base = {
    thread: {
      environmentId: EnvironmentId.make("env"),
      id: ThreadId.make("thread"),
      runtimeMode: "full-access",
      interactionMode: "default",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    modelSelection: null,
    messageId: MessageId.make("message"),
    createdAt: "2026-10-30T00:00:00.000Z",
    setRuntimeMode: record("setRuntimeMode"),
    setInteractionMode: record("setInteractionMode"),
    startTurn: record("startTurn", options.startTurnFails),
    resumeQueue: record("resumeQueue"),
  } as const;
  return { calls, base };
}

describe("resumeThread", () => {
  it("continues the limited run before resuming its held queue", async () => {
    const { calls, base } = setup();
    const result = await resumeThread({ ...base, resumableRunId: runId, queueHeld: true });

    expect(result._tag).toBe("Success");
    expect(calls.map((call) => call.command)).toEqual(["startTurn", "resumeQueue"]);
    expect(calls[0]?.input).toMatchObject({
      manualContinuationOfRunId: runId,
      dispatchMode: "start",
    });
  });

  it("does not resume the queue when the continuation fails", async () => {
    const { calls, base } = setup({ startTurnFails: true });
    const result = await resumeThread({ ...base, resumableRunId: runId, queueHeld: true });

    expect(result).toBe(failure);
    expect(calls.map((call) => call.command)).toEqual(["startTurn"]);
  });

  it("saves changed modes to the thread before continuing", async () => {
    const { calls, base } = setup();
    await resumeThread({
      ...base,
      runtimeMode: "approval-required",
      interactionMode: "plan",
      resumableRunId: runId,
      queueHeld: false,
    });

    expect(calls.map((call) => call.command)).toEqual([
      "setRuntimeMode",
      "setInteractionMode",
      "startTurn",
    ]);
  });

  it("resumes a held queue directly when no run needs continuing", async () => {
    const { calls, base } = setup();
    await resumeThread({ ...base, resumableRunId: null, queueHeld: true });

    expect(calls.map((call) => call.command)).toEqual(["resumeQueue"]);
  });
});

describe("plan first", () => {
  it("follows the started thread over a leftover draft choice", () => {
    const planning = { interactionMode: "plan" } as const;
    const building = { interactionMode: "default" } as const;

    expect(
      resolveInteractionMode({ serverThread: planning, savingMode: null, draftMode: "default" }),
    ).toBe("plan");
    expect(
      resolveInteractionMode({ serverThread: building, savingMode: null, draftMode: "plan" }),
    ).toBe("default");
    expect(
      resolveInteractionMode({ serverThread: planning, savingMode: "default", draftMode: null }),
    ).toBe("default");
    expect(
      resolveInteractionMode({ serverThread: null, savingMode: null, draftMode: "plan" }),
    ).toBe("plan");
    expect(
      resolveInteractionMode({ serverThread: undefined, savingMode: null, draftMode: null }),
    ).toBe("default");
  });

  it("keeps the switch's pick until the shell has the save, then follows the server", () => {
    // No reply yet.
    expect(holdsSavingMode({ savedSequence: null, shellSequence: 9 })).toBe(true);
    // Replied, but the thread's update is still on its way.
    expect(holdsSavingMode({ savedSequence: 10, shellSequence: 9 })).toBe(true);
    expect(holdsSavingMode({ savedSequence: 10, shellSequence: null })).toBe(true);
    // Caught up, or past it after another client's change.
    expect(holdsSavingMode({ savedSequence: 10, shellSequence: 10 })).toBe(false);
    expect(holdsSavingMode({ savedSequence: 10, shellSequence: 11 })).toBe(false);
  });

  it("holds a planning send for any agent that cannot plan", () => {
    const plans = { planFirst: "asks" } as const;
    const cannot = {};

    expect(findPlanFirstBlocker("default", [cannot, undefined])).toBeNull();
    expect(findPlanFirstBlocker("plan", [plans, { planFirst: "requested" }])).toBeNull();
    expect(findPlanFirstBlocker("plan", [plans, cannot])).toEqual({ provider: cannot });
    // An agent this client has not heard about is not assumed to plan.
    expect(findPlanFirstBlocker("plan", [undefined])).toEqual({ provider: undefined });
  });

  it("continues a planning thread without leaving plan mode", async () => {
    const { calls, base } = setup();
    await resumeThread({
      ...base,
      thread: { ...base.thread, interactionMode: "plan" },
      interactionMode: "plan",
      resumableRunId: runId,
      queueHeld: false,
    });

    expect(calls.map((call) => call.command)).toEqual(["startTurn"]);
    expect(calls[0]?.input).toMatchObject({ interactionMode: "plan" });
  });
});

describe("plan implement", () => {
  const plan = (id: string, status: string, kind = "proposed_plan") => ({
    id: PlanId.make(id),
    kind,
    status,
  });

  it("offers only the newest plan, and keeps it while the next one is being written", () => {
    const latest = latestProposedPlan([
      plan("old", "active"),
      plan("new", "active"),
      plan("writing", "draft"),
      plan("todos", "active", "todo_list"),
    ]);
    expect(latest?.id).toBe("new");
    const state = (id: string, status: string) =>
      resolvePlanCardState({
        planId: PlanId.make(id),
        status,
        latestPlanId: latest?.id ?? null,
      });
    expect(state("new", "active")).toBe("implement");
    expect(state("old", "active")).toBe("replaced");
    expect(state("old", "superseded")).toBe("replaced");
    expect(state("new", "completed")).toBe("implemented");
    expect(state("writing", "draft")).toBeNull();
  });

  it("waits for permission, a connection, an idle thread with no queue, and an agent", () => {
    const ready = {
      canOperate: true,
      connected: true,
      working: false,
      runs: [{ status: "completed" }],
      providerAvailable: true,
    };
    expect(findPlanImplementBlock(ready)).toBeNull();
    expect(findPlanImplementBlock({ ...ready, canOperate: false })).toBe("permission");
    expect(findPlanImplementBlock({ ...ready, connected: false })).toBe("disconnected");
    expect(findPlanImplementBlock({ ...ready, working: true })).toBe("working");
    expect(findPlanImplementBlock({ ...ready, runs: [{ status: "queued" }] })).toBe("working");
    expect(findPlanImplementBlock({ ...ready, providerAvailable: false })).toBe("provider");
  });

  it("sends the plan behind the prefix that prompt history skips", () => {
    expect(buildPlanImplementationPrompt("\n# Add export\n\nSteps.\n")).toBe(
      "PLEASE IMPLEMENT THIS PLAN:\n# Add export\n\nSteps.",
    );
    expect(buildPlanImplementationThreadTitle("# Add export")).toBe("Implement Add export");
    expect(buildPlanImplementationThreadTitle("Steps only.")).toBe("Implement plan");
  });
});
