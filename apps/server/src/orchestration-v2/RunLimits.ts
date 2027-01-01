import type { CommandId, RunId, ThreadId } from "@dume/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ConversationMessage,
} from "@dume/contracts/orchestrationV2";
import type { RunLimitsSettings } from "@dume/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSettings from "../serverSettings.ts";
import * as RunLimitLifts from "./RunLimitLifts.ts";

export type RunLimit = "time" | "turns" | "tokens" | "agents";

/** The limits that stop a thread. At the agent limit work only waits or is refused. */
type ThreadLimit = Exclude<RunLimit, "agents">;

/** A tick longer than this is a server that slept or stalled, not an agent that worked. */
const MAX_TICK_MS = 30_000;

type MessageOrigin = Pick<
  OrchestrationV2ConversationMessage,
  "createdBy" | "creationSource" | "notification" | "delegatedCompletion" | "scheduledTaskId"
> & {
  readonly restartContinuationOfRunId?: unknown;
  readonly usageLimitContinuationOfRunId?: unknown;
  readonly idleCompaction?: unknown;
};

/** A message a person wrote, which starts a thread's counts again. */
export const isPersonMessage = (message: MessageOrigin): boolean =>
  message.createdBy === "user" &&
  message.scheduledTaskId === undefined &&
  message.notification === undefined &&
  message.delegatedCompletion === undefined &&
  message.restartContinuationOfRunId === undefined;

/**
 * A wake nobody is waiting on, so a limit holds it in the queue rather than refusing it: there is
 * no caller to tell, and a refused one would be lost. One held only for a place among the running
 * agents starts by itself when one frees.
 */
export const isAutomaticWake = (
  message: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
): boolean =>
  message.notification !== undefined ||
  message.delegatedCompletion !== undefined ||
  message.restartContinuationOfRunId !== undefined ||
  message.usageLimitContinuationOfRunId !== undefined ||
  message.creationSource === "provider";

export interface RunLimitHit {
  readonly limit: RunLimit;
  /** The limit and its value, as the decision log names it. */
  readonly label: string;
  readonly title: string;
  readonly detail: string;
  /** The agent limit's detail for a message that waits, where `detail` answers a caller. */
  readonly waitingDetail?: string;
}

const count = (value: number, unit: string) => `${value} ${unit}${value === 1 ? "" : "s"}`;
const ASK = "Send a message in this thread to start the count again, or change it in Settings.";

const describeRunLimit = (limit: RunLimit, settings: RunLimitsSettings): RunLimitHit => {
  switch (limit) {
    case "time":
      return {
        limit,
        label: `Working time, ${count(settings.workingMinutes, "minute")}`,
        title: "Working time limit reached",
        detail: `This thread worked for ${count(settings.workingMinutes, "minute")} since your last message, which is the limit. ${ASK}`,
      };
    case "turns":
      return {
        limit,
        label: `Turns without you, ${count(settings.turns, "turn")}`,
        title: "Turn limit reached",
        detail: `${count(settings.turns, "turn")} started without you since your last message, which is the limit. ${ASK}`,
      };
    case "tokens":
      return {
        limit,
        label: `Tokens, ${count(settings.tokens, "token")}`,
        title: "Token limit reached",
        detail: `This thread used ${count(settings.tokens, "token")} or more since your last message, which is the limit. ${ASK}`,
      };
    case "agents":
      return {
        limit,
        label: `Agents at once, ${count(settings.agents, "agent")}`,
        title: "Agent limit reached",
        detail: `${count(settings.agents, "agent")} already running on this server, which is the limit. Start this again when one finishes, or change the limit in Settings.`,
        waitingDetail: `${count(settings.agents, "agent")} already running on this server, which is the limit. This thread goes on by itself when one finishes, or change the limit in Settings.`,
      };
  }
};

interface Row {
  readonly since: string;
  readonly turns: number;
  readonly working_ms: number;
  readonly hit: RunLimit | null;
}

/** Milliseconds of [start, end) not covered by any of `waits`. */
function uncovered(start: number, end: number, waits: ReadonlyArray<readonly [number, number]>) {
  let cursor = start;
  let total = 0;
  for (const [from, to] of waits.toSorted((left, right) => left[0] - right[0])) {
    if (to <= cursor || from >= end) continue;
    if (from > cursor) total += from - cursor;
    cursor = to;
  }
  return total + Math.max(0, end - cursor);
}

/**
 * The counts behind the run limits. They are kept in the database, so a restart keeps them, and only
 * the server writes them.
 */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const lifts = yield* RunLimitLifts.make;
  const settings = settingsService.getSettings.pipe(
    Effect.map(({ runLimits }) => runLimits),
    Effect.orDie,
  );
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const read = (threadId: ThreadId) =>
    sql<Row>`SELECT since, turns, working_ms, hit FROM run_limits WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows[0]),
      Effect.orDie,
    );

  /** The server's limits as they hold for one thread. */
  const limitsOf = (threadId: ThreadId) =>
    Effect.zipWith(settings, lifts.until(threadId), (limits, lifted) =>
      lifted === undefined ? limits : { ...limits, workingMinutes: 0, turns: 0 },
    );

  /** A person wrote to the thread, so its counts start again. */
  const reset = Effect.fn("RunLimits.reset")(function* (threadId: ThreadId) {
    yield* sql`
      INSERT OR REPLACE INTO run_limits (thread_id, since, turns, working_ms, stopped)
      VALUES (${threadId}, ${yield* nowIso}, 0, 0, 0)
    `.pipe(Effect.orDie);
  });

  /** A turn is starting without a person, so no limit holds the thread now. */
  const countTurn = Effect.fn("RunLimits.countTurn")(function* (threadId: ThreadId) {
    yield* sql`
      INSERT INTO run_limits (thread_id, since, turns) VALUES (${threadId}, ${yield* nowIso}, 1)
      ON CONFLICT (thread_id) DO UPDATE SET turns = turns + 1, hit = NULL, stopped = 0
    `.pipe(Effect.orDie);
  });

  /**
   * Tokens the thread's finished turns reported since `since`. Turns that reported none add nothing:
   * an unknown count is neither zero use nor over the limit.
   */
  const tokensUsed = (threadId: ThreadId, since: string) =>
    sql<{ readonly tokens: number | null }>`
      SELECT SUM(
        COALESCE(json_extract(payload_json, '$.turnTokenUsage.inputTokens'), 0)
        + COALESCE(json_extract(payload_json, '$.turnTokenUsage.outputTokens'), 0)
        + COALESCE(json_extract(payload_json, '$.turnTokenUsage.otherUsage.inputTokens'), 0)
        + COALESCE(json_extract(payload_json, '$.turnTokenUsage.otherUsage.outputTokens'), 0)
      ) AS tokens
      FROM orchestration_v2_projection_provider_turns
      WHERE thread_id = ${threadId} AND completed_at >= ${since}
    `.pipe(
      Effect.map((rows) => rows[0]?.tokens ?? 0),
      Effect.orDie,
    );

  /** The per-thread limit that keeps a turn from starting without a person, if any. */
  const reached = Effect.fn("RunLimits.reached")(function* (threadId: ThreadId) {
    const row = yield* read(threadId);
    if (row === undefined) return undefined;
    const limits = yield* limitsOf(threadId);
    if (limits.workingMinutes > 0 && row.working_ms >= limits.workingMinutes * 60_000) {
      return describeRunLimit("time", limits);
    }
    if (limits.turns > 0 && row.turns >= limits.turns) return describeRunLimit("turns", limits);
    if (limits.tokens > 0 && (yield* tokensUsed(threadId, row.since)) >= limits.tokens) {
      return describeRunLimit("tokens", limits);
    }
    return undefined;
  });

  // Two threads could both see the last free place, so a place is held until its start commits.
  const places = yield* Semaphore.make(1);
  const held = new Map<CommandId, Set<ThreadId>>();

  /** Threads with an agent running, plus the places taken by starts not yet committed. */
  const runningThreads = Effect.gen(function* () {
    const rows = yield* sql<{ readonly threadId: ThreadId }>`
      SELECT DISTINCT r.thread_id AS "threadId"
      FROM orchestration_v2_projection_runs r INDEXED BY orchestration_v2_projection_runs_live_idx
      CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
      WHERE r.status IN ('preparing', 'starting', 'running')
        AND t.deleted_at IS NULL
        AND NOT (
          COALESCE(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') = 'subagent'
          AND COALESCE(json_extract(t.payload_json, '$.creationSource'), '') = 'provider'
        )
    `.pipe(Effect.orDie);
    const running = new Set(rows.map((row) => row.threadId));
    for (const threadIds of held.values()) for (const id of threadIds) running.add(id);
    return running;
  });

  /**
   * Takes a place among the running agents for `threadId`, held under `commandId` until `release`.
   * Returns the limit when there is none. A thread already running keeps its own place.
   */
  const admit = (threadId: ThreadId, commandId: CommandId) =>
    places.withPermit(
      Effect.gen(function* () {
        const limits = yield* settings;
        if (limits.agents === 0) return undefined;
        const running = yield* runningThreads;
        if (!running.has(threadId) && running.size >= limits.agents) {
          return describeRunLimit("agents", limits);
        }
        held.set(commandId, new Set(held.get(commandId)).add(threadId));
        return undefined;
      }),
    );

  const hasPlace = Effect.gen(function* () {
    const limits = yield* settings;
    return limits.agents === 0 || (yield* runningThreads).size < limits.agents;
  });

  /** Records that a held message waits only for a place, so it starts by itself. */
  const addWait = (threadId: ThreadId, runId: RunId, requestedAt: DateTime.Utc) =>
    sql`
      INSERT OR IGNORE INTO run_limit_waits (run_id, thread_id, requested_at)
      VALUES (${runId}, ${threadId}, ${DateTime.formatIso(requestedAt)})
    `.pipe(Effect.asVoid, Effect.orDie);

  /** Every waiting message, oldest first. */
  const waits = sql<{ readonly threadId: ThreadId; readonly runId: RunId }>`
    SELECT thread_id AS "threadId", run_id AS "runId" FROM run_limit_waits
    ORDER BY requested_at, run_id
  `.pipe(Effect.orDie);

  const removeWait = (runId: RunId) =>
    sql`DELETE FROM run_limit_waits WHERE run_id = ${runId}`.pipe(Effect.asVoid, Effect.orDie);

  /** Something else holds or releases the thread's queue now. */
  const clearWaits = (threadId: ThreadId) =>
    sql`DELETE FROM run_limit_waits WHERE thread_id = ${threadId}`.pipe(
      Effect.asVoid,
      Effect.orDie,
    );

  const clearAllWaits = sql`DELETE FROM run_limit_waits`.pipe(Effect.asVoid, Effect.orDie);

  /** Whether to write the agent limit notice: once until a person writes to the thread again. */
  const tellAgentWait = Effect.fn("RunLimits.tellAgentWait")(function* (threadId: ThreadId) {
    const rows = yield* sql`
      INSERT INTO run_limits (thread_id, since, told_agents) VALUES (${threadId}, ${yield* nowIso}, 1)
      ON CONFLICT (thread_id) DO UPDATE SET told_agents = 1 WHERE told_agents = 0
      RETURNING thread_id
    `.pipe(Effect.orDie);
    return rows.length > 0;
  });

  const release = (commandId: CommandId) => Effect.sync(() => void held.delete(commandId));

  /** Records that a per-thread limit was reached, so the thread gets its Stop. */
  const markHit = Effect.fn("RunLimits.markHit")(function* (
    threadId: ThreadId,
    limit: ThreadLimit,
  ) {
    const now = yield* nowIso;
    yield* sql`
      INSERT INTO run_limits (thread_id, since, hit, hit_at)
      VALUES (${threadId}, ${now}, ${limit}, ${now})
      ON CONFLICT (thread_id) DO UPDATE SET hit = ${limit}, hit_at = ${now}, stopped = 0
      WHERE hit IS NULL
    `.pipe(Effect.orDie);
  });

  /** Threads whose limit was reached and still need their Stop. */
  const pendingStops = Effect.gen(function* () {
    const rows = yield* sql<{
      readonly threadId: ThreadId;
      readonly hitAt: string;
      readonly hit: RunLimit;
    }>`
      SELECT l.thread_id AS "threadId", l.hit_at AS "hitAt", l.hit FROM run_limits l
      CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = l.thread_id
      WHERE l.hit IS NOT NULL AND l.stopped = 0 AND t.deleted_at IS NULL
    `.pipe(Effect.orDie);
    const limits = yield* settings;
    return rows.map((row) => ({ ...row, ...describeRunLimit(row.hit, limits) }));
  });

  const markStopped = (threadId: ThreadId) =>
    sql`UPDATE run_limits SET stopped = 1 WHERE thread_id = ${threadId}`.pipe(
      Effect.asVoid,
      Effect.orDie,
    );

  let countedThrough: number | undefined;
  /**
   * Adds the time each thread's agent worked since the last call, less the time it waited for a
   * person, and marks the threads now over their limit. Time the server was down or asleep is not
   * counted.
   */
  const countWorkingTime = Effect.gen(function* () {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const from = Math.max(countedThrough ?? now, now - MAX_TICK_MS);
    countedThrough = now;
    if (from >= now) return;
    const fromIso = DateTime.formatIso(DateTime.makeUnsafe(from));
    // Live runs and runs that ended since the last count, each read from its own index. A
    // provider's own subagents run inside their parent's turn, so only the parent's time counts.
    const runs = yield* sql<{
      readonly threadId: ThreadId;
      readonly startedAt: string;
      readonly completedAt: string | null;
    }>`
      SELECT r.thread_id AS "threadId",
        json_extract(r.payload_json, '$.startedAt') AS "startedAt",
        r.completed_at AS "completedAt"
      FROM (
        SELECT thread_id, payload_json, completed_at
        FROM orchestration_v2_projection_runs INDEXED BY orchestration_v2_projection_runs_live_idx
        WHERE status IN ('preparing', 'starting', 'running')
        UNION ALL
        SELECT thread_id, payload_json, completed_at
        FROM orchestration_v2_projection_runs
        WHERE completed_at > ${fromIso} AND status NOT IN ('preparing', 'starting', 'running')
      ) r
      CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
      WHERE json_extract(r.payload_json, '$.startedAt') IS NOT NULL
        AND t.deleted_at IS NULL
        AND NOT (
          COALESCE(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') = 'subagent'
          AND COALESCE(json_extract(t.payload_json, '$.creationSource'), '') = 'provider'
        )
    `.pipe(Effect.orDie);
    const worked = new Map<ThreadId, number>();
    for (const run of runs) {
      const start = Math.max(Date.parse(run.startedAt), from);
      const end = run.completedAt === null ? now : Math.min(Date.parse(run.completedAt), now);
      if (end <= start) continue;
      const requests = yield* sql<{
        readonly createdAt: string;
        readonly resolvedAt: string | null;
      }>`
        SELECT created_at AS "createdAt", resolved_at AS "resolvedAt"
        FROM orchestration_v2_projection_runtime_requests
        WHERE thread_id = ${run.threadId} AND (status = 'pending' OR resolved_at > ${fromIso})
      `.pipe(Effect.orDie);
      const active = uncovered(
        start,
        end,
        requests.map((request) => [
          Date.parse(request.createdAt),
          request.resolvedAt === null ? now : Date.parse(request.resolvedAt),
        ]),
      );
      worked.set(run.threadId, (worked.get(run.threadId) ?? 0) + active);
    }
    for (const [threadId, ms] of worked) {
      if (ms <= 0) continue;
      const limits = yield* limitsOf(threadId);
      const [row] = yield* sql<{ readonly working_ms: number }>`
        INSERT INTO run_limits (thread_id, since, working_ms)
        VALUES (${threadId}, ${fromIso}, ${Math.round(ms)})
        ON CONFLICT (thread_id) DO UPDATE SET working_ms = working_ms + ${Math.round(ms)}
        RETURNING working_ms
      `.pipe(Effect.orDie);
      if (limits.workingMinutes > 0 && (row?.working_ms ?? 0) >= limits.workingMinutes * 60_000) {
        yield* markHit(threadId, "time");
      }
    }
  });

  return {
    reset,
    countTurn,
    reached,
    admit,
    release,
    hasPlace,
    addWait,
    waits,
    removeWait,
    clearWaits,
    clearAllWaits,
    tellAgentWait,
    markHit,
    pendingStops,
    markStopped,
    countWorkingTime,
  };
});
