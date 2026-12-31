import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The first port of each linked worktree's block, keyed by the worktree's real path.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS worktree_ports (
      worktree_path TEXT PRIMARY KEY,
      base_port INTEGER NOT NULL UNIQUE
    )
  `;
});
