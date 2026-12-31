import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// No link to thread or event tables, so deleting a thread or project and pruning leave it alone.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE decision_log (
      entry_id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      last_at TEXT NOT NULL,
      kind TEXT NOT NULL,
      outcome TEXT NOT NULL,
      action TEXT NOT NULL,
      answer TEXT,
      shortened INTEGER NOT NULL DEFAULT 0,
      rule TEXT,
      actor_kind TEXT NOT NULL,
      actor_name TEXT,
      actor_session_id TEXT,
      actor_thread_id TEXT,
      said_to_be TEXT,
      count INTEGER NOT NULL DEFAULT 1,
      project_id TEXT,
      project_name TEXT,
      thread_id TEXT,
      thread_title TEXT,
      run_id TEXT,
      request_id TEXT
    )
  `;
  yield* sql`CREATE INDEX decision_log_at_idx ON decision_log (at, entry_id)`;
  // Finds the row a repeated block raises.
  yield* sql`CREATE INDEX decision_log_block_idx ON decision_log (thread_id, last_at) WHERE kind = 'deny_list'`;
});
