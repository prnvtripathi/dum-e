// Builds approved tasks overnight and leaves each one that passes its checks on a branch of its
// own. Nothing is merged or pushed. Turning it on and its limits: docs/user/overnight.md.
//
// A doubt parks the task. The input is read once, before anyone is asked, and the night goes by
// what that step stored: never by the workflow `store`, which agents can write to.
// Plain Node, errors and clock: a workflow file may import nothing from Dum-E, and is handed no more.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date-in-effect
// oxlint-disable effecttsgo/global-error-in-effect-catch, effecttsgo/effect-fn-opportunity
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { commitOf, descendsFrom, git, worktreeOf } from "./overnight/git.ts";
import { protectedChanges } from "./overnight/protected.ts";
import { runClean } from "./overnight/run.ts";

const { workflow, step, agent, ask, sleep, stop, title, agents, quota, secrets } = Dume;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const APPROVAL_WINDOW = 12 * HOUR;
const DEFAULTS = {
  taskMinutes: 120,
  turnMinutes: 60,
  checkMinutes: 20,
  nightHours: 8,
  // Percent used at which no further turn starts: the 5-hour limit, and weekly or monthly ones.
  session: 80,
  longer: 70,
};

const Text = Schema.String.check(Schema.isPattern(/\S/));
const Positive = Schema.Number.check(Schema.isGreaterThan(0));
const Commands = Schema.Array(Text);

const Task = Schema.Struct({
  title: Text,
  text: Text,
  checks: Commands.check(Schema.isMinLength(1)),
  /** The number of an earlier task, from 1. One at most until task branches are combined. */
  needs: Schema.optional(Schema.Array(Schema.Int).check(Schema.isMaxLength(1))),
  /** Protected files this task may change, as paths from the repository's root. */
  mayChange: Schema.optional(Schema.Array(Text)),
});

const Input = Schema.Struct({
  /** The repository's folder, as it is added to Dum-E. */
  project: Text,
  builder: Schema.Struct({ instanceId: Text, model: Text }),
  tasks: Schema.Array(Task).check(Schema.isMinLength(1), Schema.isMaxLength(5)),
  setup: Schema.optional(Commands),
  /** What every task starts from: the project folder's HEAD when left out. */
  base: Schema.optional(Text),
  /** Where the secret scan reads a push would go. Nothing is pushed. */
  remote: Schema.optional(Text),
  limits: Schema.optional(
    Schema.Struct({
      taskMinutes: Schema.optionalKey(Positive),
      turnMinutes: Schema.optionalKey(Positive),
      checkMinutes: Schema.optionalKey(Positive),
      nightHours: Schema.optionalKey(Positive),
      session: Schema.optionalKey(Positive),
      longer: Schema.optionalKey(Positive),
    }),
  ),
  /** A dev copy's free Replay agent may stand in for Claude or Codex. */
  trial: Schema.optional(Schema.Boolean),
});

const Night = Schema.Struct({
  project: Schema.String,
  base: Schema.String,
  date: Schema.String,
  remote: Schema.String,
  builder: Schema.Struct({ instanceId: Schema.String, model: Schema.String }),
  setup: Commands,
  tasks: Schema.Array(Task),
  limits: Schema.Struct({
    taskMinutes: Schema.Number,
    turnMinutes: Schema.Number,
    checkMinutes: Schema.Number,
    nightHours: Schema.Number,
    session: Schema.Number,
    longer: Schema.Number,
  }),
  trial: Schema.Boolean,
  askedAt: Schema.Number,
});

const Built = Schema.Struct({
  status: Schema.Literals(["done", "blocked", "tests_look_wrong"]),
  commit: Schema.optional(Schema.String),
  note: Schema.optional(Schema.String),
});

const Outcome = Schema.Struct({
  task: Schema.Number,
  title: Schema.String,
  status: Schema.Literals(["checked", "parked", "skipped", "not_run"]),
  reason: Schema.optional(Schema.String),
  branch: Schema.optional(Schema.String),
  commit: Schema.optional(Schema.String),
  threadId: Schema.optional(Schema.String),
});

const branchOf = (date: string, number: number) => `overnight-task/${date}-${number}`;

const promised = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (error) => error as Error });

const quotaCheck = (
  night: Pick<typeof Night.Type, "builder" | "limits" | "trial">,
): ReturnType<typeof quota.check> =>
  quota.check({
    ...night.builder,
    session: night.limits.session,
    longer: night.limits.longer,
    allowUnmetered: night.trial,
  });

// Only the Replay agent passes `quota.check` with no limit windows: a real account without any is
// refused. That is how a trial knows it, and the one guard a trial gets past is `agents.check`.
const agentCheck = Effect.fnUntraced(function* (
  night: Pick<typeof Night.Type, "builder" | "limits" | "trial">,
  cwd: string,
) {
  if (night.trial) {
    const room = yield* quotaCheck(night);
    if (room.ok && room.windows.length === 0) return { ok: true as const };
  }
  return yield* agents.check({ ...night.builder, cwd });
});

const refuse = (reason: string) => ({ ok: false as const, reason });

/** Everything that must hold before anyone is asked. A reason here means nothing runs. */
const prepare = (input: typeof Input.Type, runId: string) =>
  Effect.gen(function* () {
    // oxlint-disable-next-line dume/no-global-process-runtime -- a workflow file is handed no platform service.
    if (process.platform === "win32") return refuse("The night runs on macOS and Linux only.");
    const project = input.project;
    for (const [index, task] of input.tasks.entries()) {
      if (task.needs?.some((needed) => needed < 1 || needed > index)) {
        return refuse(`Task ${index + 1} can only need an earlier task.`);
      }
    }
    const limits = { ...DEFAULTS, ...input.limits };
    if (limits.turnMinutes >= limits.taskMinutes) {
      return refuse("`turnMinutes` must be less than `taskMinutes`, to leave time for the checks.");
    }
    if (limits.session > 100 || limits.longer > 100) {
      return refuse("Quota caps are percents, up to 100.");
    }
    if (!NodePath.isAbsolute(project) || !NodeFS.existsSync(project)) {
      return refuse(`There is no folder at ${project}. Give the project's absolute path.`);
    }
    const root = yield* promised(() => git(project, "rev-parse", "--show-toplevel"));
    if (NodeFS.realpathSync(root.trim()) !== NodeFS.realpathSync(project)) {
      return refuse(`${project} is not the root of a Git repository.`);
    }
    const base = yield* promised(() => commitOf(project, input.base ?? "HEAD"));
    if (base === undefined) return refuse(`There is no commit "${input.base ?? "HEAD"}".`);
    const manifest = yield* promised(() =>
      git(project, "show", `${base}:package.json`).catch(() => ""),
    );
    const remotes = yield* promised(() => git(project, "remote", "-v"));
    if (/"name"\s*:\s*"@dume\/monorepo"/.test(manifest) || /[/:]dum-e(\.git)?\s/i.test(remotes)) {
      return refuse("The night never works on Dum-E's own repository.");
    }
    const now = new Date();
    const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
      .map((part) => String(part).padStart(2, "0"))
      .join("-");
    for (const index of input.tasks.keys()) {
      const branch = branchOf(date, index + 1);
      if ((yield* promised(() => commitOf(project, `refs/heads/${branch}`))) !== undefined) {
        return refuse(`The branch ${branch} is already there. Rename or delete it first.`);
      }
    }
    const night = {
      project,
      base,
      date,
      remote: input.remote ?? "origin",
      builder: input.builder,
      setup: input.setup ?? [],
      tasks: input.tasks,
      limits,
      trial: input.trial ?? false,
      askedAt: now.getTime(),
    };
    const scan = yield* secrets.scan({ cwd: project, commit: base, remote: night.remote });
    if (!scan.ok) return refuse(scan.reason);
    const allowed = yield* agentCheck(night, project);
    // Codex, and Claude after a restart, show the deny list only once they have had a turn.
    if (!allowed.ok && !("notCheckedYet" in allowed)) return refuse(allowed.reason);
    const room = yield* quotaCheck(night);
    if (!room.ok) return refuse(room.reason);
    const failed = yield* Effect.interruptible(
      promised((signal) =>
        runClean({
          repo: project,
          commit: base,
          key: `${runId}/prepare`,
          commands: [...night.setup, ...new Set(night.tasks.flatMap((task) => task.checks))],
          commandMs: limits.checkMinutes * MINUTE,
          totalMs: limits.nightHours * HOUR,
          signal,
        }),
      ),
    );
    if (failed !== undefined) return refuse(`The unchanged code does not pass. ${failed}`);
    return { ok: true as const, night };
  });

/** Text as Markdown shows it: every mark literal, on one line. */
const plain = (text: string) => text.replace(/\s+/g, " ").replace(/[!-/:-@[-`{-~]/g, "\\$&");

/** A command or path exactly as it will run. A new line in one shows as ⏎. */
const code = (text: string) => {
  const flat = text.trim().replace(/\r?\n/g, " ⏎ ");
  const fence = "`".repeat(1 + Math.max(0, ...(flat.match(/`+/g) ?? []).map((run) => run.length)));
  const space = flat.startsWith("`") || flat.endsWith("`") ? " " : "";
  return `${fence}${space}${flat}${space}${fence}`;
};

const codes = (texts: ReadonlyArray<string>) => texts.map(code).join(", ");

/** The title is one line, as lists show it. What is being approved is the body, in Markdown. */
const question = (night: typeof Night.Type) => ({
  title: `${night.trial ? "TRIAL. " : ""}Run ${night.tasks.length} task(s) tonight in ${NodePath.basename(night.project)}?`,
  body: [
    night.tasks
      .map((task, index) =>
        [
          `${index + 1}. ${plain(task.title)}${task.needs?.length ? ` (after ${task.needs[0]})` : ""}`,
          `   - Checks: ${codes(task.checks)}`,
          ...(task.mayChange?.length ? [`   - May change: ${codes(task.mayChange)}`] : []),
        ].join("\n"),
      )
      .join("\n"),
    [
      ...(night.setup.length > 0 ? [`- Setup: ${codes(night.setup)}`] : []),
      `- Build: ${plain(`${night.builder.instanceId} ${night.builder.model}`)}`,
      "- No review yet: read the branches yourself",
      `- Up to ${night.limits.nightHours} hours, ${night.limits.taskMinutes} minutes a task, from ${code(night.base.slice(0, 10))}`,
    ].join("\n"),
    "Runs on this computer, under your account. Nothing is merged or pushed.",
  ].join("\n\n"),
});

const brief = (night: typeof Night.Type, number: number) => {
  const task = night.tasks[number - 1]!;
  return [
    `${task.title}\n\n${task.text}`,
    "You are working unattended, in a worktree and branch made for this task. Commit your work on that branch. Do not push, merge or switch branches.",
    `These commands must pass on your commit, in a clean checkout:\n${[...night.setup, ...task.checks].join("\n")}`,
    `Do not change existing tests, CI files, agent instructions, test or build settings, or the scripts in package.json${task.mayChange?.length ? `, except: ${task.mayChange.join(", ")}` : ""}. New test files are welcome.`,
    'When you are done, submit status "done" with your commit. If you cannot do the task without an answer, submit "blocked" with the question in `note`. If an existing test is wrong, submit "tests_look_wrong" and say why in `note`.',
  ].join("\n\n");
};

/** The agent's word counts for nothing: the commit is read from Git and checked from scratch. */
const check = (
  night: typeof Night.Type,
  runId: string,
  number: number,
  from: string,
  reported: string | undefined,
  deadline: number,
) =>
  Effect.gen(function* () {
    const { project, limits } = night;
    const branch = branchOf(night.date, number);
    const task = night.tasks[number - 1]!;
    const worktree = yield* promised(() => worktreeOf(project, branch));
    const allowed = yield* agentCheck(night, worktree ?? project);
    if (!allowed.ok) return refuse(allowed.reason);
    const tip = yield* promised(() => commitOf(project, `refs/heads/${branch}`));
    if (tip === undefined) return refuse(`There is no branch ${branch}.`);
    if (tip === from) return refuse("Nothing was committed.");
    if (!(yield* promised(() => descendsFrom(project, tip, from)))) {
      return refuse(`${branch} no longer descends from the commit the task started on.`);
    }
    if (reported !== undefined && (yield* promised(() => commitOf(project, reported))) !== tip) {
      return refuse(`The agent reported ${reported}, but ${branch} is at ${tip}.`);
    }
    const changed = yield* promised(() =>
      protectedChanges({
        cwd: project,
        base: from,
        commit: tip,
        mayChange: task.mayChange ?? [],
      }),
    );
    if (changed.length > 0) return refuse(`Changed protected files: ${changed.join(", ")}`);
    const scan = yield* secrets.scan({ cwd: project, commit: tip, remote: night.remote });
    if (!scan.ok) {
      const where =
        "matches" in scan
          ? ` ${scan.matches.map((m) => `${m.type} in ${m.file ?? "a commit message"}:${m.line}`).join(", ")}`
          : "";
      return refuse(`${scan.reason}${where}`);
    }
    const now = Date.now();
    const failed = yield* Effect.interruptible(
      promised((signal) =>
        runClean({
          repo: project,
          commit: tip,
          key: `${runId}/check-${number}`,
          commands: [...night.setup, ...task.checks],
          commandMs: limits.checkMinutes * MINUTE,
          totalMs: Math.min((limits.taskMinutes - limits.turnMinutes) * MINUTE, deadline - now),
          signal,
        }),
      ),
    );
    if (failed !== undefined) return refuse(failed);
    if ((yield* promised(() => commitOf(project, `refs/heads/${branch}`))) !== tip) {
      return refuse(`${branch} moved while it was being checked.`);
    }
    return { ok: true as const, commit: tip };
  });

export default workflow(
  "overnight",
  {
    version: 1,
    payload: Input,
    returns: Schema.Struct({
      trial: Schema.Boolean,
      base: Schema.String,
      pushed: Schema.Literal(false),
      tasks: Schema.Array(Outcome),
    }),
    // Two nights would take the same branch names and the same quota.
    concurrency: 1,
  },
  Effect.fn(function* (input, run) {
    const prepared = yield* step.try(
      "prepare",
      {
        returns: Schema.Union([
          Schema.Struct({ ok: Schema.Literal(true), night: Night }),
          Schema.Struct({ ok: Schema.Literal(false), reason: Schema.String }),
        ]),
      },
      prepare(input, run.id),
    );
    if (prepared.outcome === "failed") return yield* stop(prepared.reason);
    if (!prepared.value.ok) return yield* stop(prepared.value.reason);
    const night = prepared.value.night;
    const { limits, project } = night;
    yield* title(
      `${night.trial ? "Trial night" : "Overnight"}: ${night.tasks.length} task(s) in ${NodePath.basename(project)}`,
    );

    // Only an answer given in the app carries a session. An agent's answer asks again.
    let lastAnswer = night.askedAt;
    let startedAt: number | undefined;
    for (let asked = 1; startedAt === undefined; asked++) {
      const left = night.askedAt + APPROVAL_WINDOW - lastAnswer;
      if (left <= 0 || asked > 20) break;
      const { title: heading, body } = question(night);
      const answer = yield* ask(`start-${asked}`, {
        title: heading,
        data: { body },
        choices: ["Start", "Cancel"],
        timeout: left,
      });
      if (Option.isNone(answer)) break;
      lastAnswer = Date.parse(answer.value.answeredAt ?? "") || lastAnswer;
      if (answer.value.answeredBySession === undefined) continue;
      if (answer.value.choice === "Cancel") return yield* stop("Cancelled. Nothing ran.");
      startedAt = lastAnswer;
    }
    if (startedAt === undefined) {
      return yield* stop("Nobody started it from the app in time, so nothing ran.");
    }
    const nightEnd = startedAt + limits.nightHours * HOUR;

    const tasks: Array<typeof Outcome.Type> = [];
    const checked = new Map<number, string>();
    let over: string | undefined;
    for (const [index, task] of night.tasks.entries()) {
      const number = index + 1;
      const about = { task: number, title: task.title };
      const needed = task.needs?.[0];
      if (needed !== undefined && !checked.has(needed)) {
        tasks.push({ ...about, status: "skipped", reason: `Needs task ${needed}.` });
        continue;
      }
      if (over !== undefined) {
        tasks.push({ ...about, status: "not_run", reason: over });
        continue;
      }

      // Room for a turn: a limit that resets before the night ends is waited out.
      let turnMs = 0;
      let parked: string | undefined;
      for (let tries = 1; turnMs === 0; tries++) {
        const gate = yield* step(
          `gate-${number}-${tries}`,
          {
            returns: Schema.Struct({
              now: Schema.Number,
              ok: Schema.Boolean,
              reason: Schema.optional(Schema.String),
              resetsAt: Schema.optional(Schema.String),
            }),
          },
          Effect.gen(function* () {
            const room = yield* quotaCheck(night);
            const now = Date.now();
            return room.ok
              ? { now, ok: true }
              : { now, ok: false, reason: room.reason, resetsAt: room.resetsAt };
          }),
        );
        if (gate.now >= nightEnd) {
          over = `The night's ${limits.nightHours} hours were over.`;
          break;
        }
        if (gate.ok) {
          turnMs = Math.min(limits.turnMinutes * MINUTE, nightEnd - gate.now);
          break;
        }
        const resetsAt = gate.resetsAt === undefined ? undefined : Date.parse(gate.resetsAt);
        if (resetsAt === undefined) {
          parked = gate.reason;
          break;
        }
        if (resetsAt + 2 * MINUTE >= nightEnd || tries > 3) {
          over = gate.reason ?? "Out of quota.";
          break;
        }
        yield* sleep(
          `quota-${number}-${tries}`,
          Math.max(MINUTE, resetsAt + 2 * MINUTE - gate.now),
        );
      }
      if (turnMs === 0) {
        tasks.push(
          parked === undefined
            ? { ...about, status: "not_run", reason: over }
            : { ...about, status: "parked", reason: parked },
        );
        continue;
      }

      const from = needed === undefined ? night.base : checked.get(needed)!;
      const branch = branchOf(night.date, number);
      const built = yield* agent.try(`build-${number}`, {
        brief: brief(night, number),
        returns: Built,
        model: night.builder,
        project,
        title: `Overnight ${number}: ${task.title}`,
        workspace: { type: "worktree", baseRef: from, branch },
        runtimeMode: "auto",
        timeout: turnMs,
        limitWaits: 3,
      });
      const kept = {
        ...about,
        branch,
        ...(built.thread === undefined ? {} : { threadId: built.thread.threadId }),
      };
      if (built.outcome === "failed") {
        tasks.push({ ...kept, status: "parked", reason: built.reason });
        continue;
      }
      if (built.value.status !== "done") {
        tasks.push({
          ...kept,
          status: "parked",
          reason: `${built.value.status}: ${built.value.note ?? "no note"}`,
        });
        continue;
      }
      const result = yield* step.try(
        `check-${number}`,
        {
          returns: Schema.Union([
            Schema.Struct({ ok: Schema.Literal(true), commit: Schema.String }),
            Schema.Struct({ ok: Schema.Literal(false), reason: Schema.String }),
          ]),
        },
        check(night, run.id, number, from, built.value.commit, nightEnd),
      );
      // Review and fix rounds go here (3.7 PR 4): until then a failed check parks the task.
      if (result.outcome === "failed" || !result.value.ok) {
        const reason =
          result.outcome === "failed"
            ? result.reason
            : (result.value as { readonly reason: string }).reason;
        tasks.push({ ...kept, status: "parked", reason });
        continue;
      }
      checked.set(number, result.value.commit);
      tasks.push({ ...kept, status: "checked", commit: result.value.commit });
    }
    // Combining the checked branches goes here (3.7 PR 5).
    return { trial: night.trial, base: night.base, pushed: false as const, tasks };
  }),
);
