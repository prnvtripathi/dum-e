import { EnvironmentId, ThreadId } from "@dume/contracts/baseSchemas";
import type { RunStopReport } from "@dume/contracts/runStop";
import { describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  everythingStopped,
  runStopCounts,
  stopServerList,
  stopServers,
  type StopOutcome,
} from "./runStop.ts";

const id = (value: string) => EnvironmentId.make(value);

const report = (failures: RunStopReport["failures"] = []): RunStopReport => ({
  stoppedThreadIds: [ThreadId.make("a"), ThreadId.make("b")],
  heldMessages: 1,
  failures,
  pausedWorkflows: 3,
});

const environment = (
  name: string,
  overrides: Partial<Parameters<typeof stopServerList>[0][number]> = {},
) => ({
  environmentId: id(name),
  label: name,
  isPrimary: false,
  connected: true,
  supportsStop: true,
  denied: false,
  ...overrides,
});

const run = (input: Omit<Parameters<typeof stopServers>[0], "onOutcome" | "timeoutMs">) => {
  const outcomes = new Map<EnvironmentId, StopOutcome>();
  return stopServers({
    timeoutMs: 1_000,
    ...input,
    onOutcome: (environmentId, outcome) => outcomes.set(environmentId, outcome),
  }).pipe(Effect.as(outcomes));
};

describe("stopServerList", () => {
  it("names why a server cannot be asked, and puts this machine first", () => {
    expect(
      stopServerList([
        environment("old", { supportsStop: false }),
        environment("off", { connected: false }),
        environment("here", { isPrimary: true }),
        environment("readonly", { denied: true }),
      ]).map(({ label, reach }) => [label, reach]),
    ).toEqual([
      ["here", "ready"],
      ["old", "outdated"],
      ["off", "unreachable"],
      ["readonly", "forbidden"],
    ]);
  });
});

describe("stopServers", () => {
  const servers = stopServerList([
    environment("here", { isPrimary: true }),
    environment("vm"),
    environment("off", { connected: false }),
    environment("old", { supportsStop: false }),
  ]);
  const all = new Set(servers.map((server) => server.environmentId));

  it.effect("never reports everything stopped while a server is not", () =>
    Effect.gen(function* () {
      const outcomes = yield* run({
        servers,
        selected: all,
        stop: async (environmentId) =>
          environmentId === id("vm")
            ? { ok: true, report: report([{ kind: "thread", id: "t", message: "no" }]) }
            : { ok: true, report: report() },
      });
      expect(Object.fromEntries(outcomes)).toEqual({
        here: { state: "stopped" },
        vm: { state: "partial", failures: 1 },
        off: { state: "unreachable" },
        old: { state: "outdated" },
      });
      expect(everythingStopped([...outcomes.values()])).toBe(false);
    }),
  );

  it.effect("marks servers it was not asked to stop as not stopped", () =>
    Effect.gen(function* () {
      const stop = vi.fn(async () => ({ ok: true as const, report: report() }));
      const outcomes = yield* run({ servers, selected: new Set([id("here")]), stop });
      expect(outcomes.get(id("vm"))).toEqual({ state: "notAsked" });
      expect(stop).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("does not let a slow or failing server hold back the others", () =>
    Effect.gen(function* () {
      const outcomes = new Map<EnvironmentId, StopOutcome>();
      const done = yield* stopServers({
        servers: stopServerList([environment("slow"), environment("broken"), environment("ok")]),
        selected: new Set([id("slow"), id("broken"), id("ok")]),
        timeoutMs: 1_000,
        onOutcome: (environmentId, outcome) => outcomes.set(environmentId, outcome),
        stop: (environmentId) => {
          if (environmentId === id("slow")) return new Promise(() => {});
          if (environmentId === id("broken"))
            return Promise.resolve({ ok: false, message: "denied" });
          return Promise.resolve({ ok: true, report: report() });
        },
      }).pipe(Effect.forkChild);
      // The answered servers settle while the slow one is still out.
      yield* TestClock.adjust(1);
      expect(outcomes.get(id("slow"))).toEqual({ state: "stopping" });
      expect(outcomes.get(id("broken"))).toEqual({ state: "failed", message: "denied" });
      expect(outcomes.get(id("ok"))).toEqual({ state: "stopped" });
      yield* TestClock.adjust(1_000);
      yield* Fiber.join(done);
      expect(outcomes.get(id("slow"))).toEqual({ state: "timedOut" });
    }),
  );
});

describe("runStopCounts", () => {
  it("counts nothing until the server has reported", () => {
    const stop = { stoppedAt: "2027-01-01T00:00:00.000Z", stoppedBy: "x" };
    expect(runStopCounts(stop)).toBeNull();
    expect(runStopCounts({ ...stop, report: report() })).toEqual({
      threads: 2,
      heldMessages: 1,
      workflows: 3,
      failures: 0,
    });
  });
});
