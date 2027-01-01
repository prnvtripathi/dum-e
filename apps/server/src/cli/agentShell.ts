import * as HostProcess from "@dume/shared/HostProcess";
import * as NodeSqliteClient from "@dume/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";
import * as SqlClient from "effect/sql/SqlClient";

import { AGENT_THREAD_ENV } from "../preview/PortScanner.ts";

export class AgentShellCredentialError extends Schema.TaggedError<AgentShellCredentialError>()(
  "AgentShellCredentialError",
  {},
) {
  override get message(): string {
    return "No pairing link or credential was created: this shell belongs to a Dum-E thread on this server, and agents may not grant access to it. Pair from the Dum-E app, or run this command in a terminal outside Dum-E.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class AgentShellReleaseError extends Schema.TaggedError<AgentShellReleaseError>()(
  "AgentShellReleaseError",
  {},
) {
  override get message(): string {
    return "The stop was not released: this shell belongs to a Dum-E thread on this server, and agents may not release it. A person can run this command in a terminal outside Dum-E.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class AgentShellTelegramError extends Schema.TaggedError<AgentShellTelegramError>()(
  "AgentShellTelegramError",
  {},
) {
  override get message(): string {
    return "Telegram was not changed: this shell belongs to a Dum-E thread on this server, and agents may not connect or disconnect it. Use Settings, or run this command in a terminal outside Dum-E.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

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
  refusal:
    | AgentShellCredentialError
    | AgentShellReleaseError
    | AgentShellTelegramError = new AgentShellCredentialError(),
) {
  const threadId = (yield* HostProcess.Environment)[AGENT_THREAD_ENV]?.trim();
  if (!threadId) return;
  const ran = yield* ranThread(threadId).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })),
    Effect.orElseSucceed(() => false),
    Effect.catchDefect(() => Effect.succeed(false)),
  );
  if (ran) return yield* refusal;
});
