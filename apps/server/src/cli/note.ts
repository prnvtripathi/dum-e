import { ProjectNoteAuthor, ProjectNoteId } from "@dume/contracts/projectNotes";
import { ThreadId } from "@dume/contracts/baseSchemas";
import * as HostProcess from "@dume/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { projectLocationFlags } from "./config.ts";
import {
  jsonFlag,
  printJson,
  readMessageArgument,
  reportThreadErrors,
  resolveProject,
  type ThreadTools,
  withThreadTools,
} from "./thread.ts";

const Note = Schema.Struct({
  noteId: ProjectNoteId,
  author: ProjectNoteAuthor,
  threadId: Schema.NullOr(ThreadId),
  threadTitle: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  editedAt: Schema.NullOr(Schema.String),
  text: Schema.String,
});
const ListResult = Schema.Struct({
  notice: Schema.String,
  notes: Schema.Array(Note),
  nextCursor: Schema.NullOr(ProjectNoteId),
});
const AddResult = Schema.Struct({ added: ProjectNoteId });

const projectFlag = Flag.String("project").pipe(
  Flag.withDescription(
    "Project id or a path inside the project. Defaults to your thread's project, else this directory's.",
  ),
  Flag.optional,
);

/** Names the calling thread in an agent's shell, and the project where no thread does. */
const noteTarget = Effect.fn("cli.note.target")(function* (
  tools: ThreadTools,
  project: Option.Option<string>,
) {
  const threadId = (yield* HostProcess.Environment).DUME_THREAD_ID?.trim() || undefined;
  const identifier = Option.getOrElse(project, () => (threadId === undefined ? "." : undefined));
  return {
    ...(threadId === undefined ? {} : { threadId }),
    ...(identifier === undefined
      ? {}
      : { projectId: (yield* resolveProject(tools, identifier)).id }),
  };
});

/** Each line of a note is indented, so none can pass for another note's header or the notice. */
export const noteLines = (note: typeof Note.Type): ReadonlyArray<string> => [
  [
    `#${note.noteId}`,
    note.author,
    note.createdAt,
    ...(note.editedAt === null ? [] : ["edited"]),
    ...(note.threadTitle === null ? [] : [note.threadTitle]),
  ].join("  "),
  ...note.text.split("\n").map((line) => `  | ${line}`),
];

const addCommand = Command.make("add", {
  ...projectLocationFlags,
  text: Argument.String("text").pipe(
    Argument.withDescription("The note, up to 2,000 characters. Use - to read it from stdin."),
  ),
  project: projectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Add a note to a project."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const text = yield* readMessageArgument(flags.text);
      yield* withThreadTools(
        flags,
        Effect.fn("cli.note.add")(function* (tools) {
          const result = yield* tools.call(
            "project_notes",
            { action: "add", text, ...(yield* noteTarget(tools, flags.project)) },
            AddResult,
          );
          if (flags.json) return yield* printJson(result);
          yield* Console.log(`Added note ${result.added}.`);
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const listCommand = Command.make("list", {
  ...projectLocationFlags,
  project: projectFlag,
  cursor: Flag.Int("cursor").pipe(
    Flag.withSchema(ProjectNoteId),
    Flag.withDescription("Only notes older than this note id: pass the last one of a page."),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("List a project's notes, newest first."),
  Command.withHandler((flags) =>
    withThreadTools(
      flags,
      Effect.fn("cli.note.list")(function* (tools) {
        const result = yield* tools.call(
          "project_notes",
          {
            action: "list",
            ...(yield* noteTarget(tools, flags.project)),
            ...(Option.isSome(flags.cursor) ? { cursor: flags.cursor.value } : {}),
          },
          ListResult,
        );
        if (flags.json) return yield* printJson(result);
        yield* Console.log(result.notice);
        for (const note of result.notes) {
          for (const line of noteLines(note)) yield* Console.log(line);
        }
        if (result.nextCursor !== null) {
          yield* Console.error(`Older notes follow: pass --cursor ${result.nextCursor}.`);
        }
      }),
    ).pipe(reportThreadErrors),
  ),
);

export const noteCommand = Command.make("note").pipe(
  Command.withDescription("Add and read a project's notes on the running server."),
  Command.withSubcommands([addCommand, listCommand]),
);
