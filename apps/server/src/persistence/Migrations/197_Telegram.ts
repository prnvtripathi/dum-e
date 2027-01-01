import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The token is not here: it lives in the secret store.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE telegram_connection (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      connection_id TEXT NOT NULL,
      bot_username TEXT NOT NULL,
      user_id INTEGER,
      user_name TEXT,
      update_offset INTEGER NOT NULL DEFAULT 0,
      paused TEXT,
      last_poll_at TEXT NOT NULL
    )
  `;
  // A button sends Telegram only its id. What it does stays here.
  yield* sql`
    CREATE TABLE telegram_buttons (
      button_id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      action TEXT NOT NULL,
      expires_at TEXT NOT NULL
    )
  `;
});
