import { type ProjectId, ThreadId } from "@dume/contracts/baseSchemas";
import {
  DECISION_LOG_ACTION_MAX,
  DECISION_LOG_ANSWER_MAX,
  DECISION_LOG_KEEP_DAYS,
  DECISION_LOG_KEEP_ENTRIES,
  DECISION_LOG_PAGE,
  type DecisionActorKind,
  type DecisionKind,
  DecisionLogError,
  type DecisionLogListInput,
  type DecisionLogListResult,
  type DecisionOutcome,
} from "@dume/contracts/decisionLog";
import { makeDrainableWorker } from "@dume/shared/DrainableWorker";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { DecisionActor } from "./DecisionActor.ts";
import { removeSecrets, shorten } from "./redact.ts";

export interface DecisionInput {
  readonly kind: DecisionKind;
  readonly outcome: DecisionOutcome;
  /** The command, question or change. Secrets are removed here, not by the caller. */
  readonly action: string;
  readonly answer?: string | undefined;
  readonly rule?: string | undefined;
  /** Overrides the entry point's actor, for a decision a rule made. */
  readonly actor?: DecisionActor | undefined;
  readonly saidToBe?: string | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly threadId?: ThreadId | undefined;
  /** Names the project where only a folder is known. */
  readonly cwd?: string | undefined;
  readonly runId?: string | undefined;
  readonly requestId?: string | undefined;
  /** When it was decided, if that was before now. */
  readonly at?: DateTime.Utc | undefined;
}

/** Who is deciding here: the entry point's actor, or the agent whose tool call this is. */
export const currentActor = Effect.gen(function* () {
  const actor = yield* DecisionActor;
  if (actor.kind !== "unknown") return actor;
  const invocation = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  if (Option.isNone(invocation)) return actor;
  const { thread, client } = invocation.value;
  return {
    kind: "agent",
    ...(thread !== undefined
      ? { threadId: thread.threadId }
      : client === undefined
        ? {}
        : { name: client.label }),
  } satisfies DecisionActor;
});

export class DecisionLog extends Context.Service<
  DecisionLog,
  {
    /** Queues the entry. It never fails and never waits for the database. */
    readonly record: (input: DecisionInput) => Effect.Effect<void>;
    readonly list: (
      input: DecisionLogListInput,
    ) => Effect.Effect<DecisionLogListResult, DecisionLogError>;
    /** Removes entries past their age or past the number kept. */
    readonly prune: Effect.Effect<void>;
    /** Resolves once every queued entry is saved or has failed. */
    readonly drain: Effect.Effect<void>;
  }
>()("dume/decisionLog/DecisionLog") {}

interface Queued {
  readonly input: DecisionInput;
  readonly actor: DecisionActor;
  readonly at: DateTime.Utc;
}

interface EntryRow {
  readonly id: number;
  readonly at: string;
  readonly kind: DecisionKind;
  readonly outcome: DecisionOutcome;
  readonly action: string;
  readonly answer: string | null;
  readonly shortened: number;
  readonly rule: string | null;
  readonly actorKind: DecisionActorKind;
  readonly actorName: string | null;
  readonly actorSessionId: string | null;
  readonly actorThreadId: string | null;
  readonly saidToBe: string | null;
  readonly count: number;
  readonly projectId: string | null;
  readonly projectName: string | null;
  readonly threadId: string | null;
  readonly threadTitle: string | null;
  readonly threadExists: number;
  readonly runId: string | null;
  readonly requestId: string | null;
}

const BLOCK_REPEAT = { minutes: 1 };
const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const clean = (value: string | null | undefined) =>
    value === undefined || value === null ? null : removeSecrets(value);

  const threadNames = (threadId: ThreadId) =>
    sql<{ title: string; projectId: string; projectName: string | null; runId: string | null }>`
      SELECT
        thread.title AS "title",
        json_extract(thread.payload_json, '$.workflowRun.runId') AS "runId",
        thread.project_id AS "projectId",
        project.title AS "projectName"
      FROM orchestration_v2_projection_threads AS thread
      LEFT JOIN projection_projects AS project ON project.project_id = thread.project_id
      WHERE thread.thread_id = ${threadId}
    `.pipe(Effect.map(([row]) => row));

  /** The project whose folder, or one of whose worktrees, `cwd` is. */
  const projectOfFolder = (cwd: string | undefined) =>
    cwd === undefined
      ? Effect.succeed(null)
      : sql<{ projectId: string }>`
          SELECT project_id AS "projectId" FROM projection_projects
          WHERE workspace_root = ${cwd}
          UNION ALL
          SELECT project_id AS "projectId" FROM orchestration_v2_projection_threads
          WHERE json_extract(payload_json, '$.worktreePath') = ${cwd}
          LIMIT 1
        `.pipe(Effect.map(([row]) => row?.projectId ?? null));

  /** A workflow run's project, from one of its step threads. */
  const projectOfRun = (runId: string | undefined) =>
    runId === undefined
      ? Effect.succeed(null)
      : sql<{ projectId: string }>`
          SELECT project_id AS "projectId" FROM orchestration_v2_projection_threads
          WHERE json_extract(payload_json, '$.workflowRun.runId') = ${runId}
          LIMIT 1
        `.pipe(Effect.map(([row]) => row?.projectId ?? null));

  const clientName = (sessionId: string) =>
    sql<{ label: string | null; browser: string | null; os: string | null }>`
      SELECT client_label AS "label", client_browser AS "browser", client_os AS "os"
      FROM auth_sessions WHERE session_id = ${sessionId}
    `.pipe(
      Effect.map(([row]) =>
        row === undefined
          ? null
          : EnvironmentAuth.clientSessionLabel({
              deviceType: "unknown",
              ...(row.label === null ? {} : { label: row.label }),
              ...(row.browser === null ? {} : { browser: row.browser }),
              ...(row.os === null ? {} : { os: row.os }),
            }),
      ),
    );

  const describeActor = Effect.fnUntraced(function* (actor: DecisionActor) {
    switch (actor.kind) {
      case "client":
      case "cli": {
        const sessionId = actor.sessionId ?? null;
        return {
          name: sessionId === null ? null : yield* clientName(sessionId),
          sessionId,
          threadId: null,
        };
      }
      case "agent": {
        const thread =
          actor.threadId === undefined ? undefined : yield* threadNames(actor.threadId);
        return {
          name: actor.name ?? thread?.title ?? null,
          sessionId: null,
          threadId: actor.threadId ?? null,
        };
      }
      case "rule":
        return { name: actor.name, sessionId: null, threadId: null };
      case "unknown":
        return { name: null, sessionId: null, threadId: null };
    }
  });

  const save = Effect.fn("DecisionLog.save")(function* ({ input, actor, at }: Queued) {
    const thread = input.threadId === undefined ? undefined : yield* threadNames(input.threadId);
    const projectId =
      input.projectId ??
      thread?.projectId ??
      (yield* projectOfFolder(input.cwd)) ??
      (yield* projectOfRun(input.runId));
    const projectName =
      thread?.projectName ??
      (projectId === null
        ? null
        : ((yield* sql<{ title: string }>`
            SELECT title FROM projection_projects WHERE project_id = ${projectId}
          `)[0]?.title ?? null));
    const who = yield* describeActor(actor);
    // Secrets go first, then the cut, so that no half of a key is left.
    const action = shorten(removeSecrets(input.action), DECISION_LOG_ACTION_MAX);
    const answer =
      input.answer === undefined
        ? null
        : shorten(removeSecrets(input.answer), DECISION_LOG_ANSWER_MAX);
    const rule = clean(input.rule);
    const time = DateTime.formatIso(at);
    if (input.kind === "deny_list") {
      const since = DateTime.formatIso(DateTime.subtract(at, BLOCK_REPEAT));
      const [repeat] = yield* sql<{ id: number }>`
        SELECT entry_id AS "id" FROM decision_log
        WHERE kind = 'deny_list' AND thread_id IS ${input.threadId ?? null}
          AND last_at >= ${since} AND rule IS ${rule} AND action = ${action.text}
        LIMIT 1
      `;
      if (repeat !== undefined) {
        yield* sql`
          UPDATE decision_log SET count = count + 1, last_at = ${time} WHERE entry_id = ${repeat.id}
        `;
        return;
      }
    }
    yield* sql`
      INSERT INTO decision_log ${sql.insert({
        at: time,
        last_at: time,
        kind: input.kind,
        outcome: input.outcome,
        action: action.text,
        answer: answer?.text ?? null,
        shortened: action.shortened || answer?.shortened === true ? 1 : 0,
        rule,
        actor_kind: actor.kind,
        actor_name: clean(who.name),
        actor_session_id: who.sessionId,
        actor_thread_id: who.threadId,
        said_to_be: clean(input.saidToBe),
        project_id: projectId,
        project_name: clean(projectName),
        thread_id: input.threadId ?? null,
        thread_title: clean(thread?.title),
        run_id: input.runId ?? thread?.runId ?? null,
        request_id: input.requestId ?? null,
      })}
    `;
  });

  const worker = yield* makeDrainableWorker((queued: Queued) =>
    save(queued).pipe(
      // The entry itself is left out: the log must hold nothing the table would not.
      Effect.catchCause((cause) =>
        Effect.logError("Could not save a decision log entry", {
          kind: queued.input.kind,
          cause,
        }),
      ),
    ),
  );
  // Runs before the worker stops, so a shutdown keeps what was just decided.
  yield* Effect.addFinalizer(() => worker.drain.pipe(Effect.timeoutOption("2 seconds")));

  const record: DecisionLog["Service"]["record"] = Effect.fnUntraced(function* (input) {
    const actor = input.actor ?? (yield* currentActor);
    yield* worker.enqueue({ input, actor, at: input.at ?? (yield* DateTime.now) });
  });

  const list: DecisionLog["Service"]["list"] = Effect.fn("DecisionLog.list")(
    function* (input) {
      const where = [
        ...(input.kind === undefined ? [] : [sql`entry.kind = ${input.kind}`]),
        ...(input.projectId === undefined ? [] : [sql`entry.project_id = ${input.projectId}`]),
        ...(input.threadId === undefined ? [] : [sql`entry.thread_id = ${input.threadId}`]),
        ...(input.runId === undefined ? [] : [sql`entry.run_id = ${input.runId}`]),
        ...(input.since === undefined ? [] : [sql`entry.at >= ${input.since}`]),
        ...(input.until === undefined ? [] : [sql`entry.at <= ${input.until}`]),
        ...(input.cursor === undefined
          ? []
          : [sql`(entry.at, entry.entry_id) < (${input.cursor.at}, ${input.cursor.id})`]),
      ];
      const rows = yield* sql<EntryRow>`
        SELECT
          entry.entry_id AS "id",
          entry.at,
          entry.kind,
          entry.outcome,
          entry.action,
          entry.answer,
          entry.shortened,
          entry.rule,
          entry.actor_kind AS "actorKind",
          entry.actor_name AS "actorName",
          entry.actor_session_id AS "actorSessionId",
          entry.actor_thread_id AS "actorThreadId",
          entry.said_to_be AS "saidToBe",
          entry.count,
          entry.project_id AS "projectId",
          entry.project_name AS "projectName",
          entry.thread_id AS "threadId",
          entry.thread_title AS "threadTitle",
          (thread.thread_id IS NOT NULL AND thread.deleted_at IS NULL) AS "threadExists",
          entry.run_id AS "runId",
          entry.request_id AS "requestId"
        FROM decision_log AS entry
        LEFT JOIN orchestration_v2_projection_threads AS thread
          ON thread.thread_id = entry.thread_id
        WHERE ${where.length === 0 ? sql`1 = 1` : sql.and(where)}
        ORDER BY entry.at DESC, entry.entry_id DESC
        LIMIT ${DECISION_LOG_PAGE + 1}
      `;
      const page = rows.slice(0, DECISION_LOG_PAGE);
      const last = page.at(-1);
      // Only the first page needs the filter's choices.
      const projects =
        input.cursor === undefined
          ? yield* sql<{ id: string; name: string | null }>`
              SELECT project_id AS "id", MAX(project_name) AS "name" FROM decision_log
              WHERE project_id IS NOT NULL GROUP BY project_id ORDER BY "name"
            `
          : [];
      return {
        entries: page.map(({ actorKind, actorName, actorSessionId, actorThreadId, ...row }) => ({
          ...row,
          shortened: row.shortened === 1,
          actor: {
            kind: actorKind,
            name: actorName,
            sessionId: actorSessionId,
            threadId: actorThreadId === null ? null : ThreadId.make(actorThreadId),
          },
          projectId: row.projectId as ProjectId | null,
          threadId: row.threadId === null ? null : ThreadId.make(row.threadId),
          threadExists: row.threadExists === 1,
        })),
        nextCursor:
          rows.length > page.length && last !== undefined ? { at: last.at, id: last.id } : null,
        projects: projects.map((project) => ({
          id: project.id as ProjectId,
          name: project.name ?? project.id,
        })),
      };
    },
    Effect.catchTags({
      SqlError: (cause) =>
        Effect.logWarning("Decision log could not be read", { cause }).pipe(
          Effect.andThen(
            Effect.fail(new DecisionLogError({ message: "The decision log could not be read." })),
          ),
        ),
    }),
  );

  const prune: DecisionLog["Service"]["prune"] = Effect.gen(function* () {
    const cutoff = DateTime.formatIso(
      DateTime.subtract(yield* DateTime.now, { days: DECISION_LOG_KEEP_DAYS }),
    );
    yield* sql`DELETE FROM decision_log WHERE at < ${cutoff}`;
    yield* sql`
      DELETE FROM decision_log WHERE entry_id IN (
        SELECT entry_id FROM decision_log ORDER BY at DESC, entry_id DESC
        LIMIT -1 OFFSET ${DECISION_LOG_KEEP_ENTRIES}
      )
    `;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logError("Could not remove old decision log entries", { cause }),
    ),
  );

  return DecisionLog.of({ record, list, prune, drain: worker.drain });
});

export const layer = Layer.effect(DecisionLog, make);

/** Prunes once a day on the shared tick. */
export const layerRetention = Layer.effectDiscard(
  Effect.gen(function* () {
    const log = yield* Effect.serviceOption(DecisionLog);
    if (Option.isNone(log)) return;
    const scheduler = yield* Scheduler.Scheduler;
    let prunedAt: number | undefined;
    yield* scheduler.register(
      "decision-log-retention",
      Effect.gen(function* () {
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        if (prunedAt !== undefined && now - prunedAt < PRUNE_EVERY_MS) return;
        prunedAt = now;
        yield* log.value.prune;
      }),
    );
  }),
);

/** Records when this server keeps a log; a runtime built without one, as in tests, skips it. */
export const recorder = Effect.map(Effect.serviceOption(DecisionLog), (log) =>
  Option.isSome(log) ? log.value.record : () => Effect.void,
);
