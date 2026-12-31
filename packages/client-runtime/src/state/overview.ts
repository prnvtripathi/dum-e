import type { EnvironmentId } from "@dume/contracts/baseSchemas";
import type { ScopedThreadRef } from "@dume/contracts/environment";
import {
  THREAD_PREVIEWS_MAX,
  type OrchestrationGetThreadPreviewsInput,
  type ThreadPreviewWant,
} from "@dume/contracts/threadPreview";
import * as DateTime from "effect/DateTime";

import {
  resolveThreadWorkingStartedAt,
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "./models.ts";
import {
  effectiveSnoozed,
  hasUnseenPermissionDenial,
  hasUnseenRunFailure,
} from "./threadSettled.ts";
import { hasUnseenCompletion, resolveThreadListStatus } from "./threadStatus.ts";

export type OverviewReason =
  | "approval"
  | "input"
  | "action"
  | "plan"
  | "failed"
  | "working"
  | "done"
  | "stopped";

export interface OverviewRow {
  readonly thread: EnvironmentThreadShell;
  readonly reason: OverviewReason;
  readonly since: string | null;
  readonly unread: boolean;
}

export interface Overview {
  readonly needsYou: ReadonlyArray<OverviewRow>;
  readonly working: ReadonlyArray<OverviewRow>;
  readonly done: ReadonlyArray<OverviewRow>;
}

const DONE_WINDOW_MS = 24 * 60 * 60 * 1000;

type Placement = { readonly section: keyof Overview; readonly row: OverviewRow };

function place(thread: EnvironmentThreadShell, now: string): Placement | null {
  if (thread.archivedAt !== null || thread.deletedAt !== null) return null;
  if (thread.lineage.relationshipToParent === "subagent" || thread.lineage.sideChat === true) {
    return null;
  }

  const at = (
    section: keyof Overview,
    reason: OverviewReason,
    since: string | null,
    unread = false,
  ): Placement => ({ section, row: { thread, reason, since, unread } });

  const completedAt = thread.latestRun?.completedAt ?? null;
  const status = resolveThreadListStatus(thread);
  const canNeedYou = thread.settledOverride !== "settled" && !effectiveSnoozed(thread, { now });

  if (canNeedYou) {
    if (status === "approval" || status === "input" || status === "action") {
      const asked = thread.source.pendingRuntimeRequest;
      return at(
        "needsYou",
        status,
        asked
          ? DateTime.formatIso(asked.createdAt)
          : (thread.pendingUserInputAt ?? completedAt ?? thread.updatedAt),
      );
    }
    if (
      thread.interactionMode === "plan" &&
      thread.hasActionableProposedPlan &&
      !threadRuntimeIsActive(thread.runtime)
    ) {
      return at("needsYou", "plan", completedAt);
    }
    if (hasUnseenRunFailure(thread)) return at("needsYou", "failed", completedAt);
    if (hasUnseenPermissionDenial(thread)) return at("needsYou", "action", completedAt);
  }

  if (
    status === "preparing" ||
    status === "working" ||
    status === "waiting" ||
    status === "connecting" ||
    status === "reconnecting" ||
    status === "offline"
  ) {
    return at(
      "working",
      "working",
      resolveThreadWorkingStartedAt(thread) ?? thread.latestRun?.requestedAt ?? null,
    );
  }

  if (completedAt === null || thread.source.latestRunQuiet === true) return null;
  if (Date.parse(now) - Date.parse(completedAt) > DONE_WINDOW_MS) return null;
  const run = thread.latestRun?.status;
  const reason =
    run === "failed"
      ? "failed"
      : run === "interrupted" || run === "cancelled" || run === "rolled_back"
        ? "stopped"
        : "done";
  return at("done", reason, completedAt, hasUnseenCompletion(thread));
}

const time = (row: OverviewRow) => (row.since === null ? 0 : Date.parse(row.since));
const byId = (a: OverviewRow, b: OverviewRow) => a.thread.id.localeCompare(b.thread.id);
const oldestFirst = (a: OverviewRow, b: OverviewRow) => time(a) - time(b) || byId(a, b);
const newestFirst = (a: OverviewRow, b: OverviewRow) => time(b) - time(a) || byId(a, b);
const failedLast = (a: OverviewRow, b: OverviewRow) =>
  Number(a.reason === "failed") - Number(b.reason === "failed") || oldestFirst(a, b);

export function buildOverview(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  options: { readonly now: string },
): Overview {
  const sections: Record<keyof Overview, OverviewRow[]> = {
    needsYou: [],
    working: [],
    done: [],
  };
  for (const thread of threads) {
    const placement = place(thread, options.now);
    if (placement) sections[placement.section].push(placement.row);
  }
  sections.needsYou.sort(failedLast);
  sections.working.sort(oldestFirst);
  sections.done.sort(newestFirst);
  return sections;
}

export function overviewWalkOrder(overview: Overview): ReadonlyArray<OverviewRow> {
  return [...overview.needsYou, ...overview.done.filter((row) => row.unread)];
}

export function nextOverviewRow(
  rows: ReadonlyArray<OverviewRow>,
  current: ScopedThreadRef | null,
): OverviewRow | null {
  const index = rows.findIndex(
    (row) =>
      row.thread.id === current?.threadId && row.thread.environmentId === current.environmentId,
  );
  return rows[(index + 1) % rows.length] ?? null;
}

function previewWant(row: OverviewRow): ThreadPreviewWant | null {
  switch (row.reason) {
    case "approval":
    case "input":
    case "action":
      return "request";
    case "plan":
      return "plan";
    case "working":
      return "activity";
    case "failed":
      // The error is already on the client.
      return row.thread.runtime?.lastError ? null : "message";
    default:
      return "message";
  }
}

/** What to ask one environment for, and a signature that changes when a listed row's state does. */
export function overviewPreviewRequest(
  overview: Overview,
  environmentId: EnvironmentId,
): {
  readonly threads: OrchestrationGetThreadPreviewsInput["threads"];
  readonly signature: string;
} {
  const wanted = [...overview.needsYou, ...overview.working, ...overview.done]
    .flatMap((row) => {
      const want = row.thread.environmentId === environmentId ? previewWant(row) : null;
      return want === null ? [] : [{ row, want }];
    })
    .slice(0, THREAD_PREVIEWS_MAX)
    // Reordered rows must not read as a new request.
    .sort((a, b) => byId(a.row, b.row));
  return {
    threads: wanted.map(({ row, want }) => ({ threadId: row.thread.id, want })),
    signature: wanted
      .map(({ row, want }) =>
        [row.thread.id, want, row.reason === "working" ? "" : row.since].join(":"),
      )
      .join(","),
  };
}
