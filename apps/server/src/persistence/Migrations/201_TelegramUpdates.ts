import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // What the paired account sent and is not dealt with yet. Dealt with means deleted.
  yield* sql`
    CREATE TABLE telegram_updates (
      connection_id TEXT NOT NULL,
      update_id INTEGER NOT NULL,
      payload TEXT NOT NULL,
      received_at TEXT NOT NULL,
      PRIMARY KEY (connection_id, update_id)
    )
  `;
});
