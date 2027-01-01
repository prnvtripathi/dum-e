import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Apart from `run_limits`, whose row starts again with each message a person sends.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE run_limit_lifts (thread_id TEXT PRIMARY KEY, until TEXT NOT NULL)`;
});
