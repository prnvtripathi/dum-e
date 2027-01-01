import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Kept when the bot is disconnected, unlike everything else Telegram saves.
  yield* sql`
    CREATE TABLE telegram_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      settings_json TEXT NOT NULL
    )
  `;
  // One row per alert, written before it is sent, so none is sent twice.
  yield* sql`
    CREATE TABLE telegram_alerts (
      alert_key TEXT PRIMARY KEY,
      message_id INTEGER,
      thread_id TEXT,
      request_id TEXT,
      fingerprint TEXT,
      body TEXT NOT NULL,
      open INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX telegram_alerts_message_idx ON telegram_alerts(message_id)`;
  yield* sql`ALTER TABLE telegram_buttons ADD COLUMN alert_key TEXT`;
  yield* sql`ALTER TABLE telegram_buttons ADD COLUMN value TEXT`;
  // Open questions are read often, among every request there ever was. The `+` keeps other queries
  // off this index: they match `status = 'pending'` and are planned around the thread index.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runtime_requests_pending_idx
    ON orchestration_v2_projection_runtime_requests(created_at) WHERE +status = 'pending'
  `;
});
