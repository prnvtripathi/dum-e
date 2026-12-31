import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// 194 belongs to run limits.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE project_notes (
      note_id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      author TEXT NOT NULL,
      thread_id TEXT,
      thread_title TEXT,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      edited_at TEXT
    )
  `;
  yield* sql`CREATE INDEX project_notes_project_idx ON project_notes (project_id, note_id)`;
  yield* sql`CREATE INDEX project_notes_thread_idx ON project_notes (thread_id)`;
});
