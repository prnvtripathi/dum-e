import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ProjectId, ThreadId } from "./baseSchemas.ts";

export const PROJECT_NOTE_TEXT_MAX = 2_000;
/** How many notes one thread may add. */
export const THREAD_NOTE_LIMIT = 20;
/** How many notes a project keeps. The oldest agent or `cli` note makes room. */
export const PROJECT_NOTE_LIMIT = 500;
export const PROJECT_NOTE_PAGE = 50;

/** Set by the server from how the call arrived, never by the caller. */
export const ProjectNoteAuthor = Schema.Literals(["user", "agent", "cli"]);
export type ProjectNoteAuthor = typeof ProjectNoteAuthor.Type;

export const ProjectNoteId = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
export type ProjectNoteId = typeof ProjectNoteId.Type;

/** A note as agents and the CLI list it. */
export const ListedProjectNote = Schema.Struct({
  noteId: ProjectNoteId,
  author: ProjectNoteAuthor,
  /** The thread that wrote it, and its title then. Null for your own notes. */
  threadId: Schema.NullOr(ThreadId),
  threadTitle: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  editedAt: Schema.NullOr(Schema.String),
  text: Schema.String,
});
export type ListedProjectNote = typeof ListedProjectNote.Type;

export const ProjectNote = Schema.Struct({
  ...ListedProjectNote.fields,
  projectId: ProjectId,
  /** False once that thread is deleted, so it is shown without a link. */
  threadExists: Schema.Boolean,
  createdAt: IsoDateTime,
  editedAt: Schema.NullOr(IsoDateTime),
});
export type ProjectNote = typeof ProjectNote.Type;

export const ProjectNotesListInput = Schema.Struct({
  projectId: ProjectId,
  /** Lists notes older than this one. */
  cursor: Schema.optional(ProjectNoteId),
});
export type ProjectNotesListInput = typeof ProjectNotesListInput.Type;

export const ProjectNotesListResult = Schema.Struct({
  notes: Schema.Array(ProjectNote),
  total: NonNegativeInt,
  nextCursor: Schema.NullOr(ProjectNoteId),
});
export type ProjectNotesListResult = typeof ProjectNotesListResult.Type;

export const ProjectNotesSaveInput = Schema.Struct({
  projectId: ProjectId,
  /** Edits this note. Absent adds one. */
  noteId: Schema.optional(ProjectNoteId),
  // Checked by the server, so that a refusal never repeats the text.
  text: Schema.String,
});
export type ProjectNotesSaveInput = typeof ProjectNotesSaveInput.Type;

export const ProjectNotesDeleteInput = Schema.Struct({
  projectId: ProjectId,
  noteId: ProjectNoteId,
});
export type ProjectNotesDeleteInput = typeof ProjectNotesDeleteInput.Type;

export class ProjectNotesError extends Schema.TaggedError<ProjectNotesError>()(
  "ProjectNotesError",
  { message: Schema.String },
) {}
