import type { ThreadId } from "@dume/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@dume/contracts/orchestratorMcp";
import {
  ListedProjectNote,
  type ProjectNote,
  type ProjectNotesError,
} from "@dume/contracts/projectNotes";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Tool from "effect/ai/Tool";

import * as ProjectNotes from "../../../project/ProjectNotes.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { type Caller, readCaller, resolveProjectId, unavailable } from "../../threadAccess.ts";
import { NOTES_LIST_MAX_BYTES, NOTES_NOTICE, ProjectNotesToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const refused = (error: ProjectNotesError) => invalid(error.message);

/** The calling thread, or the one a client outside a thread names, such as `dume note` in a shell. */
const noteThread = Effect.fn("mcp.projectNotes.thread")(function* (
  context: Caller,
  threadId: ThreadId | undefined,
) {
  if (context.caller !== undefined) {
    if (threadId !== undefined && threadId !== context.caller.id) {
      return yield* invalid("`threadId` is only for a client outside a Dum-E thread.");
    }
    return context.caller;
  }
  if (threadId === undefined) return undefined;
  const shell = yield* context.threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
  // A shell's thread ID can belong to another server.
  return shell === null || shell.deletedAt !== null ? undefined : shell;
});

type NotesInput = Tool.Parameters<(typeof ProjectNotesToolkit.tools)["project_notes"]>;

const encodeNote = Schema.encodeSync(Schema.fromJsonString(ListedProjectNote));

const toListed = ({ projectId: _, threadExists: __, ...note }: ProjectNote): ListedProjectNote =>
  note;

const listNotes = Effect.fn("mcp.projectNotes.list")(function* (input: NotesInput) {
  const context = yield* readCaller();
  const thread = yield* noteThread(context, input.threadId);
  const projectId = yield* resolveProjectId(context, input.projectId ?? thread?.projectId);
  const notes = yield* ProjectNotes.ProjectNotes;
  const page = yield* notes
    .list({ projectId, cursor: input.cursor })
    .pipe(Effect.mapError(refused));

  let bytes = 0;
  const listed: Array<ListedProjectNote> = [];
  for (const note of page.notes.map(toListed)) {
    bytes += Buffer.byteLength(encodeNote(note));
    if (listed.length > 0 && bytes > NOTES_LIST_MAX_BYTES) break;
    listed.push(note);
  }
  return {
    notice: NOTES_NOTICE,
    notes: listed,
    nextCursor:
      listed.length < page.notes.length ? (listed.at(-1)?.noteId ?? null) : page.nextCursor,
  };
});

export const layer = McpToolAccess.toLayer(ProjectNotesToolkit, {
  project_notes: McpToolAccess.either(
    (input) => input.action === "list",
    McpToolAccess.reads(listNotes),
    McpToolAccess.writes(
      (input: NotesInput) =>
        Effect.gen(function* () {
          const context = yield* readCaller();
          // `writes` lets a link paired with full access through, and notes are this machine's.
          if (context.scope.client?.linked === true) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "A linked environment can read project notes but not add them.",
            });
          }
          const thread = yield* noteThread(context, input.threadId);
          // A thread adds to its own project only, also through the command in its shell.
          if (
            thread !== undefined &&
            input.projectId !== undefined &&
            input.projectId !== thread.projectId
          ) {
            return yield* invalid("A thread can add notes only to its own project.");
          }
          const projectId = yield* resolveProjectId(context, thread?.projectId ?? input.projectId);
          if (input.text === undefined) return yield* invalid("This action needs `text`.");
          const notes = yield* ProjectNotes.ProjectNotes;
          const note = yield* notes
            .add({
              projectId,
              // Never "user": only the app's own call writes as the user.
              author: context.caller === undefined ? "cli" : "agent",
              thread:
                thread === undefined ? undefined : { threadId: thread.id, title: thread.title },
              text: input.text,
            })
            .pipe(Effect.mapError(refused));
          return { added: note.noteId };
        }),
      { linkedCallers: { refused: "add project notes" } },
    ),
  ),
});
