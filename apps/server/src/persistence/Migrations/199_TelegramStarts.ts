import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A task asked for from Telegram: what was shown, which is exactly what starts.
  yield* sql`
    CREATE TABLE telegram_starts (
      start_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      runtime_mode TEXT NOT NULL,
      model_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      started_at TEXT,
      told INTEGER NOT NULL DEFAULT 0
    )
  `;
});
