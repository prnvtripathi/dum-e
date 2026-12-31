import { EnvironmentId, RunId, RuntimeRequestId, ThreadId } from "@dume/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@dume/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { presentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  buildOverview,
  nextOverviewRow,
  overviewPreviewRequest,
  type OverviewRow,
} from "./overview.ts";

const environmentId = EnvironmentId.make("env");
const NOW = "2026-06-20T12:00:00.000Z";
const hoursAgo = (hours: number) => DateTime.makeUnsafe(Date.parse(NOW) - hours * 60 * 60 * 1000);

function shell(id: string, overrides: Partial<OrchestrationV2ThreadShell> = {}) {
  const threadId = ThreadId.make(id);
  return presentThreadShell(environmentId, {
    ...v2ThreadShell,
    id: threadId,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    ...overrides,
  });
}

const run = (
  status: OrchestrationV2ThreadShell["status"],
  completedHoursAgo: number | null,
): Partial<OrchestrationV2ThreadShell> => ({
  latestRunId: RunId.make("run"),
  activeRunId: completedHoursAgo === null ? RunId.make("run") : null,
  status,
  latestRunStartedAt: hoursAgo((completedHoursAgo ?? 0) + 1),
  latestRunCompletedAt: completedHoursAgo === null ? null : hoursAgo(completedHoursAgo),
});

const request = (
  kind: "user_input" | "command",
  askedHoursAgo: number,
): Partial<OrchestrationV2ThreadShell> => ({
  ...run("running", null),
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make("request"),
    kind,
    createdAt: hoursAgo(askedHoursAgo),
  },
});

const ids = (rows: ReadonlyArray<OverviewRow>) => rows.map((row) => row.thread.id as string);
const overview = (...threads: Array<ReturnType<typeof shell>>) =>
  buildOverview(threads, { now: NOW });

describe("buildOverview", () => {
  it("lists a waiting approval and question, oldest first, failed last", () => {
    const result = overview(
      shell("failed", run("failed", 5)),
      shell("question", request("user_input", 1)),
      shell("approval", request("command", 2)),
    );
    expect(ids(result.needsYou)).toEqual(["approval", "question", "failed"]);
    expect(result.needsYou.map((row) => row.reason)).toEqual(["approval", "input", "failed"]);
    expect(result.needsYou[0]?.since).toBe(DateTime.formatIso(hoursAgo(2)));
  });

  it("leaves out archived, subagent and side chat threads", () => {
    const parent = ThreadId.make("parent");
    const result = overview(
      shell("archived", { ...run("completed", 1), archivedAt: hoursAgo(1) }),
      shell("subagent", {
        ...run("completed", 1),
        lineage: {
          rootThreadId: parent,
          parentThreadId: parent,
          relationshipToParent: "subagent",
        },
      }),
      shell("side", {
        ...run("completed", 1),
        lineage: {
          rootThreadId: parent,
          parentThreadId: parent,
          relationshipToParent: "fork",
          sideChat: true,
        },
      }),
    );
    expect([...result.needsYou, ...result.working, ...result.done]).toEqual([]);
  });

  it("keeps a snoozed or settled thread out of needsYou but lists a settled finished run under done", () => {
    const result = overview(
      shell("snoozed", {
        ...run("completed", 3),
        interactionMode: "plan",
        hasActionableProposedPlan: true,
        snoozedAt: hoursAgo(2),
        snoozedUntil: DateTime.makeUnsafe("2026-06-21T12:00:00.000Z"),
      }),
      shell("settled", { ...run("failed", 2), settledOverride: "settled" }),
    );
    expect(result.needsYou).toEqual([]);
    expect(ids(result.done)).toEqual(["settled", "snoozed"]);
    expect(result.done[0]?.reason).toBe("failed");
  });

  it("lists a ready plan under needsYou", () => {
    const result = overview(
      shell("plan", {
        ...run("completed", 1),
        interactionMode: "plan",
        hasActionableProposedPlan: true,
      }),
    );
    expect(result.needsYou.map((row) => row.reason)).toEqual(["plan"]);
  });

  it("moves a failed run to done once it has been visited", () => {
    const result = overview(shell("seen", { ...run("failed", 2), lastVisitedAt: hoursAgo(1) }));
    expect(result.needsYou).toEqual([]);
    expect(result.done.map((row) => row.reason)).toEqual(["failed"]);
  });

  it("puts a running thread under working", () => {
    const result = overview(shell("running", run("running", null)));
    expect(ids(result.working)).toEqual(["running"]);
    expect(result.working[0]?.since).toBe(DateTime.formatIso(hoursAgo(1)));
  });

  it("drops a run completed 25 hours before now and keeps one completed 23 hours before", () => {
    const result = overview(
      shell("old", run("completed", 25)),
      shell("recent", run("completed", 23)),
    );
    expect(ids(result.done)).toEqual(["recent"]);
  });

  it("does not date a waiting subagent's parent by its streaming updates", () => {
    const parent = presentThreadShell(
      environmentId,
      { ...shell("parent", run("running", null)).source, updatedAt: hoursAgo(0) },
      "user_input",
    );
    expect(overview(parent).needsYou[0]?.since).not.toBe(DateTime.formatIso(hoursAgo(0)));
  });

  it("keeps the earlier result of a thread whose latest scheduled check was quiet", () => {
    const result = overview(
      shell("scheduled", {
        ...run("completed", 1),
        latestRunQuiet: true,
        lastResultAt: hoursAgo(3),
        lastVisitedAt: hoursAgo(5),
      }),
      shell("always-quiet", { ...run("completed", 1), latestRunQuiet: true }),
    );
    expect(result.done.map((row) => [row.thread.id, row.since, row.unread])).toEqual([
      ["scheduled", DateTime.formatIso(hoursAgo(3)), true],
    ]);
  });

  it("marks a completion newer than lastVisitedAt as unread", () => {
    const result = overview(
      shell("unread", { ...run("completed", 1), lastVisitedAt: hoursAgo(2) }),
      shell("read", { ...run("completed", 3), lastVisitedAt: hoursAgo(2) }),
      shell("stopped", { ...run("interrupted", 4), lastVisitedAt: hoursAgo(5) }),
    );
    expect(result.done.map((row) => [row.thread.id, row.reason, row.unread])).toEqual([
      ["unread", "done", true],
      ["read", "done", false],
      ["stopped", "stopped", false],
    ]);
  });
});

describe("nextOverviewRow", () => {
  const unread = (id: string, completedHoursAgo: number) =>
    shell(id, { ...run("completed", completedHoursAgo), lastVisitedAt: hoursAgo(20) });
  const seen = (id: string, completedHoursAgo: number) =>
    shell(id, { ...run("completed", completedHoursAgo), lastVisitedAt: hoursAgo(0) });
  const question = shell("question", request("user_input", 1));
  const ref = (id: string) => ({ environmentId, threadId: ThreadId.make(id) });
  const next = (result: ReturnType<typeof overview>, current: string | null) =>
    nextOverviewRow(result, current === null ? null : ref(current))?.thread.id;

  it("walks needsYou then unread done, and wraps", () => {
    const result = overview(question, unread("first", 1), seen("read", 2), unread("second", 3));
    expect(next(result, null)).toBe("question");
    expect(next(result, "question")).toBe("first");
    expect(next(result, "first")).toBe("second");
    expect(next(result, "second")).toBe("question");
  });

  it("carries on from a result that opening it has marked read", () => {
    const result = overview(question, seen("first", 1), unread("second", 3));
    expect(next(result, "first")).toBe("second");
  });

  it("has nothing to open when nothing is waiting", () => {
    expect(next(overview(seen("read", 1)), "read")).toBeUndefined();
    expect(next(overview(), null)).toBeUndefined();
  });
});

describe("overviewPreviewRequest", () => {
  const wants = (result: ReturnType<typeof overview>) =>
    overviewPreviewRequest(result, environmentId).threads.map(
      (entry) => `${entry.threadId}:${entry.want}`,
    );

  it("asks for a request, an activity line or a message by reason", () => {
    const result = overview(
      shell("a-question", request("user_input", 1)),
      shell("b-plan", {
        ...run("completed", 1),
        interactionMode: "plan",
        hasActionableProposedPlan: true,
      }),
      shell("c-running", run("running", null)),
      shell("d-done", run("completed", 2)),
      shell("e-failed", { ...run("failed", 2), lastError: "boom" }),
      shell("f-failed-silently", run("failed", 2)),
    );
    expect(wants(result)).toEqual([
      "a-question:request",
      "b-plan:plan",
      "c-running:activity",
      "d-done:message",
      "f-failed-silently:message",
    ]);
  });

  it("leaves out other environments", () => {
    const result = overview(shell("done", run("completed", 2)));
    expect(overviewPreviewRequest(result, EnvironmentId.make("other")).threads).toEqual([]);
  });

  it("caps at 100 threads in page order", () => {
    const result = overview(
      ...Array.from({ length: 100 }, (_, index) =>
        shell(`done-${String(index).padStart(3, "0")}`, run("completed", 2)),
      ),
      shell("z-question", request("user_input", 1)),
    );
    const asked = wants(result);
    expect(asked).toHaveLength(100);
    expect(asked).toContain("z-question:request");
    expect(asked).not.toContain("done-099:message");
  });

  it("keeps the signature when only a working row's time moves", () => {
    const signature = (hours: number) =>
      overviewPreviewRequest(
        overview(
          shell("running", { ...run("running", null), latestRunStartedAt: hoursAgo(hours) }),
        ),
        environmentId,
      ).signature;
    expect(signature(1)).toBe(signature(2));
  });

  it("changes the signature when a row's state changes", () => {
    const signature = (hours: number) =>
      overviewPreviewRequest(overview(shell("done", run("completed", hours))), environmentId)
        .signature;
    expect(signature(1)).not.toBe(signature(2));
  });
});
