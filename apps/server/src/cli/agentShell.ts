import * as HostProcess from "@dume/shared/HostProcess";
import * as NodeSqliteClient from "@dume/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";
import * as SqlClient from "effect/sql/SqlClient";

import { AGENT_THREAD_ENV } from "../preview/PortScanner.ts";

export class AgentShellError extends Schema.TaggedError<AgentShellError>()("AgentShellError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }

  override get [CliError.userMessage]() {
    return this.detail;
  }
}

const refusal = (refused: string, mayNot: string, instead: string) =>
  `${refused}: this shell belongs to a Dum-E thread on this server, and agents may not ${mayNot}. ${instead}`;

const CREDENTIAL_REFUSAL = refusal(
  "No pairing link or credential was created",
  "grant access to it",
  "Pair from the Dum-E app, or run this command in a terminal outside Dum-E.",
);
export const RELEASE_REFUSAL = refusal(
  "The stop was not released",
  "release it",
  "A person can run this command in a terminal outside Dum-E.",
);
export const TELEGRAM_REFUSAL = refusal(
  "Telegram was not changed",
  "connect or disconnect it",
  "Use Settings, or run this command in a terminal outside Dum-E.",
);

/**
 * Whether this server started the thread or its direct parent, where a delegation is recorded.
 * A `migrate-dev-db` copy keeps thread rows but no receipts, and none of these types is pruned.
 * Rejected ones do not count: a copy writes one when asked to re-create a thread it holds.
 */
export const ranThread = Effect.fn("cli.ranThread")(function* (threadId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT 1 FROM orchestration_command_receipts
    WHERE aggregate_kind = 'thread'
      AND status = 'accepted'
      AND command_type IN ('thread.create', 'message.dispatch', 'delegated_task.request')
      AND aggregate_id IN (
        SELECT ${threadId}
        UNION
        SELECT json_extract(payload_json, '$.lineage.parentThreadId')
        FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
      )
    LIMIT 1`;
  return rows.length > 0;
});

/**
 * Stops an agent from granting itself access to the server that runs it. It catches accidents,
 * not intent: see docs/internals/04_environment-auth.md. Call it before anything opens the
 * database for writing. A database that cannot answer lets the command through.
 */
export const refuseFromAgentShell = Effect.fn("cli.refuseFromAgentShell")(function* (
  dbPath: string,
  detail: string = CREDENTIAL_REFUSAL,
) {
  const threadId = (yield* HostProcess.Environment)[AGENT_THREAD_ENV]?.trim();
  if (!threadId) return;
  const ran = yield* ranThread(threadId).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })),
    Effect.orElseSucceed(() => false),
    Effect.catchDefect(() => Effect.succeed(false)),
  );
  if (ran) return yield* new AgentShellError({ detail });
});
