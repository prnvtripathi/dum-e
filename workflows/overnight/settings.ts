// What the person repeats for every night, kept in `settings.json` beside these files, where the
// deny list keeps agents out. Anything not understood stops the run: a limit that is skipped
// quietly is worse than no night. docs/user/overnight.md.
// oxlint-disable effecttsgo/node-builtin-import -- plain Node: a workflow file may import nothing from Dum-E.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { git } from "./git.ts";
import type { Model } from "./prompts.ts";

export interface Choice extends Model {
  /** Taken when the model itself fails its check or quota before the question. */
  readonly fallback?: Model | undefined;
}

export interface ProjectSettings {
  readonly setup?: ReadonlyArray<string> | undefined;
  readonly checks?: ReadonlyArray<string> | undefined;
  /** Files and folders a task may change only when its `mayChange` names the file. */
  readonly protect?: ReadonlyArray<string> | undefined;
  /** Files and folders no task may change. */
  readonly never?: ReadonlyArray<string> | undefined;
  /** Where the `tasks` workflow looks for things to build. */
  readonly sources?:
    | { readonly label?: string | undefined; readonly folder?: string | undefined }
    | undefined;
}

export interface Limits {
  readonly nightHours?: number | undefined;
  readonly session?: number | undefined;
  readonly longer?: number | undefined;
  readonly points?: number | undefined;
}

export interface Settings {
  readonly builder?: Choice | undefined;
  readonly reviewer?: Choice | undefined;
  readonly limits?: Limits | undefined;
  readonly mayAssume?: ReadonlyArray<string> | undefined;
  /** By the project's folder. */
  readonly projects?: Readonly<Record<string, ProjectSettings>> | undefined;
}

/** Throws, naming the field, unless the value at `field` is what is meant. */
type Check = (value: unknown, field: string) => void;

const wrong = (field: string, what: string): never => {
  throw new Error(`${field === "" ? "The file" : `"${field}"`} ${what}.`);
};

const entries = (value: unknown, field: string): ReadonlyArray<[string, unknown]> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.entries(value)
    : wrong(field, "must be an object");

/** An object of these fields and no others. Only `required` ones must be there. */
const object =
  (fields: Readonly<Record<string, Check>>, required: ReadonlyArray<string> = []): Check =>
  (value, field) => {
    const inside = (name: string) => (field === "" ? name : `${field}.${name}`);
    const found = entries(value, field);
    for (const [name, each] of found) {
      if (!Object.hasOwn(fields, name)) wrong(inside(name), "is not a field");
      fields[name]!(each, inside(name));
    }
    for (const name of required) {
      if (!found.some(([each]) => each === name)) wrong(inside(name), "is missing");
    }
  };

const text: Check = (value, field) => {
  if (typeof value !== "string" || !/\S/.test(value)) wrong(field, "must be text");
};

const list =
  (each: Check): Check =>
  (value, field) => {
    if (!Array.isArray(value)) wrong(field, "must be a list");
    (value as ReadonlyArray<unknown>).forEach((item, index) => each(item, `${field}[${index}]`));
  };

const positive: Check = (value, field) => {
  if (typeof value !== "number" || !(value > 0)) wrong(field, "must be a number above 0");
};

const percent: Check = (value, field) => {
  positive(value, field);
  if ((value as number) > 100) wrong(field, "is a percent, up to 100");
};

/** As Git writes it, from the repository's root. A folder may end in `/`. */
const path: Check = (value, field) => {
  text(value, field);
  const parts = (value as string).replace(/\/$/, "").split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    wrong(field, "must be a path from the repository's root, without `.` or `..`");
  }
  // A pattern would match no file, and so guard nothing.
  if (/[*?\\]/.test(value as string)) wrong(field, "takes no `*`, `?` or `\\`: name a folder");
};

const absolute: Check = (value, field) => {
  text(value, field);
  if (!NodePath.isAbsolute(value as string)) wrong(field, "must be an absolute path");
};

const model = { instanceId: text, model: text };
const choice = object({ ...model, fallback: object(model, ["instanceId", "model"]) }, [
  "instanceId",
  "model",
]);

const project = object({
  setup: list(text),
  checks: list(text),
  protect: list(path),
  never: list(path),
  sources: object({ label: text, folder: absolute }),
});

const file = object({
  builder: choice,
  reviewer: choice,
  limits: object({ nightHours: positive, session: percent, longer: percent, points: percent }),
  mayAssume: list(text),
  projects: (value, field) => {
    for (const [folder, each] of entries(value, field)) project(each, `${field}.${folder}`);
  },
});

export function parseSettings(content: string): Settings {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch (error) {
    throw new Error(`It is not JSON: ${(error as Error).message}`, { cause: error });
  }
  file(value, "");
  return value as Settings;
}

/** No file is no settings. One that is there and cannot be read stops the night. */
export function readSettings(file: string): Settings {
  try {
    if (NodeFS.lstatSync(file, { throwIfNoEntry: false }) === undefined) return {};
    return parseSettings(NodeFS.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file}: ${(error as Error).message}`, { cause: error });
  }
}

/** The same for every folder and worktree of one repository, however its path is spelled. */
const repositoryOf = async (folder: string) =>
  NodeFS.realpathSync.native(
    (await git(folder, "rev-parse", "--path-format=absolute", "--git-common-dir")).trim(),
  );

/** The entry for the repository at `folder`. An entry that names no repository is a mistake. */
export async function projectSettings(
  settings: Settings,
  folder: string,
): Promise<ProjectSettings> {
  if (settings.projects === undefined) return {};
  const wanted = await repositoryOf(folder);
  const found: Array<[string, ProjectSettings]> = [];
  for (const [key, each] of Object.entries(settings.projects)) {
    if (!NodePath.isAbsolute(key) || !NodeFS.existsSync(NodePath.join(key, ".git"))) {
      wrong(`projects.${key}`, "is not the absolute path of a repository's folder");
    }
    if ((await repositoryOf(key)) === wanted) found.push([key, each]);
  }
  if (found.length > 1) {
    wrong(`projects.${found[1]![0]}`, `is the same repository as "projects.${found[0]![0]}"`);
  }
  return found[0]?.[1] ?? {};
}

/** The input's limits over the defaults, except that the file's lower one holds. */
export function mergeLimits<L extends Limits>(
  defaults: L,
  file: Limits | undefined,
  input: Partial<L> | undefined,
): L {
  const merged: Record<string, number> = { ...defaults, ...file, ...input } as never;
  for (const [key, value] of Object.entries(file ?? {})) {
    merged[key] = Math.min(value as number, merged[key]!);
  }
  return merged as unknown as L;
}

/** The input's setup wins, and the project's checks are added to every task's. */
export function mergeCommands<
  T extends { readonly checks: ReadonlyArray<string>; readonly kind?: "test" | undefined },
>(
  project: ProjectSettings,
  input: { readonly setup?: ReadonlyArray<string> | undefined; readonly tasks: ReadonlyArray<T> },
) {
  const added = project.checks ?? [];
  return {
    setup: input.setup?.length ? input.setup : (project.setup ?? []),
    tasks:
      added.length === 0
        ? input.tasks
        : // A test task changes nothing, so the project's checks have nothing to say about it.
          input.tasks.map((task) =>
            task.kind === "test"
              ? task
              : { ...task, checks: [...new Set([...task.checks, ...added])] },
          ),
  };
}

/** The models to try for a role, first to last. The input's own has no fallback. */
export function candidates(
  named: Model | undefined,
  choice: Choice | undefined,
): ReadonlyArray<Model> {
  if (named !== undefined) return [named];
  if (choice === undefined) return [];
  const { fallback, ...first } = choice;
  return fallback === undefined ? [first] : [first, fallback];
}
