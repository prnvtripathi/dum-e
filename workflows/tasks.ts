// Lists what could be built tonight, from GitHub issues with a label and from a folder of notes,
// and returns what a person picks in the app. It starts no agent and no night.
// Where it looks, and turning it on: docs/user/overnight.md.
//
// A stranger can have written any of it. So it is shown as plain text before it goes anywhere, and
// only what was picked, as it was shown, is in the result.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date-in-effect
// oxlint-disable effecttsgo/global-error-in-effect-catch, effecttsgo/effect-fn-opportunity
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { ideaNames, readIdea } from "./overnight/ideas.ts";
import { block, cut, visible } from "./overnight/prompts.ts";
import { scratchRepo } from "./overnight/run.ts";
import { projectSettings, readSettings } from "./overnight/settings.ts";

const { workflow, step, ask, stop, title, secrets, issues } = Dume;

const SETTINGS = NodeURL.fileURLToPath(new URL("./overnight/settings.json", import.meta.url));
const APPROVAL_WINDOW = 12 * 60 * 60_000;
const READ_EACH = 10;
const OFFERED = 10;
const TEXT_LENGTH = 4_000;
const TITLE_LENGTH = 200;

const Item = Schema.Struct({
  title: Schema.String,
  /** Where it came from. */
  source: Schema.String,
  /** Left out when it cannot be picked, for the reason in `refused`. */
  text: Schema.optional(Schema.String),
  refused: Schema.optional(Schema.String),
});

const Read = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(false), reason: Schema.String }),
  Schema.Struct({
    ok: Schema.Literal(true),
    items: Schema.Array(Item),
    problems: Schema.Array(Schema.String),
    waiting: Schema.Number,
    askedAt: Schema.Number,
  }),
]);

interface Found {
  readonly title: string;
  readonly source: string;
  /** Undefined when it was too long to read, or could not be read. */
  readonly text?: string | undefined;
  readonly refused?: string | undefined;
}

interface Sourced {
  readonly found: ReadonlyArray<Found>;
  readonly more: number;
  /** What the person should know of how it was read. */
  readonly problem?: string;
}

const TOO_LONG = "too long to show in full. Open it instead";

const oneLine = (text: string) =>
  cut(visible(text).replace(/\s+/g, " ").trim(), TITLE_LENGTH) || "(no title)";

/** Without what could hide a key from the scan, or make Git read the text as binary. */
const scanned = (text: string) =>
  text.replace(/(?![\n\t])[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}]/gu, "");

const promised = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (error) => error as Error });

/** What is shown and kept of one: its text only when all of it may be shown. */
const judge = (key: string, found: Found) =>
  Effect.gen(function* () {
    const { source, text } = found;
    const refused = (why: string, name = oneLine(found.title)) => ({
      title: name,
      source,
      refused: why,
    });
    if (found.refused !== undefined) return refused(found.refused);
    if (text === undefined || text.length > TEXT_LENGTH) return refused(TOO_LONG);
    const scratch = yield* promised(() => scratchRepo(key, scanned(`${found.title}\n${text}`)));
    const scan = yield* secrets
      .scan({ cwd: scratch.cwd, commit: "HEAD" })
      .pipe(Effect.ensuring(Effect.sync(scratch.remove)));
    if (!scan.ok) {
      // The title may be where the key is.
      return "matches" in scan
        ? refused("holds something like a key", "(title withheld)")
        : refused(scan.reason, "(title withheld)");
    }
    return { title: oneLine(found.title), source, text: visible(text) };
  });

const ALL_ISSUES = 1_000;

type Issue =
  ReturnType<typeof issues.read> extends Effect.Effect<infer A, unknown, unknown> ? A : never;

/**
 * The description, then the newest comments that fit beside it. The description is never cut: one
 * that is too long by itself is refused by its length.
 */
const withComments = (issue: Issue) => {
  if (issue.commentsUnavailable === true) {
    return `${issue.body || "(no description)"}\n\nIts comments could not be read.`;
  }
  const older = issue.commentsCursor !== null;
  if (issue.comments.length === 0 && !older) return issue.body;
  const texts = issue.comments
    .toSorted((a, b) => Date.parse(String(a.createdAt)) - Date.parse(String(b.createdAt)))
    .map(
      (comment) =>
        `${comment.author?.login ?? "someone"}, ${String(comment.createdAt).slice(0, 10)}:\n${comment.body.trim()}`,
    );
  const withNewest = (kept: number) => {
    const left = texts.length - kept;
    const note = older
      ? ["Older comments are left out."]
      : left > 0
        ? [`${left} older comment${left === 1 ? " is" : "s are"} left out.`]
        : [];
    return [
      issue.body || "(no description)",
      "Comments",
      ...note,
      ...(kept === 0 ? [] : texts.slice(-kept)),
    ].join("\n\n");
  };
  let kept = texts.length;
  while (kept > 0 && withNewest(kept).length > TEXT_LENGTH) kept--;
  return withNewest(kept);
};

/** The open issues with the label, oldest first. */
const fromIssues = (project: string, label: string) =>
  Effect.gen(function* () {
    const listed = yield* issues.list({
      project,
      state: "open",
      labels: [label],
      sort: "created",
      all: true,
    });
    const oldest = [...listed]
      .sort((a, b) => Date.parse(String(a.createdAt)) - Date.parse(String(b.createdAt)))
      .slice(0, READ_EACH);
    const found: Array<Found> = [];
    for (const entry of oldest) {
      const named = (author: string | undefined) =>
        `issue ${entry.displayKey} by ${author ?? "someone"}, label "${label}", ${entry.url}`;
      found.push(
        yield* issues.read(entry).pipe(
          Effect.map((issue) => ({
            title: issue.title,
            source: named(issue.author?.login),
            text: withComments(issue),
          })),
          Effect.catch((error) =>
            Effect.succeed({
              title: entry.title,
              source: named(entry.author?.login),
              refused: `could not be read: ${error.message}`,
            }),
          ),
        ),
      );
    }
    return {
      found,
      more: listed.length - oldest.length,
      ...(listed.length < ALL_ISSUES
        ? {}
        : { problem: "Only the newest 1,000 issues were read, so the oldest may be missing." }),
    };
  });

/** The notes in the folder, by name. A first line that is a heading names one. */
const fromFolder = (folder: string): Effect.Effect<Sourced, Error> =>
  Effect.try({
    try: () => {
      const names = ideaNames(folder);
      const found = names.slice(0, READ_EACH).map((name): Found => {
        const source = `file ${NodePath.basename(folder)}/${name}`;
        const fallback = name.slice(0, -".md".length);
        try {
          // Four bytes is the most a character takes.
          const read = readIdea(folder, name, TEXT_LENGTH * 4);
          if (read === "too long") return { title: fallback, source };
          const heading = /^\s*#+[ \t]+(.+)/.exec(read.text)?.[1];
          return { title: heading ?? fallback, source, text: read.text };
        } catch (error) {
          return {
            title: fallback,
            source,
            refused: `could not be read: ${(error as Error).message}`,
          };
        }
      });
      return { found, more: names.length - found.length };
    },
    catch: (error) => error as Error,
  });

/** One source that cannot be read leaves the other one. */
const orProblem = <E extends { readonly message: string }, R>(
  what: string,
  source: Effect.Effect<Sourced, E, R>,
) =>
  source.pipe(
    Effect.catch((error) =>
      Effect.succeed<Sourced>({
        found: [],
        more: 0,
        problem: `${what} could not be read: ${cut(error.message)}`,
      }),
    ),
  );

const read = (project: string, runId: string) =>
  Effect.gen(function* () {
    const no = (reason: string) => ({ ok: false as const, reason });
    const own = yield* promised(async () => projectSettings(readSettings(SETTINGS), project)).pipe(
      Effect.map((found) => ({ found })),
      Effect.catch((error) => Effect.succeed({ reason: `${SETTINGS}: ${error.message}` })),
    );
    if ("reason" in own) return no(own.reason);
    const { label, folder } = own.found.sources ?? {};
    if (label === undefined && folder === undefined) {
      return no(`${SETTINGS} names no \`sources\` for ${project}.`);
    }
    const problems: Array<string> = [];
    const found: Array<Found> = [];
    let waiting = 0;
    // Your own notes come first, or a busy label would take every place.
    for (const source of [
      folder === undefined ? undefined : orProblem("The folder", fromFolder(folder)),
      label === undefined ? undefined : orProblem("GitHub", fromIssues(project, label)),
    ]) {
      if (source === undefined) continue;
      const each = yield* source;
      found.push(...each.found);
      waiting += each.more;
      if (each.problem !== undefined) problems.push(each.problem);
    }
    const items: Array<(typeof Item)["Type"]> = [];
    let offered = 0;
    for (const [index, each] of found.entries()) {
      const item = yield* judge(`${runId}/item-${index}`, each);
      if ("text" in item && offered++ >= OFFERED) waiting++;
      else items.push(item);
    }
    return { ok: true as const, items, problems, waiting, askedAt: Date.now() };
  });

/** Every word a stranger could have written is inside a block, so none of it is formatting. */
const body = (night: Extract<(typeof Read)["Type"], { ok: true }>, again: string | undefined) =>
  [
    ...(again === undefined ? [] : [again]),
    ...(night.problems.length > 0 ? [block(night.problems.join("\n"))] : []),
    night.items.length === 0
      ? "There is nothing to pick."
      : block(
          night.items
            .map(
              (item, index) =>
                `${index + 1}. ${item.title}\n   ${item.refused ?? item.source}${item.refused === undefined ? "" : `\n   ${item.source}`}`,
            )
            .join("\n"),
        ),
    ...(night.waiting > 0 ? [`${night.waiting} more wait for another time.`] : []),
    "To pick, choose Pick and give the numbers, such as `1, 2`. A mark like ⟨U+202E⟩ stands for a character you would not see.",
    ...night.items.flatMap((item, index) =>
      item.text === undefined
        ? []
        : [`**Item ${index + 1}**`, block(`${item.title}\n\n${item.text || "(no description)"}`)],
    ),
  ].join("\n\n");

/** The places in `items` that `numbers` names, or undefined when it names any that cannot be. */
const picked = (numbers: string, items: ReadonlyArray<(typeof Item)["Type"]>) => {
  const words = numbers.split(/[\s,]+/).filter(Boolean);
  const places = words.map((word) => (/^\d+$/.test(word) ? Number(word) - 1 : -1));
  return words.length > 0 && places.every((place) => items[place]?.text !== undefined)
    ? [...new Set(places)].sort((a, b) => a - b)
    : undefined;
};

export default workflow(
  "tasks",
  {
    version: 1,
    payload: Schema.Struct({
      /** The repository's folder, as it is added to Dum-E. */
      project: Schema.String,
    }),
    returns: Schema.Struct({
      project: Schema.String,
      picked: Schema.Array(
        Schema.Struct({ title: Schema.String, text: Schema.String, source: Schema.String }),
      ),
    }),
  },
  Effect.fn(function* ({ project }, run) {
    const name = visible(NodePath.basename(project));
    yield* title(`Task sources for ${name}`);
    const found = yield* step.try("read", { returns: Read }, read(project, run.id));
    if (found.outcome === "failed") return yield* stop(found.reason);
    if (!found.value.ok) return yield* stop(found.value.reason);
    const list = found.value;
    if (list.items.length === 0 && list.problems.length === 0) {
      return { project, picked: [] };
    }

    // Only an answer given in the app carries a session. An agent's answer asks again.
    let lastAnswer = list.askedAt;
    let again: string | undefined;
    for (let asked = 1; asked <= 20; asked++) {
      const left = list.askedAt + APPROVAL_WINDOW - lastAnswer;
      if (left <= 0) break;
      const answer = yield* ask(`pick-${asked}`, {
        title: `Which of these for ${name}?`,
        data: { body: body(list, again) },
        choices: [
          { value: "Pick", requireReason: true, description: "Give the numbers, such as 1, 2" },
          "None",
        ],
        timeout: left,
      });
      if (Option.isNone(answer)) break;
      lastAnswer = Date.parse(answer.value.answeredAt ?? "") || lastAnswer;
      if (answer.value.answeredBySession === undefined) continue;
      if (answer.value.choice === "None") return { project, picked: [] };
      const places = picked(answer.value.reason ?? "", list.items);
      if (places === undefined) {
        again =
          "**Those numbers do not fit.** Give only numbers of items whose text is shown below.";
        continue;
      }
      return {
        project,
        picked: places.map((place) => {
          const { title, text, source } = list.items[place]!;
          return { title, text: text!, source };
        }),
      };
    }
    return yield* stop("Nobody picked from the app in time.");
  }),
);
