import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// One row while everything is stopped. It is not in settings.json, because an unreadable settings
// file falls back to defaults and would release the stop.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE run_stop (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      stopped_at TEXT NOT NULL,
      stopped_by TEXT NOT NULL,
      report_json TEXT
    )
  `;
});
