import { type ProjectId, ThreadId } from "@dume/contracts/baseSchemas";
import {
  PROJECT_NOTE_LIMIT,
  PROJECT_NOTE_PAGE,
  PROJECT_NOTE_TEXT_MAX,
  type ProjectNote,
  type ProjectNoteAuthor,
  ProjectNotesError,
  type ProjectNotesListResult,
  THREAD_NOTE_LIMIT,
} from "@dume/contracts/projectNotes";
import { findSecrets } from "@dume/shared/secretPatterns";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

export interface ProjectNoteThread {
  readonly threadId: ThreadId;
  readonly title: string;
}

interface NoteRow {
  readonly noteId: number;
  readonly projectId: string;
  readonly author: ProjectNoteAuthor;
  readonly threadId: string | null;
  readonly threadTitle: string | null;
  readonly threadExists: number;
  readonly createdAt: string;
  readonly editedAt: string | null;
  readonly text: string;
}

const toNote = (row: NoteRow): ProjectNote => ({
  ...row,
  projectId: row.projectId as ProjectId,
  threadId: row.threadId === null ? null : ThreadId.make(row.threadId),
  threadExists: row.threadExists === 1,
});

const refuse = (message: string) => new ProjectNotesError({ message });

const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * The text as it is stored, or why it is refused. No refusal repeats any of it. Control
 * characters go first, so that one cannot split a key past the check.
 */
const checkText = Effect.fn("ProjectNotes.checkText")(function* (input: string) {
  const text = input
    .replace(/\r\n?|\u2028|\u2029/g, "\n")
    .replace(CONTROL_CHARACTERS, "")
    .trim();
  const [secret] = text.split("\n").flatMap(findSecrets);
  if (secret !== undefined) {
    return yield* refuse(
      `The note was not saved: it looks like it holds a secret (${secret.label}). Remove it and try again.`,
    );
  }
  if (text.length === 0) return yield* refuse("The note is empty.");
  if (text.length > PROJECT_NOTE_TEXT_MAX) {
    return yield* refuse(`A note holds at most ${PROJECT_NOTE_TEXT_MAX} characters.`);
  }
  return text;
});

export class ProjectNotes extends Context.Service<
  ProjectNotes,
  {
    /** The author is the caller's to set from how the call arrived, never from its input. */
    readonly add: (input: {
      readonly projectId: ProjectId;
      readonly author: ProjectNoteAuthor;
      readonly thread: ProjectNoteThread | undefined;
      readonly text: string;
    }) => Effect.Effect<ProjectNote, ProjectNotesError>;
    /** For the user only. An edit keeps the author. */
    readonly edit: (input: {
      readonly projectId: ProjectId;
      readonly noteId: number;
      readonly text: string;
    }) => Effect.Effect<ProjectNote, ProjectNotesError>;
    /** For the user only. */
    readonly remove: (input: {
      readonly projectId: ProjectId;
      readonly noteId: number;
    }) => Effect.Effect<void, ProjectNotesError>;
    /** The newest notes each of these threads wrote, newest first. */
    readonly byThreads: (
      threadIds: ReadonlyArray<string>,
      perThread: number,
    ) => Effect.Effect<ReadonlyMap<string, ReadonlyArray<string>>, SqlError.SqlError>;
    /** Newest first. */
    readonly list: (input: {
      readonly projectId: ProjectId;
      readonly cursor?: number | undefined;
    }) => Effect.Effect<ProjectNotesListResult, ProjectNotesError>;
    readonly deleteProject: (projectId: ProjectId) => Effect.Effect<void, ProjectNotesError>;
  }
>()("dume/project/ProjectNotes") {}

const encodeThreadIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const unavailable = (cause: SqlError.SqlError) =>
    Effect.logWarning("Project notes database call failed.", cause).pipe(
      Effect.andThen(Effect.fail(refuse("The notes could not be read or saved."))),
    );

  const select = (where: ReturnType<typeof sql.and>, limit: number) => sql<NoteRow>`
    SELECT
      note.note_id AS "noteId",
      note.project_id AS "projectId",
      note.author,
      note.thread_id AS "threadId",
      note.thread_title AS "threadTitle",
      (thread.thread_id IS NOT NULL AND thread.deleted_at IS NULL) AS "threadExists",
      note.created_at AS "createdAt",
      note.edited_at AS "editedAt",
      note.text
    FROM project_notes AS note
    LEFT JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = note.thread_id
    WHERE ${where}
    ORDER BY note.note_id DESC
    LIMIT ${limit}
  `;

  const read = Effect.fn("ProjectNotes.read")(function* (projectId: ProjectId, noteId: number) {
    const [row] = yield* select(
      sql.and([sql`note.project_id = ${projectId}`, sql`note.note_id = ${noteId}`]),
      1,
    );
    if (row === undefined) return yield* refuse("That note no longer exists.");
    return toNote(row);
  });

  const countOf = (rows: ReadonlyArray<{ readonly count: number }>) => rows[0]?.count ?? 0;

  const add: ProjectNotes["Service"]["add"] = Effect.fn("ProjectNotes.add")(function* (input) {
    const text = yield* checkText(input.text);
    const now = DateTime.formatIso(yield* DateTime.now);
    const { projectId, author, thread } = input;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [project] = yield* sql`
            SELECT 1 FROM projection_projects
            WHERE project_id = ${projectId} AND deleted_at IS NULL
          `;
          if (project === undefined) return yield* refuse("The project was not found.");
          if (thread !== undefined && author !== "user") {
            const added = countOf(
              yield* sql<{ count: number }>`
                SELECT COUNT(*) AS count FROM project_notes WHERE thread_id = ${thread.threadId}
              `,
            );
            if (added >= THREAD_NOTE_LIMIT) {
              return yield* refuse(
                `This thread has added ${THREAD_NOTE_LIMIT} notes, the most a thread can add.`,
              );
            }
          }
          const held = countOf(
            yield* sql<{ count: number }>`
              SELECT COUNT(*) AS count FROM project_notes WHERE project_id = ${projectId}
            `,
          );
          if (held >= PROJECT_NOTE_LIMIT) {
            const [oldest] = yield* sql<{ noteId: number }>`
              SELECT note_id AS "noteId" FROM project_notes
              WHERE project_id = ${projectId} AND author <> 'user'
              ORDER BY note_id
              LIMIT 1
            `;
            if (oldest === undefined) {
              return yield* refuse(
                `The project holds ${PROJECT_NOTE_LIMIT} notes, all written by the user. Delete one first.`,
              );
            }
            yield* sql`DELETE FROM project_notes WHERE note_id = ${oldest.noteId}`;
          }
          const [inserted] = yield* sql<{ noteId: number }>`
            INSERT INTO project_notes
              (project_id, author, thread_id, thread_title, text, created_at)
            VALUES (
              ${projectId}, ${author}, ${thread?.threadId ?? null},
              ${thread?.title.replace(/\s+/g, " ").replace(CONTROL_CHARACTERS, "").trim() ?? null}, ${text}, ${now}
            )
            RETURNING note_id AS "noteId"
          `;
          return yield* read(projectId, inserted!.noteId);
        }),
      )
      .pipe(Effect.catchTags({ SqlError: unavailable }));
  });

  const edit: ProjectNotes["Service"]["edit"] = Effect.fn("ProjectNotes.edit")(function* (input) {
    const text = yield* checkText(input.text);
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      UPDATE project_notes SET text = ${text}, edited_at = ${now}
      WHERE project_id = ${input.projectId} AND note_id = ${input.noteId}
    `.pipe(Effect.catchTags({ SqlError: unavailable }));
    return yield* read(input.projectId, input.noteId).pipe(
      Effect.catchTags({ SqlError: unavailable }),
    );
  });

  const remove: ProjectNotes["Service"]["remove"] = Effect.fn("ProjectNotes.remove")(
    function* (input) {
      yield* sql`
        DELETE FROM project_notes
        WHERE project_id = ${input.projectId} AND note_id = ${input.noteId}
      `.pipe(Effect.catchTags({ SqlError: unavailable }));
    },
  );

  const list: ProjectNotes["Service"]["list"] = Effect.fn("ProjectNotes.list")(function* (input) {
    const where = [sql`note.project_id = ${input.projectId}`];
    if (input.cursor !== undefined) where.push(sql`note.note_id < ${input.cursor}`);
    const rows = yield* select(sql.and(where), PROJECT_NOTE_PAGE + 1).pipe(
      Effect.catchTags({ SqlError: unavailable }),
    );
    const total = countOf(
      yield* sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM project_notes WHERE project_id = ${input.projectId}
      `.pipe(Effect.catchTags({ SqlError: unavailable })),
    );
    const notes = rows.slice(0, PROJECT_NOTE_PAGE).map(toNote);
    return {
      notes,
      total,
      nextCursor: rows.length > PROJECT_NOTE_PAGE ? notes.at(-1)!.noteId : null,
    };
  });

  const deleteProject: ProjectNotes["Service"]["deleteProject"] = Effect.fn(
    "ProjectNotes.deleteProject",
  )(function* (projectId) {
    yield* sql`DELETE FROM project_notes WHERE project_id = ${projectId}`.pipe(
      Effect.catchTags({ SqlError: unavailable }),
    );
  });

  const byThreads: ProjectNotes["Service"]["byThreads"] = Effect.fn("ProjectNotes.byThreads")(
    function* (threadIds, perThread) {
      const found = new Map<string, Array<string>>();
      if (threadIds.length === 0) return found;
      // A thread adds at most `THREAD_NOTE_LIMIT`, so this reads little.
      const rows = yield* sql<{ readonly threadId: string; readonly text: string }>`
        SELECT thread_id AS "threadId", text FROM project_notes
        WHERE thread_id IN (SELECT value FROM json_each(${encodeThreadIds(threadIds)}))
        ORDER BY note_id DESC
      `;
      for (const row of rows) {
        const notes = found.get(row.threadId) ?? [];
        if (notes.length < perThread) found.set(row.threadId, [...notes, row.text]);
      }
      return found;
    },
  );

  return ProjectNotes.of({ add, edit, remove, list, byThreads, deleteProject });
});

export const layer = Layer.effect(ProjectNotes, make);
