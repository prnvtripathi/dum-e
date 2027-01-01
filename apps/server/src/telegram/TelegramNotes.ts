// Notes for tonight, in the folder that the night's own settings name. The `tasks` workflow lists
// them, and a person approves each one in the app. docs/user/overnight.md.
import { TelegramError } from "@dume/contracts/telegram";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

const NAMES_TRIED = 50;
const SLUG_MAX = 50;

// Only what is needed here. The night itself reads and checks the whole file.
const Settings = Schema.fromJsonString(
  Schema.Struct({
    projects: Schema.optionalKey(
      Schema.Record(
        Schema.String,
        Schema.Struct({
          sources: Schema.optionalKey(Schema.Struct({ folder: Schema.optionalKey(Schema.String) })),
        }),
      ),
    ),
  }),
);
const decodeSettings = Schema.decodeUnknownOption(Settings);

const failed = (message: string) => new TelegramError({ message });

/** The same for every folder and worktree of one repository. */
const repositoryOf = Effect.fn("TelegramNotes.repositoryOf")(
  function* (folder: string) {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const fs = yield* FileSystem.FileSystem;
    const found = yield* git.execute({
      operation: "TelegramNotes",
      cwd: folder,
      args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    });
    return yield* fs.realPath(found.stdout.trim());
  },
  Effect.orElseSucceed(() => undefined),
);

/** The notes folder for the project at `root`, if the settings name one. */
export const findFolder = Effect.fn("TelegramNotes.findFolder")(function* (
  settingsFile: string,
  root: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const content = yield* fs
    .readFileString(settingsFile)
    .pipe(Effect.orElseSucceed(() => undefined));
  const settings = Option.getOrUndefined(decodeSettings(content));
  const named = Object.entries(settings?.projects ?? {}).flatMap(([project, { sources }]) =>
    sources?.folder !== undefined && path.isAbsolute(project) && path.isAbsolute(sources.folder)
      ? [{ project, folder: sources.folder }]
      : [],
  );
  if (named.length === 0) return undefined;
  const wanted = yield* repositoryOf(root);
  if (wanted === undefined) return undefined;
  for (const { project, folder } of named) {
    if ((yield* repositoryOf(project)) === wanted) return folder;
  }
  return undefined;
});

const slug = (text: string) =>
  (text.split("\n")[0] ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .slice(0, SLUG_MAX)
    .replace(/^-+|-+$/g, "") || "task";

/** Writes one new file. A repeat of the same text on the same day is the note already there. */
export const saveNote = Effect.fn("TelegramNotes.saveNote")(
  function* (input: { readonly folder: string; readonly text: string; readonly day: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = path.resolve(input.folder);
    // A link could point anywhere, and may have been made by an agent.
    if (Option.isSome(yield* Effect.option(fs.readLink(folder)))) {
      return yield* failed("The notes folder is a link, so nothing was saved.");
    }
    const content = `${input.text}\n`;
    const name = `${input.day}-${slug(input.text)}`;
    for (let attempt = 1; attempt <= NAMES_TRIED; attempt += 1) {
      const file = path.join(folder, `${name}${attempt === 1 ? "" : `-${attempt}`}.md`);
      const made = yield* fs.writeFileString(file, content, { flag: "wx" }).pipe(
        Effect.as(true),
        // `wx` neither replaces a file nor follows a link that has this name.
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => Effect.succeed(false),
        ),
      );
      if (made) return;
      const there = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));
      if (there === content) return;
    }
    return yield* failed("There are too many notes with that name. Nothing was saved.");
  },
  Effect.catchTags({
    PlatformError: (error) =>
      Effect.logWarning("Could not save a note from Telegram", error).pipe(
        Effect.andThen(Effect.fail(failed("The note could not be saved. Check the app."))),
      ),
  }),
);
