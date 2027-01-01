import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The answer to one part of a question, as JSON: what is ticked so far, or given once closed.
  yield* sql`ALTER TABLE telegram_alerts ADD COLUMN answer_json TEXT`;
});
