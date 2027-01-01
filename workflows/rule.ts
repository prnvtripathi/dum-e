// Adds a rule that you approve, word for word, to the agents' instruction files. An agent only
// suggests it: this file writes it. Turning it on and its limits: docs/user/rules.md.
// Plain Node, errors and clock: a workflow file may import nothing from Dum-E, and is handed no more.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date
// oxlint-disable effecttsgo/global-error-in-effect-catch, effecttsgo/effect-fn-opportunity
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { git } from "./overnight/git.ts";
import { block, visible } from "./overnight/prompts.ts";

const { workflow, step, ask, stop, title, subject, projects, secrets } = Dume;

const MAX_RULES = 20;
const MAX_LENGTH = 200;
const SAID_LENGTH = 500;
const ANSWER_WINDOW = 7 * 24 * 60 * 60_000;
const ASKS = 20;

const THIS = "This project";
const ALL = "All my projects";
const OTHER = "Other words…";

const OPEN = "<!-- dume-rules -->";
const CLOSE = "<!-- /dume-rules -->";

const Input = Schema.Struct({
  /** The main checkout of a project in Dum-E. */
  project: Schema.String,
  rule: Schema.String,
  /** What you wrote that led to it, as the agent tells it. */
  said: Schema.String,
  thread: Schema.optional(Schema.String),
});

/** Why `rule` cannot be written exactly as shown, or undefined. */
function ruleProblem(rule: string): string | undefined {
  if (/[\n\r\u2028\u2029]/.test(rule)) return "A rule is one line.";
  if (rule.includes("\t") || visible(rule) !== rule) {
    return "It holds a character you would not see, or that changes the direction of text.";
  }
  if (rule.trim() === "") return "The rule is empty.";
  if ([...rule.trim()].length > MAX_LENGTH) return `A rule is ${MAX_LENGTH} characters at most.`;
  if (rule.includes("<!--") || rule.includes("-->")) return "A rule cannot hold a comment mark.";
  // Claude reads such a name as a file to load into every conversation.
  if (/(^|\s)@[~/.]/.test(rule)) return "A rule cannot import a file with @.";
  const keys = secrets.find(rule);
  return keys.length === 0
    ? undefined
    : `It holds something that looks like a key: ${keys.join(", ")}.`;
}

const kindAt = (path: string): NodeFS.Stats | undefined => {
  try {
    return NodeFS.lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

/**
 * A file as one character a byte, so that writing it back changes no byte, whatever its encoding.
 * Undefined when there is none. A link is not followed.
 */
function readFile(path: string): string | undefined {
  const found = kindAt(path);
  if (found === undefined) return undefined;
  if (!found.isFile()) throw new Error(`${path} is a link or not a file. Nothing was written.`);
  return NodeFS.readFileSync(path, "latin1");
}

const asBytes = (text: string) => Buffer.from(text, "utf8").toString("latin1");

/** The marked section of a file: where its end mark starts, and the rules in it. */
function sectionOf(path: string, text: string) {
  const lines = text.split("\n");
  // A byte order mark reads as three characters here.
  const bare = lines.map((line) => line.replace(/^\xEF\xBB\xBF/, "").replace(/\r$/, ""));
  const marks = (mark: string) => bare.flatMap((line, index) => (line === mark ? [index] : []));
  const [open, close] = [marks(OPEN), marks(CLOSE)];
  if (open.length === 0 && close.length === 0) return undefined;
  if (open.length !== 1 || close.length !== 1 || open[0]! > close[0]!) {
    throw new Error(`The rule marks in ${path} are broken. Repair them by hand.`);
  }
  return {
    end: lines.slice(0, close[0]).reduce((length, line) => length + line.length + 1, 0),
    eol: lines[close[0]!]!.endsWith("\r") || lines[open[0]!]!.endsWith("\r") ? "\r\n" : "\n",
    rules: bare.slice(open[0]! + 1, close[0]).filter((line) => line.startsWith("- ")),
  };
}

const countIn = (path: string) => {
  const text = readFile(path);
  return text === undefined ? 0 : (sectionOf(path, text)?.rules.length ?? 0);
};

/** What the file holds once `rule` is in it; undefined when it is there already. */
function withRule(path: string, text: string, rule: string): string | "full" | undefined {
  const line = `- ${asBytes(rule)}`;
  const section = sectionOf(path, text);
  if (section !== undefined) {
    if (section.rules.includes(line)) return undefined;
    if (section.rules.length >= MAX_RULES) return "full";
    return `${text.slice(0, section.end)}${line}${section.eol}${text.slice(section.end)}`;
  }
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const gap = text === "" ? "" : text.endsWith("\n") ? eol : `${eol}${eol}`;
  return `${text}${gap}${[OPEN, "## Approved rules", "", line, CLOSE, ""].join(eol)}`;
}

/** Puts `text` at `path` in one step. A link put there meanwhile is replaced, not followed. */
function replace(path: string, text: string) {
  const mode = kindAt(path)?.mode;
  const temporary = NodePath.join(
    NodePath.dirname(path),
    `.dume-rule-${process.pid}-${Date.now()}.tmp`,
  );
  try {
    NodeFS.writeFileSync(temporary, text, { encoding: "latin1", flag: "wx" });
    if (mode !== undefined) NodeFS.chmodSync(temporary, mode & 0o777);
    NodeFS.renameSync(temporary, path);
  } finally {
    NodeFS.rmSync(temporary, { force: true });
  }
}

/** Whether `link` names `file`, which need not be there yet. */
const linksTo = (link: string, file: string) =>
  kindAt(link)?.isSymbolicLink() === true &&
  NodePath.resolve(NodePath.dirname(link), NodeFS.readlinkSync(link)) === file;

/** The files a rule goes into for this project. `project` is already the real path. */
function projectFiles(project: string): ReadonlyArray<string> {
  const agents = NodePath.join(project, "AGENTS.md");
  const claude = NodePath.join(project, "CLAUDE.md");
  const override = NodePath.join(project, "AGENTS.override.md");
  // Codex reads the override and not AGENTS.md; the other agents read AGENTS.md.
  const shared = kindAt(override) === undefined ? [agents] : [override, agents];
  // Claude reads CLAUDE.md, which has the rule already when it is AGENTS.md.
  if (linksTo(claude, agents)) return shared;
  const text = readFile(claude);
  if (text !== undefined && /^[ \t]*@(\.\/)?AGENTS\.md[ \t]*\r?$/m.test(text)) return shared;
  return [...shared, claude];
}

interface RuleHome {
  readonly agent: "claude" | "codex";
  readonly folder: string;
}

/** The files of yours that every project reads, where their folders exist. */
function homeFiles(homes: ReadonlyArray<RuleHome>): ReadonlyArray<string> {
  const seen = new Set<string>();
  return homes.flatMap(({ agent, folder }) => {
    if (!NodeFS.existsSync(folder)) return [];
    // Two accounts may share a folder under two names.
    const real = NodeFS.realpathSync(folder);
    if (seen.has(`${agent} ${real}`)) return [];
    seen.add(`${agent} ${real}`);
    if (agent === "claude") return [NodePath.join(folder, "CLAUDE.md")];
    // Codex reads only the first of these two that holds something.
    const override = NodePath.join(folder, "AGENTS.override.md");
    const used = (readFile(override) ?? "").trim() !== "";
    return [used ? override : NodePath.join(folder, "AGENTS.md")];
  });
}

/** Whether `path`, when new, is the CLAUDE.md that imports the AGENTS.md written with it. */
const importsAgents = (path: string, files: ReadonlyArray<string>) =>
  NodePath.basename(path) === "CLAUDE.md" &&
  files.includes(NodePath.join(NodePath.dirname(path), "AGENTS.md"));

/**
 * Writes the rule into every file of the choice, or into none: all are read and checked before the
 * first is changed. Nothing waits in here, so two runs cannot both take a file's last place.
 */
function write(files: ReadonlyArray<string>, rule: string) {
  const full: Array<string> = [];
  const changes = files.flatMap((path) => {
    const old = readFile(path);
    // A new CLAUDE.md beside AGENTS.md only has to name the file that holds the rules.
    if (old === undefined && importsAgents(path, files)) return [{ path, text: "@AGENTS.md\n" }];
    const text = withRule(path, old ?? "", rule);
    if (text === "full") full.push(path);
    return text === undefined || text === "full" ? [] : [{ path, text }];
  });
  if (full.length > 0) return { full, written: [] };
  for (const { path, text } of changes) replace(path, text);
  return { full, written: changes.map((change) => change.path) };
}

const promised = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (error) => error as Error });

/** The project's main checkout and your agents' folders, or why nothing may be written there. */
const checkProject = (path: string) =>
  Effect.gen(function* () {
    const known = yield* projects.check({ path });
    if (!known.ok) return { ok: false as const, reason: known.reason };
    const found = yield* promised(async () => {
      const project = NodeFS.realpathSync(path);
      const [top, own, shared] = (
        await git(
          project,
          "rev-parse",
          "--path-format=absolute",
          "--show-toplevel",
          "--git-dir",
          "--git-common-dir",
        )
      )
        .split("\n")
        .map((line) => line && NodeFS.realpathSync(line));
      return { project, main: top === project && own === shared };
    }).pipe(Effect.orElseSucceed(() => undefined));
    return found?.main
      ? {
          ok: true as const,
          project: found.project,
          homes: known.ruleHomes ?? [
            { agent: "claude" as const, folder: NodePath.join(known.home, ".claude") },
            { agent: "codex" as const, folder: NodePath.join(known.home, ".codex") },
          ],
        }
      : { ok: false as const, reason: `${path} is not the main checkout of a Git repository.` };
  });

const Target = Schema.Struct({
  path: Schema.String,
  rules: Schema.Number,
  /** It is not there yet, and will only import AGENTS.md. */
  imports: Schema.optional(Schema.Boolean),
});

/** Each choice's files and how many rules each holds. */
const Targets = Schema.Struct({ here: Schema.Array(Target), all: Schema.Array(Target) });

const targetsOf = (checked: {
  readonly project: string;
  readonly homes: ReadonlyArray<RuleHome>;
}): typeof Targets.Type => {
  const counted = (files: ReadonlyArray<string>) =>
    files.map((path) => ({
      path,
      rules: countIn(path),
      ...(kindAt(path) === undefined && importsAgents(path, files) ? { imports: true } : {}),
    }));
  return { here: counted(projectFiles(checked.project)), all: counted(homeFiles(checked.homes)) };
};

const Checked = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    project: Schema.String,
    ...Targets.fields,
    now: Schema.Number,
  }),
  Schema.Struct({ ok: Schema.Literal(false), reason: Schema.String }),
]);

/** Everything that must hold before you are asked, and what the question shows. */
const prepare = (input: typeof Input.Type) =>
  Effect.gen(function* () {
    const problem = ruleProblem(input.rule);
    if (problem !== undefined) return { ok: false as const, reason: problem };
    if (secrets.find(input.said).length > 0) {
      return { ok: false as const, reason: "The quote holds something that looks like a key." };
    }
    const checked = yield* checkProject(input.project);
    if (!checked.ok) return checked;
    return yield* promised(async () => ({
      ok: true as const,
      project: checked.project,
      ...targetsOf(checked),
      now: Date.now(),
    })).pipe(
      Effect.catch((error) => Effect.succeed({ ok: false as const, reason: error.message })),
    );
  });

const Written = Schema.Struct({
  /** Why nothing could be written, which another answer cannot change. */
  reason: Schema.optional(Schema.String),
  full: Schema.Array(Schema.String),
  written: Schema.Array(Schema.String),
  /** The files now, where the choice has one that the question did not name. Nothing was written. */
  moved: Schema.optionalKey(Targets),
});

const plain = (text: string) => visible(text).replace(/[!-/:-@[-`{-~]/g, "\\$&");

/** In a block, because the app shortens a path in running text to its file name. */
const goesInto = (choice: string, files: ReadonlyArray<typeof Target.Type>) =>
  `**${choice}** goes into:\n\n${block(
    files
      .map(
        (file) =>
          `${file.path} (${file.imports ? "new, imports AGENTS.md" : `${file.rules} of ${MAX_RULES} rules`})`,
      )
      .join("\n"),
  )}`;

export default workflow(
  "rule",
  {
    version: 1,
    payload: Input,
    returns: Schema.Struct({
      summary: Schema.String,
      rule: Schema.String,
      files: Schema.Array(Schema.String),
    }),
    // Three open questions at most. A later rule waits its turn.
    concurrency: 3,
  },
  Effect.fn(function* (input) {
    const prepared = yield* step.try("prepare", { returns: Checked }, prepare(input));
    if (prepared.outcome === "failed") return yield* stop(prepared.reason);
    if (!prepared.value.ok) return yield* stop(prepared.value.reason);
    const { project, now } = prepared.value;
    let { here, all } = prepared.value;
    const name = visible(NodePath.basename(project));
    yield* title(`Rule for ${name}`);
    if (input.thread) yield* subject({ threadId: input.thread });

    let rule = input.rule.trim();
    let note: string | undefined;
    let lastAnswer = now;
    for (let asked = 1; asked <= ASKS; asked++) {
      const left = now + ANSWER_WINDOW - lastAnswer;
      if (left <= 0) break;
      const answer = yield* ask(`rule-${asked}`, {
        title: `Add a rule to ${name}?`,
        data: {
          body: [
            ...(note === undefined ? [] : [`**${plain(note)}**`]),
            block(rule),
            goesInto(THIS, here),
            ...(all.length === 0 ? [] : [goesInto(ALL, all)]),
            "The agent says you wrote:",
            block(input.said.slice(0, SAID_LENGTH)),
          ].join("\n\n"),
        },
        choices: [
          THIS,
          ...(all.length === 0 ? [] : [ALL]),
          { value: OTHER, description: "Write the rule yourself.", requireReason: true },
          "Reject",
        ],
        timeout: left,
      });
      if (Option.isNone(answer)) break;
      const { choice, reason, answeredAt, answeredBySession } = answer.value;
      lastAnswer = Date.parse(answeredAt ?? "") || lastAnswer;
      // Only an answer given in the app carries a session. An agent's answer asks again.
      if (answeredBySession === undefined) continue;
      if (choice === "Reject") return yield* stop("Rejected. Nothing was written.");
      if (choice === OTHER) {
        const words = reason ?? "";
        const problem = ruleProblem(words);
        note = problem === undefined ? undefined : `Your words were not taken. ${problem}`;
        if (problem === undefined) rule = words.trim();
        continue;
      }
      const result = yield* step(
        `write-${asked}`,
        { returns: Written },
        Effect.gen(function* () {
          // Asked again: days may have passed since the first look.
          const checked = yield* checkProject(input.project);
          if (!checked.ok) return { reason: checked.reason, full: [], written: [] };
          return yield* promised(async () => {
            const files = choice === ALL ? homeFiles(checked.homes) : projectFiles(checked.project);
            const shown = new Set((choice === ALL ? all : here).map((file) => file.path));
            return files.every((file) => shown.has(file))
              ? write(files, rule)
              : { full: [], written: [], moved: targetsOf(checked) };
          }).pipe(
            Effect.catch((error) =>
              Effect.succeed({ reason: error.message, full: [], written: [] }),
            ),
          );
        }),
      );
      if (result.reason !== undefined) return yield* stop(result.reason);
      if (result.moved !== undefined) {
        ({ here, all } = result.moved);
        note = "The files this goes into have changed. Look at them, then answer again.";
        continue;
      }
      if (result.full.length > 0) {
        note = `${result.full.join(" and ")} holds ${MAX_RULES} rules. Remove one from the file, then answer again.`;
        continue;
      }
      const summary =
        result.written.length === 0
          ? "The rule was there already. Nothing changed."
          : choice === ALL
            ? `Written to ${result.written.join(" and ")}. New threads follow it.`
            : `Written to ${result.written.join(" and ")}, not committed. Worktrees and nights see it once you commit it.`;
      return { summary, rule, files: result.written };
    }
    return yield* stop("Nobody answered from the app in time, so nothing was written.");
  }),
);
