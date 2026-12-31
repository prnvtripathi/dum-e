import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// What each thread has used since a person last wrote to it, counted by the server so a restart
// keeps it. The indexes keep the token and working-time reads off a thread's whole history.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE run_limits (
      thread_id TEXT PRIMARY KEY,
      since TEXT NOT NULL,
      turns INTEGER NOT NULL DEFAULT 0,
      working_ms INTEGER NOT NULL DEFAULT 0,
      hit TEXT,
      hit_at TEXT,
      stopped INTEGER NOT NULL DEFAULT 0,
      told_agents INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`CREATE INDEX run_limits_pending_stop_idx ON run_limits(thread_id) WHERE hit IS NOT NULL AND stopped = 0`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_provider_turns_completed_idx
    ON orchestration_v2_projection_provider_turns(thread_id, completed_at)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_completed_idx
    ON orchestration_v2_projection_runs(completed_at)
  `;
  // Held messages that wait only for a place among the running agents. Any other hold removes them.
  yield* sql`
    CREATE TABLE run_limit_waits (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      requested_at TEXT NOT NULL
    )
  `;
  // Read every few seconds, so finding the live runs must not walk the finished ones.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_live_idx
    ON orchestration_v2_projection_runs(thread_id)
    WHERE status IN ('preparing', 'starting', 'running')
  `;
});
