// Builds approved tasks overnight and combines each one that passes its checks and a review by a
// second model into `overnight/<date>`. No other branch of yours is moved and nothing is pushed.
// Turning it on and its limits: docs/user/overnight.md.
//
// A doubt parks the task. The input is read once, before anyone is asked, and the night goes by
// what that step stored: never by the workflow `store`, which agents can write to.
// Plain Node, errors and clock: a workflow file may import nothing from Dum-E, and is handed no more.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date-in-effect, effecttsgo/global-date
// oxlint-disable effecttsgo/global-error-in-effect-catch, effecttsgo/effect-fn-opportunity
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  type MainAt,
  mainAt,
  mainMoved,
  mergeCommit,
  mergeMessage,
  moveBranch,
  movedBySomeone,
} from "./overnight/combine.ts";
import { changedSize, commitOf, descendsFrom, git, worktreeOf } from "./overnight/git.ts";
import {
  block,
  buildBrief,
  coverageBrief,
  cut,
  DEFAULT_CAPS,
  describeFindings,
  FIX_ROUNDS,
  fixBrief,
  judgeBrief,
  proofBrief,
  question,
  reviewBrief,
  testBrief,
  trimFindings,
} from "./overnight/prompts.ts";
import { protectedChanges } from "./overnight/protected.ts";
import { runClean, scratchRepo } from "./overnight/run.ts";
import {
  candidates,
  mergeCommands,
  mergeLimits,
  projectSettings,
  readSettings,
} from "./overnight/settings.ts";

const { workflow, step, agent, ask, sleep, stop, title, agents, quota, secrets, nightData } = Dume;
const { pullRequests } = Dume;

/** Beside this file, so that copying a new version of the workflow leaves it alone. */
const SETTINGS = NodeURL.fileURLToPath(new URL("./overnight/settings.json", import.meta.url));
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const APPROVAL_WINDOW = 12 * HOUR;
const DEFAULTS = {
  taskMinutes: 120,
  turnMinutes: 60,
  checkMinutes: 20,
  nightHours: 8,
  ...DEFAULT_CAPS,
};

const Text = Schema.String.check(Schema.isPattern(/\S/));
const Positive = Schema.Number.check(Schema.isGreaterThan(0));
const Commands = Schema.Array(Text);

const Model = Schema.Struct({ instanceId: Text, model: Text });

const Task = Schema.Struct({
  title: Text,
  text: Text,
  /** At least one for a task that changes code. Empty for a test task. */
  checks: Commands,
  /** `test` looks and reports: no commit, checks or pull request. */
  kind: Schema.optional(Schema.Literal("test")),
  /** Numbers of earlier tasks, from 1. All must be combined first. */
  needs: Schema.optional(Schema.Array(Schema.Int)),
  /** Protected files this task may change, as paths from the repository's root. */
  mayChange: Schema.optional(Schema.Array(Text)),
  /** What must be captured from the running app before the task can be ready. */
  proof: Schema.optional(Schema.Literals(["screenshot", "recording"])),
});

const Input = Schema.Struct({
  /** The repository's folder, as it is added to Dum-E. */
  project: Text,
  /** Left out: the one in `settings.json`. */
  builder: Schema.optional(Model),
  /** Reads each checked change. Another model than the builder's. */
  reviewer: Schema.optional(Model),
  tasks: Schema.Array(Task).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
  setup: Schema.optional(Commands),
  /** What every task starts from: the project folder's HEAD when left out. */
  base: Schema.optional(Text),
  /** Where the secret scan reads a push would go. */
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
  /** `false` pushes nothing and opens no pull requests, as in a trial left to itself. */
  pullRequests: Schema.optional(Schema.Boolean),
  /** `false` leaves the build thread's line off the merge commits. */
  threadLinks: Schema.optional(Schema.Boolean),
  /** `false` leaves out the reviewer model's line about the night. */
  writtenSummary: Schema.optional(Schema.Boolean),
  /** A dev copy's free Replay agent may stand in for Claude or Codex. */
  trial: Schema.optional(Schema.Boolean),
});

const Night = Schema.Struct({
  project: Schema.String,
  base: Schema.String,
  date: Schema.String,
  remote: Schema.String,
  builder: Model,
  reviewer: Model,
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
  /** The night's own branch, `overnight/<date>`. */
  branch: Schema.String,
  threadLinks: Schema.Boolean,
  /** Absent in a night approved before pull requests, which then pushes nothing. */
  pullRequests: Schema.optional(Schema.Boolean),
  /** Absent in a night approved before there was a line, which then writes none. */
  writtenSummary: Schema.optional(Schema.Boolean),
  // From `settings.json`, read once with the input. Absent when it says nothing.
  protect: Schema.optional(Commands),
  never: Schema.optional(Commands),
  mayAssume: Schema.optional(Commands),
  builderNote: Schema.optional(Schema.String),
  reviewerNote: Schema.optional(Schema.String),
});

const Built = Schema.Struct({
  status: Schema.Literals(["done", "blocked", "tests_look_wrong"]),
  commit: Schema.optional(Schema.String),
  note: Schema.optional(Schema.String),
});

const Tested = Schema.Struct({
  what: Schema.String,
  ok: Schema.Boolean,
  detail: Schema.optional(Schema.String),
});

const TestRun = Schema.Struct({
  status: Schema.Literals(["tested", "blocked"]),
  commit: Schema.optional(Schema.String),
  items: Schema.optional(Schema.Array(Tested)),
  note: Schema.optional(Schema.String),
});

const Finding = Schema.Struct({
  file: Schema.String,
  line: Schema.Int,
  problem: Schema.String,
  reproduce: Schema.String,
  blocking: Schema.Boolean,
});

const Review = Schema.Struct({
  status: Schema.Literals(["reviewed", "blocked"]),
  commit: Schema.optional(Schema.String),
  /** Left out only by a reviewer that is blocked. */
  findings: Schema.optional(Schema.Array(Finding)),
  note: Schema.optional(Schema.String),
});

const Proved = Schema.Struct({
  status: Schema.Literals(["proved", "blocked"]),
  commit: Schema.optional(Schema.String),
  note: Schema.optional(Schema.String),
});

/** What was captured of a task, and the thread that captured it. */
const Proof = Schema.Struct({
  threadId: Schema.String,
  files: Schema.Array(nightData.ProofFile),
  note: Schema.optional(Schema.String),
});

/** What a test task reported, once it can be passed on. */
const Reported = Schema.Struct({
  now: Schema.Number,
  reason: Schema.optional(Schema.String),
  items: Schema.Array(Tested),
  proof: Schema.optional(Proof),
});

const Captured = Schema.Struct({
  now: Schema.Number,
  reason: Schema.optional(Schema.String),
  proof: Schema.optional(Proof),
});

const Checked = Schema.Struct({
  ok: Schema.Boolean,
  /** The branch's commit, when it has one. */
  tip: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  /** What failed, when it is something the builder may fix. */
  failure: Schema.optional(Schema.String),
  ms: Schema.Number,
});

const Reviewed = Schema.Struct({
  now: Schema.Number,
  /** Why there is no review to go by. */
  reason: Schema.optional(Schema.String),
  findings: Schema.Array(Finding),
});

const Outcome = Schema.Struct({
  task: Schema.Number,
  title: Schema.String,
  status: Schema.Literals(["combined", "tested", "parked", "skipped", "not_run"]),
  /** What a test task tried, bugs and all. */
  tests: Schema.optional(Schema.Array(Tested)),
  reason: Schema.optional(Schema.String),
  branch: Schema.optional(Schema.String),
  commit: Schema.optional(Schema.String),
  threadId: Schema.optional(Schema.String),
  /** Fix rounds used. */
  rounds: Schema.optional(Schema.Number),
  /** What the last review found that does not block. */
  findings: Schema.optional(Schema.Array(Finding)),
  /** The merge commit on the night's branch. */
  merge: Schema.optional(Schema.String),
  /** The builder could not go on without an answer: `reason` holds its question. */
  asked: Schema.optional(Schema.Literals(["blocked", "tests_look_wrong"])),
  /** The task's pull request and what its CI said last. */
  pr: Schema.optional(
    Schema.Struct({
      url: Schema.String,
      ci: Schema.Literals(["passing", "failing", "pending", "none"]),
    }),
  ),
  proof: Schema.optional(Proof),
  /** When the task's first turn began and its last one ended, in epoch milliseconds. */
  time: Schema.optional(Schema.Struct({ from: Schema.Number, to: Schema.Number })),
  /** Why there is no pull request, or why CI was left failing. */
  prNote: Schema.optional(Schema.String),
  /** What the task's own branch changes, not the merge. */
  size: Schema.optional(
    Schema.Struct({ files: Schema.Number, added: Schema.Number, removed: Schema.Number }),
  ),
});

/**
 * What the night's threads used, and each account's weekly limit around it. `price` is what the
 * tokens would cost at public API prices, which a subscription does not pay.
 */
const Used = Schema.Struct({
  atLeast: Schema.Boolean,
  models: Schema.Array(
    Schema.Struct({
      model: Schema.String,
      inputTokens: Schema.Number,
      cachedInputTokens: Schema.Number,
      outputTokens: Schema.Number,
    }),
  ),
  price: Schema.optional(
    Schema.Struct({ atLeast: Schema.Boolean, usd: Schema.NullOr(Schema.Number) }),
  ),
  limits: Schema.optional(
    Schema.Array(
      Schema.Struct({ account: Schema.String, before: Schema.Number, after: Schema.Number }),
    ),
  ),
});

const Weekly = Schema.Array(
  Schema.Struct({ account: Schema.String, window: Schema.String, percent: Schema.Number }),
);

const MainSchema = Schema.Struct({
  branch: Schema.String,
  local: Schema.NullOr(Schema.String),
  remote: Schema.optional(Schema.NullOr(Schema.String)),
});

/** A look at the default branch: what moved, and whether the remote could be read. */
const Looked = Schema.Struct({ moved: Schema.optional(Schema.String), read: Schema.Boolean });

const branchOf = (date: string, number: number) => `overnight-task/${date}-${number}`;

const promised = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (error) => error as Error });

type Guarded = Pick<typeof Night.Type, "limits" | "trial">;
type Role = (typeof Model)["Type"];

const quotaCheck = (night: Guarded, who: Role): ReturnType<typeof quota.check> =>
  quota.check({
    ...who,
    session: night.limits.session,
    longer: night.limits.longer,
    allowUnmetered: night.trial,
  });

/** How full each of the night's accounts is for the week. One that cannot be read is left out. */
const weekly = (night: typeof Night.Type, name: string) =>
  step.try(
    name,
    { returns: Weekly },
    Effect.gen(function* () {
      const read: Array<(typeof Weekly.Type)[number]> = [];
      for (const who of [night.builder, night.reviewer]) {
        if (read.some((each) => each.account === who.instanceId)) continue;
        // No cap of the night's: a reading is wanted however full the account is.
        const room = yield* quotaCheck(
          { trial: night.trial, limits: { ...night.limits, session: 100, longer: 100 } },
          who,
        );
        const window = room.ok ? room.windows.find((each) => each.kind === "weekly") : undefined;
        if (window !== undefined) {
          read.push({ account: who.instanceId, window: window.id, percent: window.usedPercent });
        }
      }
      return read;
    }),
  );

/** The night's use, and its line. Neither may keep the result from being saved. */
const reportExtras = Effect.fnUntraced(function* (
  night: typeof Night.Type,
  input: {
    readonly threads: ReadonlyArray<string>;
    readonly builds: ReadonlyArray<string>;
    readonly before: (typeof Weekly)["Type"];
    readonly facts: string;
  },
) {
  const after = yield* weekly(night, "limits-end");
  const tokens = yield* step.try(
    "used",
    {
      returns: Schema.Struct({
        atLeast: Used.fields.atLeast,
        models: Used.fields.models,
        price: Used.fields.price,
      }),
    },
    Effect.suspend(() => nightData.used(input.threads)),
  );
  const limits = (after.outcome === "done" ? after.value : []).flatMap((now) => {
    const then = input.before.find(
      (each) => each.account === now.account && each.window === now.window,
    );
    return then === undefined
      ? []
      : [{ account: now.account, before: then.percent, after: now.percent }];
  });
  const used =
    tokens.outcome === "done"
      ? { ...tokens.value, ...(limits.length === 0 ? {} : { limits }) }
      : undefined;
  if (night.writtenSummary !== true) return { used, written: undefined };
  const wrote = yield* step.try(
    "written",
    { returns: Schema.Struct({ line: Schema.optional(Schema.String) }) },
    Effect.gen(function* () {
      const room = yield* quotaCheck(night, night.reviewer);
      if (!room.ok) return {};
      const line = yield* nightData.write({
        instanceId: night.reviewer.instanceId,
        model: night.reviewer.model,
        facts: input.facts,
        threadIds: input.builds,
      });
      return Option.isSome(line) ? { line: line.value } : {};
    }),
  );
  return { used, written: wrote.outcome === "done" ? wrote.value.line : undefined };
});

// Only the Replay agent passes `quota.check` with no limit windows: a real account without any is
// refused. That is how a trial knows it, and the one guard a trial gets past is `agents.check`.
const agentCheck = Effect.fnUntraced(function* (night: Guarded, who: Role, cwd: string) {
  if (night.trial) {
    const room = yield* quotaCheck(night, who);
    if (room.ok && room.windows.length === 0) return { ok: true as const };
  }
  return yield* agents.check({ ...who, cwd });
});

/** The kind of key `text` holds, or why it could not be told. Undefined when it may be passed on. */
const keyIn = (key: string, text: string) =>
  Effect.gen(function* () {
    const scratch = yield* promised(() => scratchRepo(key, text));
    const scan = yield* secrets
      .scan({ cwd: scratch.cwd, commit: "HEAD" })
      .pipe(Effect.ensuring(Effect.sync(scratch.remove)));
    if (scan.ok) return undefined;
    return "matches" in scan
      ? `It holds something that looks like a key: ${[...new Set(scan.matches.map((m) => m.type))].join(", ")}.`
      : scan.reason;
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
      if (task.kind !== "test" && task.checks.length === 0) {
        return refuse(`Task ${index + 1} needs at least one check.`);
      }
      if (task.needs?.some((needed) => input.tasks[needed - 1]!.kind === "test")) {
        return refuse(`Task ${index + 1} needs a test task, which leaves nothing to build on.`);
      }
    }
    const read = yield* Effect.try({
      try: () => ({ settings: readSettings(SETTINGS) }),
      catch: (error) => error as Error,
    }).pipe(Effect.catch((error) => Effect.succeed({ reason: error.message })));
    if ("reason" in read) return refuse(read.reason);
    const { settings } = read;
    const limits = mergeLimits(DEFAULTS, settings.limits, input.limits);
    const roles = {
      builder: candidates(input.builder, settings.builder),
      reviewer: candidates(input.reviewer, settings.reviewer),
    };
    for (const [role, models] of Object.entries(roles)) {
      if (models.length === 0) {
        return refuse(`No ${role} is named, in the input or in settings.json.`);
      }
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
    // Git makes no merge commit without one, which would park every task at its last step.
    const named = yield* promised(() =>
      git(project, "var", "GIT_COMMITTER_IDENT").then(
        () => true,
        () => false,
      ),
    );
    if (!named) {
      return refuse("Git has no name and email for commits here. Set user.name and user.email.");
    }
    const own = yield* promised(() =>
      projectSettings(settings, project).then(
        (found) => ({ found }),
        (error: Error) => ({ reason: `${SETTINGS}: ${error.message}` }),
      ),
    );
    if ("reason" in own) return refuse(own.reason);
    const { setup, tasks } = mergeCommands(own.found, input);
    const { protect, never } = own.found;
    const now = new Date();
    const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
      .map((part) => String(part).padStart(2, "0"))
      .join("-");
    const combined = `overnight/${date}`;
    // `overnight` itself too: Git cannot hold it beside `overnight/<date>`.
    for (const branch of [
      "overnight",
      combined,
      ...tasks.map((_, index) => branchOf(date, index + 1)),
    ]) {
      if ((yield* promised(() => commitOf(project, `refs/heads/${branch}`))) !== undefined) {
        return refuse(`The branch ${branch} is already there. Rename or delete it first.`);
      }
    }
    const remote = input.remote ?? "origin";
    const scan = yield* secrets.scan({ cwd: project, commit: base, remote });
    if (!scan.ok) return refuse(scan.reason);
    const guarded = { limits, trial: input.trial ?? false };
    /** The first of a role's models that may work now, and why an earlier one was passed over. */
    const pick = Effect.fnUntraced(function* (models: ReadonlyArray<Role>, builds: boolean) {
      const reasons: Array<string> = [];
      for (const who of models) {
        // It asks before file edits even in Auto mode, which stalls a night.
        if (builds && /haiku/i.test(who.model)) {
          reasons.push("Claude Haiku asks before each file edit, so it cannot build unattended.");
          continue;
        }
        const allowed = yield* agentCheck(guarded, who, project);
        // Codex, and Claude after a restart, show the deny list only once they have had a turn.
        if (!allowed.ok && !("notCheckedYet" in allowed)) {
          reasons.push(allowed.reason);
          continue;
        }
        const room = yield* quotaCheck(guarded, who);
        if (!room.ok) {
          reasons.push(room.reason);
          continue;
        }
        return { ok: true as const, who, note: reasons[0] };
      }
      return refuse(reasons.join(" Its fallback: "));
    });
    const builder = yield* pick(roles.builder, true);
    if (!builder.ok) return builder;
    const reviewer = yield* pick(roles.reviewer, false);
    if (!reviewer.ok) return reviewer;
    if (reviewer.who.model === builder.who.model) {
      return refuse("The reviewer must be a different model from the builder.");
    }
    const night = {
      project,
      base,
      date,
      remote,
      builder: builder.who,
      reviewer: reviewer.who,
      setup,
      tasks,
      limits,
      trial: guarded.trial,
      askedAt: now.getTime(),
      branch: combined,
      threadLinks: input.threadLinks ?? true,
      // A trial is a rehearsal, so it publishes nothing unless asked to.
      pullRequests: input.pullRequests ?? !guarded.trial,
      writtenSummary: input.writtenSummary ?? true,
      ...(protect?.length ? { protect } : {}),
      ...(never?.length ? { never } : {}),
      ...(settings.mayAssume?.length ? { mayAssume: settings.mayAssume } : {}),
      ...(builder.note === undefined ? {} : { builderNote: builder.note }),
      ...(reviewer.note === undefined ? {} : { reviewerNote: reviewer.note }),
    };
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
    if (failed !== undefined) {
      const held = yield* keyIn(`${runId}/prepare`, failed);
      return refuse(
        `The unchanged code does not pass. ${held === undefined ? failed : `Output withheld. ${held}`}`,
      );
    }
    return { ok: true as const, night };
  });

/** The agent's word counts for nothing: the commit is read from Git and checked from scratch. */
const check = (
  night: typeof Night.Type,
  input: {
    readonly key: string;
    readonly number: number;
    /** What the task started from, and the commit the last round left. */
    readonly from: string;
    readonly before: string | undefined;
    readonly reported: string | undefined;
    readonly leftMs: number;
    readonly nightEnd: number;
  },
) =>
  Effect.gen(function* () {
    const started = Date.now();
    const { project, limits } = night;
    const { from, reported } = input;
    const branch = branchOf(night.date, input.number);
    const task = night.tasks[input.number - 1]!;
    const tip = yield* promised(() => commitOf(project, `refs/heads/${branch}`));
    const park = (reason: string) => ({
      ok: false,
      tip,
      reason,
      ms: Date.now() - started,
    });
    const fixable = (reason: string, failure: string) => ({ ...park(reason), failure });
    const worktree = yield* promised(() => worktreeOf(project, branch));
    const allowed = yield* agentCheck(night, night.builder, worktree ?? project);
    if (!allowed.ok) return park(allowed.reason);
    if (tip === undefined) return park(`There is no branch ${branch}.`);
    if (input.before !== undefined && tip === input.before) {
      return park("The fix made no new commit.");
    }
    if (tip === from) return park("Nothing was committed.");
    if (!(yield* promised(() => descendsFrom(project, tip, from)))) {
      return park(`${branch} no longer descends from the commit the task started on.`);
    }
    if (reported !== undefined && (yield* promised(() => commitOf(project, reported))) !== tip) {
      return park(`The agent reported ${reported}, but ${branch} is at ${tip}.`);
    }
    // Before anything that a builder could be sent back for: a key goes to no agent.
    const scan = yield* secrets.scan({ cwd: project, commit: tip, remote: night.remote });
    if (!scan.ok) {
      const where =
        "matches" in scan
          ? ` ${scan.matches.map((m) => `${m.type} in ${m.file ?? "a commit message"}:${m.line}`).join(", ")}`
          : "";
      return park(`${scan.reason}${where}`);
    }
    const changed = yield* promised(() =>
      protectedChanges({
        cwd: project,
        base: from,
        commit: tip,
        mayChange: task.mayChange ?? [],
        protect: night.protect,
        never: night.never,
      }),
    );
    if (changed.length > 0) {
      const reason = `Changed protected files: ${cut(changed.join(", "), 2_000)}`;
      return fixable(reason, reason);
    }
    const failed = yield* Effect.interruptible(
      promised((signal) =>
        runClean({
          repo: project,
          commit: tip,
          key: input.key,
          commands: [...night.setup, ...task.checks],
          commandMs: limits.checkMinutes * MINUTE,
          totalMs: Math.min(input.leftMs, input.nightEnd - Date.now()),
          signal,
        }),
      ),
    );
    if (failed !== undefined) {
      const held = yield* keyIn(input.key, failed);
      // The first line is the command and how it failed; the rest is what it printed.
      const which = failed.split("\n", 1)[0]!;
      return held === undefined
        ? fixable(failed, which)
        : park(`${which} Output withheld. ${held}`);
    }
    if ((yield* promised(() => commitOf(project, `refs/heads/${branch}`))) !== tip) {
      return park(`${branch} moved while it was being checked.`);
    }
    return { ok: true, tip, ms: Date.now() - started };
  });

/** What the builder's worktree holds uncommitted, which a review must leave as it was. */
const uncommitted = (project: string, branch: string) =>
  promised(async () => {
    const worktree = await worktreeOf(project, branch);
    return worktree === undefined ? "" : git(worktree, "status", "--porcelain");
  });

/**
 * Whether a finished turn of the reviewer is a review of `commit` to go by. It also puts the task
 * branch back if it moved: nothing the reviewer makes may end up on it.
 */
const judgeReview = (
  night: typeof Night.Type,
  input: {
    readonly key: string;
    readonly number: number;
    readonly commit: string;
    readonly dirt: string;
    readonly cwd: string;
    readonly failed: string | undefined;
    readonly review: (typeof Review)["Type"] | undefined;
  },
) =>
  Effect.gen(function* () {
    const { project } = night;
    const { commit, review } = input;
    const branch = branchOf(night.date, input.number);
    const judged = (
      reason: string | undefined,
      findings: (typeof Reviewed)["Type"]["findings"],
    ) => ({ now: Date.now(), reason, findings });
    const none = (reason: string) => judged(reason, []);
    const tip = yield* promised(() => commitOf(project, `refs/heads/${branch}`));
    if (tip !== commit) {
      yield* promised(() =>
        git(project, "update-ref", `refs/heads/${branch}`, commit, ...(tip ? [tip] : [])),
      );
      return none(
        `${branch} moved during the review, to ${tip ?? "nothing"}. It was put back at ${commit}.`,
      );
    }
    if ((yield* uncommitted(project, branch)) !== input.dirt) {
      return none("Files in the builder's worktree changed during the review.");
    }
    if (review === undefined) return none(`No review: ${cut(input.failed ?? "it gave none")}`);
    const allowed = yield* agentCheck(night, night.reviewer, input.cwd);
    if (!allowed.ok) return none(`No review to go by. ${allowed.reason}`);
    if (review.status === "blocked") {
      return none(`The reviewer could not review it: ${cut(review.note ?? "no note")}`);
    }
    const read = review.commit;
    if (read === undefined || (yield* promised(() => commitOf(project, read))) !== commit) {
      return none(`The review is of ${read ?? "no commit"}, not of ${commit}.`);
    }
    if (review.findings === undefined) return none("The review gave no list of findings.");
    const findings = trimFindings(review.findings);
    const held = yield* keyIn(input.key, describeFindings(findings));
    if (held !== undefined) return none(`The review was withheld. ${held}`);
    return judged(undefined, findings);
  });

/** Room for one turn of `who`: a limit that resets before the night ends is waited out. */
const roomFor = Effect.fnUntraced(function* (
  night: typeof Night.Type,
  who: Role,
  /** Said by the step, which is how the morning report knows the task it is on. */
  task: number,
  /** Names the steps, apart for each turn asked for. */
  name: string,
  /** The step this makes room for, which is how the report finds the task's thread. */
  turn: string,
  nightEnd: number,
  and: Effect.Effect<string | undefined, Error, never> | undefined,
) {
  for (let tries = 1; ; tries++) {
    const gate = yield* step(
      `${name}-${tries}`,
      {
        returns: Schema.Struct({
          task: Schema.optionalKey(Schema.Number),
          turn: Schema.optionalKey(Schema.String),
          now: Schema.Number,
          ok: Schema.Boolean,
          reason: Schema.optional(Schema.String),
          resetsAt: Schema.optional(Schema.String),
          /** How full the account's 5-hour window was, which the report draws. */
          account: Schema.optionalKey(Schema.String),
          session: Schema.optionalKey(Schema.Number),
          /** The builder's uncommitted files before a review. */
          dirt: Schema.optional(Schema.String),
        }),
      },
      Effect.gen(function* () {
        const room = yield* quotaCheck(night, who);
        if (!room.ok) {
          return {
            task,
            turn,
            now: Date.now(),
            ok: false,
            reason: room.reason,
            resetsAt: room.resetsAt,
          };
        }
        const window = room.windows.find((each) => each.kind === "session");
        const used =
          window === undefined ? {} : { account: who.instanceId, session: window.usedPercent };
        if (and === undefined) return { task, turn, now: Date.now(), ok: true, ...used };
        // A reviewer has had no turn here yet when Codex cannot say what it enforces.
        const allowed = yield* agentCheck(night, who, night.project);
        if (!allowed.ok && !("notCheckedYet" in allowed)) {
          return { task, turn, now: Date.now(), ok: false, reason: allowed.reason };
        }
        // Unreadable files park this task: failing the step would pause the whole night.
        return yield* and.pipe(
          Effect.match({
            onSuccess: (dirt) => ({ task, turn, now: Date.now(), ok: true, dirt, ...used }),
            onFailure: (error) => ({
              task,
              turn,
              now: Date.now(),
              ok: false,
              reason: cut(error.message, 2_000),
            }),
          }),
        );
      }),
    );
    if (gate.now >= nightEnd) {
      return { over: `The night's ${night.limits.nightHours} hours were over.` };
    }
    if (gate.ok) return { now: gate.now, dirt: gate.dirt ?? "" };
    const resetsAt = gate.resetsAt === undefined ? undefined : Date.parse(gate.resetsAt);
    if (resetsAt === undefined) return { parked: gate.reason ?? "No room for a turn." };
    if (resetsAt + 2 * MINUTE >= nightEnd || tries > 3) {
      return { over: gate.reason ?? "Out of quota." };
    }
    yield* sleep(`${name}-${tries}-wait`, Math.max(MINUTE, resetsAt + 2 * MINUTE - gate.now));
  }
});

/** How often one turn waits out a usage limit. */
const LIMIT_WAITS = 3;
const GO_ON = "Continue where you left off.";

/** `answer` is there when none of `over`, `parked` and `timedOut` is. */
interface Taken<A> {
  readonly over?: string | undefined;
  readonly parked?: string | undefined;
  readonly timedOut?: boolean;
  readonly now?: number | undefined;
  readonly dirt?: string | undefined;
  readonly answer?: A;
  readonly thread: { readonly threadId: string } | undefined;
  /** What tries that ended on a usage limit took. */
  readonly earlier: number;
}

/**
 * One turn of `who`, once there is room for it. A usage limit is waited out here and not by the
 * step, so the night's caps are read again before the agent goes on.
 */
const turnFor = <
  A extends {
    readonly outcome: string;
    readonly thread?: { readonly threadId: string } | undefined;
    readonly usageLimited?: boolean | undefined;
    readonly resetAt?: string | undefined;
  },
  E,
  R,
>(input: {
  readonly night: typeof Night.Type;
  readonly who: Role;
  readonly task: number;
  readonly gate: string;
  readonly name: string;
  readonly nightEnd: number;
  readonly and?: Effect.Effect<string | undefined, Error, never> | undefined;
  /** What the task has left, less what this turn's earlier tries took. */
  readonly turnMs: (now: number, spent: number) => number;
  readonly thread: { readonly threadId: string } | undefined;
  readonly ask: (
    step: string,
    thread: { readonly threadId: string } | undefined,
    timeout: number,
  ) => Effect.Effect<A, E, R>;
}) =>
  Effect.gen(function* () {
    const out = (taken: Taken<A>) => taken;
    let thread = input.thread;
    /** What tries that ended on a limit took. */
    let earlier = 0;
    for (let waits = 0; ; waits++) {
      const after = waits === 0 ? "" : `-after-${waits}`;
      const room = yield* roomFor(
        input.night,
        input.who,
        input.task,
        `${input.gate}${after}`,
        `${input.name}${after}`,
        input.nightEnd,
        input.and,
      );
      if (room.over !== undefined || room.parked !== undefined)
        return out({ over: room.over, parked: room.parked, thread, earlier });
      const timeout = input.turnMs(room.now!, earlier);
      if (timeout <= 0) return out({ timedOut: true, thread, earlier });
      const answer = yield* input.ask(`${input.name}${after}`, thread, timeout);
      thread = answer.thread ?? thread;
      const done = out({ now: room.now, dirt: room.dirt, answer, thread, earlier });
      if (answer.outcome === "done" || answer.usageLimited !== true) return done;
      const resetsAt = answer.resetAt === undefined ? Number.NaN : Date.parse(answer.resetAt);
      if (!(waits < LIMIT_WAITS && resetsAt + 2 * MINUTE < input.nightEnd) || !thread) return done;
      const limited = yield* step(
        `${input.name}${after}-limit`,
        { returns: Schema.Number },
        Effect.sync(() => Date.now()),
      );
      earlier += Math.max(0, limited - room.now!);
      yield* sleep(
        `${input.name}${after}-limit-wait`,
        Math.max(0, resetsAt + 2 * MINUTE - limited),
      );
    }
  });

/**
 * Whether a finished turn of the prover left proof to go by: what its browser tools saved, not what
 * it says it did.
 */
const judgeProof = (
  night: typeof Night.Type,
  input: {
    readonly key: string;
    readonly number: number;
    readonly commit: string;
    readonly since: number;
    readonly cwd: string;
    readonly threadId: string | undefined;
    readonly failed: string | undefined;
    readonly proved: (typeof Proved)["Type"] | undefined;
  },
) =>
  Effect.gen(function* () {
    const { proved, threadId } = input;
    const none = (reason: string) => ({ now: Date.now(), reason });
    const task = night.tasks[input.number - 1]!;
    if (proved === undefined || threadId === undefined) {
      return none(cut(input.failed ?? "The agent gave nothing.", 2_000));
    }
    const note = proved.note === undefined ? undefined : cut(proved.note);
    const held = note === undefined ? undefined : yield* keyIn(input.key, note);
    if (held !== undefined) return none(`Its note was withheld. ${held}`);
    if (proved.status === "blocked") return none(note ?? "It could not show the task working.");
    const head = yield* promised(() => commitOf(input.cwd, "HEAD"));
    if (head !== input.commit) {
      return none(`What it ran was at ${head ?? "no commit"}, not at ${input.commit}.`);
    }
    const files = yield* nightData.proof({ threadId, since: input.since });
    const missing = (["screenshot", ...(task.proof === "recording" ? ["recording"] : [])] as const)
      .filter((kind) => !files.some((file) => file.kind === kind))
      .join(" or ");
    if (missing !== "") return none(`It saved no ${missing}.`);
    return {
      now: Date.now(),
      proof: { threadId, files, ...(note === undefined ? {} : { note }) },
    };
  });

/** Compares the default branch, here and on the remote, with where the night found it. */
const look = (night: typeof Night.Type, name: string, found: MainAt) =>
  step(
    name,
    { returns: Looked },
    promised(async () => {
      const now = await mainAt(night.project, night.remote, found.branch);
      return { moved: mainMoved(found, now, night.remote), read: now.remote !== undefined };
    }),
  );

/** Builds the merge of a reviewed task and checks it. No ref moves here. */
const merge = (
  night: typeof Night.Type,
  input: {
    readonly key: string;
    readonly number: number;
    readonly commit: string;
    readonly threadId: string;
    /** Where the night's branch was left, and the tasks already on it. */
    readonly tip: string | undefined;
    readonly combined: ReadonlyArray<number>;
    readonly nightEnd: number;
  },
) =>
  Effect.gen(function* () {
    const { project, branch, limits } = night;
    const failed = (reason: string) => ({ ok: false, reason });
    const at = yield* promised(() => commitOf(project, `refs/heads/${branch}`));
    if (at !== input.tip) return failed(movedBySomeone(branch, at, input.tip));
    const task = night.tasks[input.number - 1]!;
    const made = yield* promised(() =>
      mergeCommit({
        cwd: project,
        onto: input.tip ?? night.base,
        commit: input.commit,
        message: mergeMessage(
          input.number,
          task.title,
          night.threadLinks ? input.threadId : undefined,
        ),
      }),
    );
    if ("conflicts" in made) {
      return failed(`It conflicts with ${branch} in ${cut(made.conflicts.join(", "), 2_000)}.`);
    }
    const scan = yield* secrets.scan({ cwd: project, commit: made.commit, remote: night.remote });
    if (!scan.ok) {
      const where =
        "matches" in scan
          ? ` ${scan.matches.map((m) => `${m.type} in ${m.file ?? "a commit message"}:${m.line}`).join(", ")}`
          : "";
      return failed(`${scan.reason}${where}`);
    }
    const checks = [...input.combined, input.number].flatMap(
      (number) => night.tasks[number - 1]!.checks,
    );
    const broke = yield* Effect.interruptible(
      promised((signal) =>
        runClean({
          repo: project,
          commit: made.commit,
          key: input.key,
          commands: [...night.setup, ...new Set(checks)],
          commandMs: limits.checkMinutes * MINUTE,
          totalMs: input.nightEnd - Date.now(),
          signal,
        }),
      ),
    );
    if (broke === undefined) return { ok: true, commit: made.commit };
    const held = yield* keyIn(input.key, broke);
    const output =
      held === undefined ? broke : `${broke.split("\n", 1)[0]!} Output withheld. ${held}`;
    return failed(`Combined with the other tasks, it does not pass. ${output}`);
  });

/** What a task starts from: only what it needs, so that its pull request shows little else. */
const startOf = Effect.fnUntraced(function* (
  night: typeof Night.Type,
  number: number,
  needed: ReadonlyArray<number>,
  made: ReadonlyMap<number, { readonly commit: string }>,
) {
  if (needed.length < 2) {
    return { from: needed.length === 0 ? night.base : made.get(needed[0]!)!.commit };
  }
  const joined = yield* step.try(
    `from-${number}`,
    {
      returns: Schema.Struct({
        from: Schema.optional(Schema.String),
        reason: Schema.optional(Schema.String),
      }),
    },
    promised(async () => {
      let from = made.get(needed[0]!)!.commit;
      for (const each of needed.slice(1)) {
        const merged = await mergeCommit({
          cwd: night.project,
          onto: from,
          commit: made.get(each)!.commit,
          message: `Overnight task ${number}: start from task ${needed.join(", ")}`,
        });
        if ("conflicts" in merged) {
          return {
            reason: `What it needs conflicts in ${cut(merged.conflicts.join(", "), 2_000)}.`,
          };
        }
        from = merged.commit;
      }
      return { from };
    }),
  );
  return joined.outcome === "done" ? joined.value : { from: undefined, reason: joined.reason };
});

/** Merges a reviewed commit into the night's branch. `merge` is set when it got there. */
const combine = Effect.fnUntraced(function* (
  night: typeof Night.Type,
  run: { readonly id: string },
  input: {
    readonly number: number;
    readonly suffix: string;
    readonly commit: string;
    readonly threadId: string;
    readonly tip: string | undefined;
    readonly combined: ReadonlyArray<number>;
    readonly nightEnd: number;
    readonly found: MainAt;
  },
) {
  const { project } = night;
  const { suffix, tip, found } = input;
  const result = (given: {
    readonly merge?: string | undefined;
    readonly reason?: string | undefined;
    readonly moved?: string | undefined;
  }) => given;
  const merged = yield* step.try(
    `merge-${suffix}`,
    {
      returns: Schema.Struct({
        ok: Schema.Boolean,
        commit: Schema.optional(Schema.String),
        reason: Schema.optional(Schema.String),
      }),
    },
    merge(night, {
      key: `${run.id}/merge-${suffix}`,
      number: input.number,
      commit: input.commit,
      threadId: input.threadId,
      tip,
      combined: input.combined,
      nightEnd: input.nightEnd,
    }),
  );
  if (merged.outcome === "failed" || !merged.value.ok) {
    return result({ reason: merged.outcome === "failed" ? merged.reason : merged.value.reason });
  }
  const made = merged.value.commit!;
  // Apart from the check, so that asking again after a restart only finds it done.
  const move = yield* step.try(
    `move-${suffix}`,
    {
      returns: Schema.Struct({
        moved: Schema.optional(Schema.String),
        reason: Schema.optional(Schema.String),
      }),
    },
    promised(async () => {
      // The checks took a while: nothing is combined once the default branch has moved.
      const gone = mainMoved(
        found,
        await mainAt(project, night.remote, found.branch),
        night.remote,
      );
      if (gone !== undefined) return { moved: gone };
      const ref = { cwd: project, branch: night.branch, from: tip, to: made };
      return { reason: await moveBranch(ref) };
    }),
  );
  if (move.outcome === "failed") return result({ reason: move.reason });
  if (move.value.moved !== undefined) return result({ moved: move.value.moved });
  if (move.value.reason !== undefined) return result({ reason: move.value.reason });
  return result({ merge: made });
});

const firstLine = (text: string) => cut(text.split("\n", 1)[0]!, 200);

/** The night in words, which the run page and its lists show first. */
const CI_MINUTES = 60;

/** The pull request's words: what was asked, and what the night did with it. */
const pullRequestBody = (
  night: typeof Night.Type,
  task: typeof Task.Type,
  outcome: {
    readonly rounds?: number | undefined;
    readonly findings?: ReadonlyArray<unknown> | undefined;
  },
  shows: ReadonlyArray<number>,
) =>
  [
    block(task.text),
    `Built by ${night.builder.model} and reviewed by ${night.reviewer.model} in an unattended night, after ${outcome.rounds ?? 0} fix round(s), with ${outcome.findings?.length ?? 0} open finding(s).`,
    `Checks that passed: ${task.checks.map((check) => `\`${check}\``).join(", ")}`,
    ...(shows.length === 0
      ? []
      : [`This also shows the commits of task ${shows.join(", ")} until those merge.`]),
  ].join("\n\n");

const summarize = (
  night: typeof Night.Type,
  tasks: ReadonlyArray<typeof Outcome.Type>,
  tip: string | undefined,
  main: string,
) => {
  const count = tasks.filter((task) => task.status === "combined").length;
  const bugs = (task: typeof Outcome.Type) => {
    const found = task.tests?.filter((item) => !item.ok).length ?? 0;
    return task.status === "tested" ? ` [${found} bug(s) found]` : "";
  };
  return [
    tip === undefined
      ? `Nothing was combined, so ${night.branch} was not made.`
      : `${count} of ${tasks.length} task(s) combined into ${night.branch}, at ${tip.slice(0, 10)}. ${night.branch} is not pushed.`,
    ...tasks.map(
      (task) =>
        `${task.task}. ${task.status.replace("_", " ")}: ${task.title.replace(/\s+/g, " ")}${bugs(task)}${task.reason === undefined ? "" : ` (${firstLine(task.reason)})`}${task.pr === undefined ? "" : ` ${task.pr.url} CI ${task.pr.ci}`}${task.prNote === undefined ? "" : ` (${firstLine(task.prNote)})`}`,
    ),
    main,
  ].join("\n");
};

interface Resume {
  readonly thread: { readonly threadId: string } | undefined;
  readonly rounds: number;
  readonly spent: number;
  readonly before: string | undefined;
  readonly failures: ReadonlyArray<string>;
  readonly feedback: string;
  readonly sentBack: string;
}

const KEPT_TESTS = 20;

/** What a tester reported, and the proof it saved. Its word counts only for what it says it saw. */
const judgeTest = (
  night: typeof Night.Type,
  input: {
    readonly key: string;
    readonly number: number;
    readonly commit: string;
    readonly since: number;
    readonly cwd: string;
    readonly threadId: string | undefined;
    readonly failed: string | undefined;
    readonly run: (typeof TestRun)["Type"] | undefined;
  },
) =>
  Effect.gen(function* () {
    const { run, threadId } = input;
    const none = (reason: string) => ({ now: Date.now(), reason, items: [] });
    const task = night.tasks[input.number - 1]!;
    if (run === undefined || threadId === undefined) {
      return none(cut(input.failed ?? "The agent gave nothing.", 2_000));
    }
    const allowed = yield* agentCheck(night, night.builder, input.cwd);
    if (!allowed.ok) return none(allowed.reason);
    const items = (run.items ?? []).slice(0, KEPT_TESTS).map((item) => ({
      what: cut(item.what),
      ok: item.ok,
      ...(item.detail === undefined ? {} : { detail: cut(item.detail) }),
    }));
    const note = run.note === undefined ? undefined : cut(run.note);
    const said = [note, ...items.flatMap((item) => [item.what, item.detail])].join("\n");
    const held = yield* keyIn(input.key, said);
    if (held !== undefined) return none(`The report was withheld. ${held}`);
    if (run.status === "blocked") return none(note ?? "It could not test it.");
    if (items.length === 0) return none("The agent reported nothing it tried.");
    const head = yield* promised(() => commitOf(input.cwd, "HEAD"));
    if (head !== input.commit) {
      return none(`What it tested was at ${head ?? "no commit"}, not at ${input.commit}.`);
    }
    const files = yield* nightData.proof({ threadId, since: input.since });
    const missing = (task.proof === "recording" ? ["screenshot", "recording"] : [task.proof])
      .filter((kind) => kind !== undefined && !files.some((file) => file.kind === kind))
      .join(" or ");
    if (missing !== "") return none(`It saved no ${missing}.`);
    return {
      now: Date.now(),
      items,
      ...(files.length === 0
        ? {}
        : { proof: { threadId, files, ...(note === undefined ? {} : { note }) } }),
    };
  });

const reportLines = (items: ReadonlyArray<(typeof Tested)["Type"]>) =>
  items
    .map(
      (item, index) =>
        `${index + 1}. ${item.ok ? "works" : "BUG"}: ${item.what}${item.detail === undefined ? "" : `\n${item.detail}`}`,
    )
    .join("\n");

/** A test task: one agent tries what was asked, and the other model says whether it was covered. */
const runTest = Effect.fnUntraced(function* (
  night: typeof Night.Type,
  run: { readonly id: string },
  number: number,
  from: string,
  nightEnd: number,
  found: MainAt,
) {
  const { limits, project } = night;
  const task = night.tasks[number - 1]!;
  const about = { task: number, title: task.title };
  const threads = new Set<string>();
  let spent = 0;
  let began: number | undefined;
  let ended = 0;
  let read = true;
  let moved: string | undefined;
  let thread: string | undefined;
  const kept = () => ({
    ...about,
    ...(began === undefined ? {} : { time: { from: began, to: ended } }),
    ...(thread === undefined ? {} : { threadId: thread }),
  });
  const done = (outcome: typeof Outcome.Type, over?: string) => ({
    threads,
    state: undefined,
    outcome,
    over,
    moved,
    read,
  });
  const parked = (reason: string, over?: string) =>
    done({ ...kept(), status: "parked", reason }, over);
  const turnMs = (now: number, earlier: number) =>
    Math.min(limits.turnMinutes * MINUTE, limits.taskMinutes * MINUTE - spent, nightEnd - now) -
    earlier;
  const outOfTime = `The task's ${limits.taskMinutes} minutes were used up.`;
  const tree = (what: string) => `overnight-${what}/${night.date}-${number}-${run.id.slice(0, 8)}`;

  const testing = yield* turnFor({
    night,
    who: night.builder,
    task: number,
    gate: `test-gate-${number}`,
    name: `test-${number}`,
    nightEnd,
    turnMs,
    thread: undefined,
    ask: (name, continued, timeout) =>
      agent.try(name, {
        returns: TestRun,
        timeout,
        deadline: nightEnd,
        limitWaits: 0,
        ...(continued === undefined
          ? {
              brief: testBrief(night.setup, task, from),
              model: night.builder,
              project,
              title: `Overnight ${number} test: ${task.title}`,
              workspace: { type: "worktree" as const, baseRef: from, branch: tree("test") },
              runtimeMode: "auto" as const,
            }
          : { brief: GO_ON, thread: continued }),
      }),
  });
  spent += testing.earlier;
  thread = testing.thread?.threadId;
  if (thread !== undefined) threads.add(thread);
  if (testing.over !== undefined) {
    return thread === undefined
      ? done({ ...about, status: "not_run", reason: testing.over }, testing.over)
      : parked(testing.over, testing.over);
  }
  if (testing.parked !== undefined) return parked(testing.parked);
  if (testing.timedOut) return parked(outOfTime);
  const answer = testing.answer!;
  const reported = yield* step.try(
    `tested-${number}`,
    { returns: Reported },
    Effect.gen(function* () {
      const cwd = yield* promised(() => worktreeOf(project, tree("test")));
      return yield* judgeTest(night, {
        key: `${run.id}/tested-${number}`,
        number,
        commit: from,
        since: testing.now!,
        cwd: cwd ?? project,
        threadId: testing.thread?.threadId,
        failed: answer.outcome === "failed" ? answer.reason : undefined,
        run: answer.outcome === "done" ? answer.value : undefined,
      });
    }),
  );
  if (reported.outcome === "failed") return parked(reported.reason);
  began = testing.now!;
  ended = reported.value.now;
  spent += Math.max(0, ended - began);
  ({ moved, read } = yield* look(night, `main-${number}`, found));
  if (moved !== undefined)
    return parked(`The night stopped: ${moved}`, `The night stopped: ${moved}`);
  const { items, proof, reason } = reported.value;
  if (reason !== undefined) return parked(reason);
  /** What was found stays shown, however the review of it goes. */
  const results = { tests: items, ...(proof === undefined ? {} : { proof }) };
  const held = (why: string, over?: string) =>
    done({ ...kept(), ...results, status: "parked", reason: why }, over);

  const reviewing = yield* turnFor({
    night,
    who: night.reviewer,
    task: number,
    gate: `coverage-gate-${number}`,
    name: `coverage-${number}`,
    nightEnd,
    and: Effect.undefined,
    turnMs,
    thread: undefined,
    ask: (name, continued, timeout) =>
      agent.try(name, {
        returns: Review,
        timeout,
        deadline: nightEnd,
        limitWaits: 0,
        ...(continued === undefined
          ? {
              brief: coverageBrief(
                task,
                from,
                reportLines(items),
                (proof?.files ?? [])
                  .filter((file) => file.kind === "screenshot")
                  .map((file) => file.path),
              ),
              model: night.reviewer,
              project,
              title: `Overnight ${number} review: ${task.title}`,
              workspace: { type: "worktree" as const, baseRef: from, branch: tree("review") },
              runtimeMode: "auto" as const,
            }
          : { brief: GO_ON, thread: continued }),
      }),
  });
  spent += reviewing.earlier;
  if (reviewing.thread !== undefined) threads.add(reviewing.thread.threadId);
  if (reviewing.over !== undefined) return held(`No review. ${reviewing.over}`, reviewing.over);
  if (reviewing.parked !== undefined) return held(`No review. ${reviewing.parked}`);
  if (reviewing.timedOut) return held(`No review. ${outOfTime}`);
  const verdict = reviewing.answer!;
  const covered = yield* step.try(
    `covered-${number}`,
    { returns: Reviewed },
    Effect.gen(function* () {
      const none = (why: string) => ({ now: Date.now(), reason: why, findings: [] });
      if (verdict.outcome === "failed") return none(`No review: ${cut(verdict.reason)}`);
      const allowed = yield* agentCheck(night, night.reviewer, project);
      if (!allowed.ok) return none(`No review to go by. ${allowed.reason}`);
      const review = verdict.value;
      if (review.status === "blocked" || review.findings === undefined) {
        return none(`The reviewer could not tell: ${cut(review.note ?? "no note")}`);
      }
      const findings = trimFindings(review.findings);
      const key = yield* keyIn(`${run.id}/covered-${number}`, describeFindings(findings));
      return key === undefined
        ? { now: Date.now(), reason: undefined, findings }
        : none(`The review was withheld. ${key}`);
    }),
  );
  if (covered.outcome === "failed") return held(covered.reason);
  ended = covered.value.now;
  if (covered.value.reason !== undefined) return held(covered.value.reason);
  const missed = covered.value.findings.filter((finding) => finding.blocking);
  if (missed.length > 0) {
    return held(
      `Not all of it was covered.\n${cut(missed.map((finding) => finding.problem).join("\n"), 2_000)}`,
    );
  }
  return done({ ...kept(), ...results, status: "tested" });
});

/**
 * One task: build, then check and review, with up to two fix rounds in the builder's own thread.
 * `over` is set when the night has no room left, for this task or any after it.
 */
const runTask = Effect.fnUntraced(function* (
  night: typeof Night.Type,
  run: { readonly id: string },
  number: number,
  from: string,
  nightEnd: number,
  found: MainAt,
  /** Where an earlier call left the task, when its pull request's CI sent it back. */
  resume?: Resume,
) {
  const { limits, project } = night;
  const task = night.tasks[number - 1]!;
  const branch = branchOf(night.date, number);
  const about = { task: number, title: task.title };
  let thread = resume?.thread;
  let rounds = resume?.rounds ?? 0;
  let spent = resume?.spent ?? 0;
  let before = resume?.before;
  let feedback = resume?.feedback;
  /** Why the last commit went back to the builder. */
  let sentBack = resume?.sentBack ?? "";
  const failures = new Set(resume?.failures);
  /** The threads this task's turns ran in, builder first. */
  const threads = new Set<string>();

  let began: number | undefined;
  let ended = 0;
  const time = () => (began === undefined ? {} : { time: { from: began, to: ended } });
  const kept = () => ({
    ...about,
    ...time(),
    ...(thread === undefined ? {} : { branch, threadId: thread.threadId, rounds }),
  });
  /** Whether the remote could be read at the last look. */
  let read = true;
  let moved: string | undefined;
  const parked = (reason: string, over?: string) => ({
    threads,
    state: undefined,
    outcome: { ...kept(), status: "parked" as const, reason },
    over,
    moved,
    read,
  });
  const stopped = () => parked(`The night stopped: ${moved}`, `The night stopped: ${moved}`);
  /** What one turn may take: of the turn's limit, the task's time and the night's. */
  const turnMs = (now: number) =>
    Math.min(limits.turnMinutes * MINUTE, limits.taskMinutes * MINUTE - spent, nightEnd - now);
  const outOfTime = `The task's ${limits.taskMinutes} minutes were used up.`;

  for (;;) {
    const suffix = rounds === 0 ? `${number}` : `${number}-${rounds}`;
    const building = yield* turnFor({
      night,
      who: night.builder,
      task: number,
      gate: `gate-${suffix}`,
      name: rounds === 0 ? `build-${number}` : `fix-${suffix}`,
      nightEnd,
      turnMs: (now, earlier) => turnMs(now) - earlier,
      thread,
      ask: (name, continued, timeout) =>
        agent.try(name, {
          returns: Built,
          timeout,
          deadline: nightEnd,
          limitWaits: 0,
          ...(continued === undefined
            ? {
                brief: buildBrief(night.setup, task, night),
                model: night.builder,
                project,
                title: `Overnight ${number}: ${task.title}`,
                workspace: { type: "worktree" as const, baseRef: from, branch },
                runtimeMode: "auto" as const,
              }
            : // A thread that has this round's feedback only stopped for a usage limit.
              { brief: name.includes("-after-") ? GO_ON : feedback!, thread: continued }),
        }),
    });
    spent += building.earlier;
    thread = building.thread;
    if (thread !== undefined) threads.add(thread.threadId);
    if (building.over !== undefined) {
      return thread === undefined
        ? {
            threads,
            state: undefined,
            outcome: { ...about, status: "not_run" as const, reason: building.over },
            over: building.over,
            moved,
            read,
          }
        : parked(`${building.over} ${sentBack}`.trim(), building.over);
    }
    if (building.parked !== undefined) return parked(building.parked);
    if (building.timedOut) return parked(outOfTime);
    const built = building.answer!;
    const turned = yield* step(
      `built-${suffix}`,
      { returns: Schema.Number },
      Effect.sync(() => Date.now()),
    );
    spent += Math.max(0, turned - building.now!);
    began ??= building.now!;
    ended = turned;
    ({ moved, read } = yield* look(night, `main-${suffix}`, found));
    if (moved !== undefined) return stopped();
    if (built.outcome === "failed") return parked(cut(built.reason, 2_000));
    if (built.value.status !== "done") {
      const done = parked(cut(built.value.note ?? "no note", 2_000));
      return { ...done, outcome: { ...done.outcome, asked: built.value.status } };
    }

    const checking = yield* step.try(
      `check-${suffix}`,
      { returns: Checked },
      check(night, {
        key: `${run.id}/check-${suffix}`,
        number,
        from,
        before,
        reported: built.value.commit,
        leftMs: limits.taskMinutes * MINUTE - spent,
        nightEnd,
      }),
    );
    if (checking.outcome === "failed") return parked(checking.reason);
    const checkedAt = checking.value;
    spent += checkedAt.ms;
    before = checkedAt.tip;
    if (!checkedAt.ok) {
      const reason = checkedAt.reason!;
      if (checkedAt.failure === undefined) return parked(reason);
      if (failures.has(checkedAt.failure)) {
        return parked(`The same check failed twice. ${reason}`);
      }
      if (rounds === FIX_ROUNDS) return parked(reason);
      failures.add(checkedAt.failure);
      feedback = fixBrief("checks", reason);
      sentBack = reason;
      rounds++;
      continue;
    }

    const commit = checkedAt.tip!;
    const turn = `${number}-${rounds}`;
    // A branch of its own, so nothing it commits lands on the task's.
    const reading = `overnight-review/${night.date}-${turn}-${run.id.slice(0, 8)}`;
    const reviewing = yield* turnFor({
      night,
      who: night.reviewer,
      task: number,
      gate: `review-gate-${turn}`,
      name: `review-${turn}`,
      nightEnd,
      and: uncommitted(project, branch),
      turnMs: (now, earlier) => turnMs(now) - earlier,
      thread: undefined,
      ask: (name, continued, timeout) =>
        agent.try(name, {
          returns: Review,
          timeout,
          deadline: nightEnd,
          limitWaits: 0,
          ...(continued === undefined
            ? {
                brief: reviewBrief(task, from, commit),
                model: night.reviewer,
                project,
                title: `Overnight ${number} review: ${task.title}`,
                workspace: { type: "worktree" as const, baseRef: commit, branch: reading },
                runtimeMode: "auto" as const,
              }
            : { brief: GO_ON, thread: continued }),
        }),
    });
    spent += reviewing.earlier;
    if (reviewing.thread !== undefined) threads.add(reviewing.thread.threadId);
    if (reviewing.over !== undefined) {
      return parked(`No review. ${reviewing.over}`, reviewing.over);
    }
    if (reviewing.parked !== undefined) return parked(`No review. ${reviewing.parked}`);
    if (reviewing.timedOut) return parked(`No review. ${outOfTime}`);
    const review = reviewing.answer!;
    const judged = yield* step.try(
      `reviewed-${turn}`,
      { returns: Reviewed },
      Effect.gen(function* () {
        const cwd = yield* promised(() => worktreeOf(project, reading));
        return yield* judgeReview(night, {
          key: `${run.id}/reviewed-${turn}`,
          number,
          commit,
          dirt: reviewing.dirt!,
          cwd: cwd ?? project,
          failed: review.outcome === "failed" ? review.reason : undefined,
          review: review.outcome === "done" ? review.value : undefined,
        });
      }),
    );
    if (judged.outcome === "failed") return parked(judged.reason);
    spent += Math.max(0, judged.value.now - reviewing.now!);
    ended = judged.value.now;
    ({ moved, read } = yield* look(night, `main-review-${turn}`, found));
    if (moved !== undefined) return stopped();
    if (judged.value.reason !== undefined) return parked(judged.value.reason);

    const blocking = judged.value.findings.filter((finding) => finding.blocking);
    const open = judged.value.findings.filter((finding) => !finding.blocking);
    if (blocking.length === 0) {
      let proof: (typeof Proof)["Type"] | undefined;
      if (task.proof !== undefined) {
        const showing = `overnight-proof/${night.date}-${turn}-${run.id.slice(0, 8)}`;
        const proving = yield* turnFor({
          night,
          who: night.builder,
          task: number,
          gate: `proof-gate-${turn}`,
          name: `proof-${turn}`,
          nightEnd,
          turnMs: (now, earlier) => turnMs(now) - earlier,
          thread: undefined,
          ask: (name, continued, timeout) =>
            agent.try(name, {
              returns: Proved,
              timeout,
              deadline: nightEnd,
              limitWaits: 0,
              ...(continued === undefined
                ? {
                    brief: proofBrief(task, commit),
                    model: night.builder,
                    project,
                    title: `Overnight ${number} proof: ${task.title}`,
                    workspace: { type: "worktree" as const, baseRef: commit, branch: showing },
                    runtimeMode: "auto" as const,
                  }
                : { brief: GO_ON, thread: continued }),
            }),
        });
        spent += proving.earlier;
        if (proving.thread !== undefined) threads.add(proving.thread.threadId);
        if (proving.over !== undefined) return parked(`No proof. ${proving.over}`, proving.over);
        if (proving.parked !== undefined) return parked(`No proof. ${proving.parked}`);
        if (proving.timedOut) return parked(`No proof. ${outOfTime}`);
        const answer = proving.answer!;
        const captured = yield* step.try(
          `proved-${turn}`,
          { returns: Captured },
          Effect.gen(function* () {
            const cwd = yield* promised(() => worktreeOf(project, showing));
            return yield* judgeProof(night, {
              key: `${run.id}/proved-${turn}`,
              number,
              commit,
              since: proving.now!,
              cwd: cwd ?? project,
              threadId: proving.thread?.threadId,
              failed: answer.outcome === "failed" ? answer.reason : undefined,
              proved: answer.outcome === "done" ? answer.value : undefined,
            });
          }),
        );
        if (captured.outcome === "failed") return parked(`No proof. ${captured.reason}`);
        spent += Math.max(0, captured.value.now - proving.now!);
        ended = captured.value.now;
        proof = captured.value.proof;
        if (proof === undefined) return parked(`No proof. ${captured.value.reason}`);
        // The reviewer says whether it shows the task done, in the thread that read the change.
        const shots = proof.files.filter((file) => file.kind === "screenshot");
        const looking = yield* turnFor({
          night,
          who: night.reviewer,
          task: number,
          gate: `judge-gate-${turn}`,
          name: `judge-${turn}`,
          nightEnd,
          turnMs: (now, earlier) => turnMs(now) - earlier,
          thread: reviewing.thread,
          ask: (name, continued, timeout) =>
            agent.try(name, {
              returns: Review,
              timeout,
              deadline: nightEnd,
              limitWaits: 0,
              brief: name.includes("-after-")
                ? GO_ON
                : judgeBrief(
                    commit,
                    shots.map((file) => file.path),
                  ),
              thread: continued!,
            }),
        });
        spent += looking.earlier;
        if (looking.over !== undefined) {
          return parked(`Proof not judged. ${looking.over}`, looking.over);
        }
        if (looking.parked !== undefined) return parked(`Proof not judged. ${looking.parked}`);
        if (looking.timedOut) return parked(`Proof not judged. ${outOfTime}`);
        const verdict = looking.answer!;
        const ruled = yield* step.try(
          `ruled-${turn}`,
          { returns: Reviewed },
          judgeReview(night, {
            key: `${run.id}/ruled-${turn}`,
            number,
            commit,
            dirt: reviewing.dirt!,
            cwd: project,
            failed: verdict.outcome === "failed" ? verdict.reason : undefined,
            review: verdict.outcome === "done" ? verdict.value : undefined,
          }),
        );
        if (ruled.outcome === "failed") return parked(ruled.reason);
        spent += Math.max(0, ruled.value.now - looking.now!);
        ended = ruled.value.now;
        ({ moved, read } = yield* look(night, `main-proof-${turn}`, found));
        if (moved !== undefined) return stopped();
        if (ruled.value.reason !== undefined) {
          return parked(`Proof not judged. ${ruled.value.reason}`);
        }
        const short = ruled.value.findings.filter((finding) => finding.blocking);
        if (short.length > 0) {
          const done = parked(
            `The proof does not show it done.\n${cut(describeFindings(short), 2_000)}`,
          );
          return { ...done, outcome: { ...done.outcome, findings: open, proof } };
        }
      }
      return {
        threads,
        state: { thread, rounds, spent, before, failures: [...failures] },
        outcome: {
          ...kept(),
          status: "reviewed" as const,
          commit,
          threadId: thread!.threadId,
          findings: open,
          ...(proof === undefined ? {} : { proof }),
        },
        over: undefined,
        moved,
        read,
      };
    }
    const problems = describeFindings(blocking);
    if (rounds === FIX_ROUNDS) {
      const done = parked(`The review still blocks it.\n${cut(problems, 2_000)}`);
      return { ...done, outcome: { ...done.outcome, findings: open } };
    }
    feedback = fixBrief("review", problems);
    sentBack = `The review blocked it.\n${cut(problems, 2_000)}`;
    rounds++;
  }
});

/** One task of a group, as it goes from its first try to the night's branch. */
interface Work {
  readonly number: number;
  readonly from: string;
  /** How often CI has sent it back, which keeps each pass's steps apart. */
  pass: number;
  state?: Resume | Omit<Resume, "feedback" | "sentBack"> | undefined;
  over?: string | undefined;
  /** The task as it stands on the night's branch, once it is there. */
  landed?: typeof Outcome.Type | undefined;
  parked?: typeof Outcome.Type | undefined;
}

type Gives<T> = T extends Effect.Effect<infer A, infer _E, infer _R> ? A : never;
type Tried = Gives<ReturnType<typeof runTask>> | Gives<ReturnType<typeof runTest>>;

const suffixOf = (work: Work) =>
  work.pass === 0 ? `${work.number}` : `${work.number}-again-${work.pass}`;

const AT_ONCE = 3;
/** From this much of a 5-hour limit on, one task fewer starts beside the others. */
const EASE_AT = 70;

/** How many tasks may start now. With no room or no reading it is one, whose gate says why. */
const tasksAtOnce = (night: typeof Night.Type) =>
  Effect.gen(function* () {
    let used = 0;
    for (const who of [night.builder, night.reviewer]) {
      const room = yield* quotaCheck(night, who);
      if (!room.ok) return 1;
      for (const window of room.windows) {
        if (window.kind === "session") used = Math.max(used, window.usedPercent);
      }
    }
    return used < EASE_AT ? AT_ONCE : AT_ONCE - 1;
  });

export default workflow(
  "overnight",
  {
    version: 1,
    payload: Input,
    returns: Schema.Struct({
      summary: Schema.String,
      trial: Schema.Boolean,
      base: Schema.String,
      branch: Schema.String,
      /** Where the night's branch is, when anything was combined. */
      commit: Schema.optional(Schema.String),
      main: Schema.Struct({
        branch: Schema.String,
        unchanged: Schema.Literals(["confirmed", "moved", "not_confirmed"]),
        detail: Schema.String,
      }),
      /** Whether any task's branch was pushed. */
      pushed: Schema.Boolean,
      tasks: Schema.Array(Outcome),
      used: Schema.optional(Used),
      /** A model's line about the night. */
      written: Schema.optional(Schema.String),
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
          Schema.Struct({
            ok: Schema.Literal(false),
            reason: Schema.String,
            /** For the morning report, which has no night to take it from. */
            project: Schema.optional(Schema.String),
          }),
        ]),
      },
      prepare(input, run.id).pipe(
        Effect.map((ready) => (ready.ok ? ready : { ...ready, project: input.project })),
      ),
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

    const found = yield* step(
      "main-start",
      { returns: MainSchema },
      promised(() => mainAt(project, night.remote)),
    );

    const limitsAtStart = yield* weekly(night, "limits-start");
    /** Every thread the night's turns ran in, and of those the builders'. */
    const threads: Array<string> = [];
    const builds: Array<string> = [];

    /** The tasks on the night's branch, in the order they got there. */
    const combined: Array<number> = [];
    let tip: string | undefined;
    let over: string | undefined;
    let moved: string | undefined;
    /** Where each combined task ended, for those that need it. */
    const made = new Map<number, { readonly commit: string; readonly pushed: boolean }>();
    const results = new Map<number, typeof Outcome.Type>();

    const attempt = (work: Work, resume?: Resume) =>
      Effect.gen(function* () {
        const done: Tried =
          night.tasks[work.number - 1]!.kind === "test"
            ? yield* runTest(night, run, work.number, work.from, nightEnd, found)
            : yield* runTask(night, run, work.number, work.from, nightEnd, found, resume);
        return done;
      });

    /** Puts a reviewed try on the night's branch. One task at a time, in their order. */
    const land = Effect.fnUntraced(function* (work: Work, done: Tried) {
      over ??= done.over;
      moved ??= done.moved;
      const [build] = done.threads;
      if (work.pass === 0 && build !== undefined) builds.push(build);
      for (const each of done.threads) if (!threads.includes(each)) threads.push(each);
      const { number } = work;
      const suffix = suffixOf(work);
      let outcome: typeof done.outcome & { readonly size?: (typeof Outcome.Type)["size"] } =
        done.outcome;
      if ("branch" in outcome) {
        const reviewed = outcome.status === "reviewed" ? outcome.commit : undefined;
        const measured = yield* step.try(
          `size-${suffix}`,
          { returns: Schema.Struct({ size: Outcome.fields.size }) },
          promised(async () => {
            const commit =
              reviewed ?? (await commitOf(project, `refs/heads/${branchOf(night.date, number)}`));
            const size =
              commit === undefined ? undefined : await changedSize(project, work.from, commit);
            return size === undefined || size.files === 0 ? {} : { size };
          }),
        );
        if (measured.outcome === "done" && measured.value.size !== undefined) {
          outcome = { ...outcome, size: measured.value.size };
        }
      }
      work.state = done.state;
      work.over = done.over;
      // A fix that CI asked for is more of the same task.
      const first = work.landed?.time?.from;
      if (first !== undefined && "time" in outcome && outcome.time !== undefined) {
        outcome = { ...outcome, time: { from: first, to: outcome.time.to } };
      }
      if (outcome.status !== "reviewed") {
        work.parked = outcome;
        return false;
      }
      // Nothing more is combined once the default branch has moved.
      if (moved !== undefined) {
        work.parked = { ...outcome, status: "parked", reason: `The night stopped: ${moved}` };
        return false;
      }
      const added = yield* combine(night, run, {
        number,
        suffix,
        commit: outcome.commit,
        threadId: outcome.threadId,
        tip,
        combined,
        nightEnd,
        found,
      });
      if (added.moved !== undefined) {
        moved = added.moved;
        over = `The night stopped: ${moved}`;
      }
      if (added.merge === undefined) {
        const reason = added.moved === undefined ? added.reason : over;
        work.parked = { ...outcome, status: "parked", reason };
        return false;
      }
      tip = added.merge;
      if (!combined.includes(number)) combined.push(number);
      const before = work.landed?.pr;
      work.landed = {
        ...outcome,
        status: "combined",
        merge: tip,
        ...(before === undefined ? {} : { pr: before }),
      };
      work.parked = undefined;
      made.set(number, { commit: outcome.commit, pushed: before !== undefined });
      return true;
    });

    /** Pushes what landed and opens its pull request. Gives the address to watch. */
    const publish = Effect.fnUntraced(function* (work: Work) {
      if (night.pullRequests !== true || work.over !== undefined || moved !== undefined) return;
      const task = night.tasks[work.number - 1]!;
      const needed = task.needs ?? [];
      // One need that was pushed is a base to stack on; else the default branch.
      const under = needed.length === 1 && made.get(needed[0]!)?.pushed === true;
      const landed = work.landed!;
      const opened = yield* step.try(
        `pr-${suffixOf(work)}`,
        { returns: Schema.Struct({ url: Schema.String }) },
        pullRequests.create({
          project,
          branch: branchOf(night.date, work.number),
          base: under ? branchOf(night.date, needed[0]!) : found.branch,
          title: cut(task.title.replace(/\s+/g, " "), 200),
          body: pullRequestBody(night, task, landed, under ? [] : needed),
        }),
      );
      if (opened.outcome === "failed") {
        work.landed = { ...landed, prNote: cut(opened.reason, 2_000) };
        return;
      }
      made.set(work.number, { commit: landed.commit!, pushed: true });
      return opened.value.url;
    });

    const watch = Effect.fnUntraced(function* (work: Work, url: string) {
      const suffix = suffixOf(work);
      const clock = yield* step(
        `ci-from-${suffix}`,
        { returns: Schema.Number },
        Effect.sync(() => Date.now()),
      );
      const standing = yield* pullRequests.wait(
        `ci-${suffix}`,
        { project, url },
        { until: "checks", timeout: Math.max(0, Math.min(CI_MINUTES * MINUTE, nightEnd - clock)) },
      );
      const ci = Option.isSome(standing) ? standing.value.checks : ("pending" as const);
      work.landed = { ...work.landed!, pr: { url, ci } };
    });

    /** Sends a failing CI back to the builder, within the fix rounds the task has left. */
    const mend = Effect.fnUntraced(function* (work: Work) {
      while (work.landed!.pr?.ci === "failing" && work.over === undefined) {
        const url = work.landed!.pr.url;
        const state = work.state!;
        if (state.rounds >= FIX_ROUNDS) {
          work.landed = { ...work.landed!, prNote: "CI still fails after the fix rounds." };
          return;
        }
        const read = yield* step.try(
          `ci-failed-${suffixOf(work)}`,
          { returns: Schema.Struct({ failed: Schema.String }) },
          pullRequests.read({ project, url }).pipe(
            Effect.map((detail) => ({
              failed: detail.checks
                .filter((check) => check.status === "failure" || check.status === "cancelled")
                .map((check) => `${check.name}${check.url ? ` ${check.url}` : ""}`)
                .join("\n"),
            })),
          ),
        );
        const what = read.outcome === "done" ? read.value.failed : "";
        const reason = `CI failed on ${url}. Read its logs with your tools.\n${what}`;
        work.pass++;
        const done = yield* attempt(work, {
          ...state,
          rounds: state.rounds + 1,
          feedback: fixBrief("checks", reason),
          sentBack: reason,
        });
        if (!(yield* land(work, done))) return;
        const again = yield* publish(work);
        if (again === undefined) return;
        yield* watch(work, again);
      }
    });

    const pending = night.tasks.map((_, index) => index + 1);
    const settle = (number: number, outcome: typeof Outcome.Type) => {
      results.set(number, outcome);
      pending.splice(pending.indexOf(number), 1);
    };
    const needsOf = (number: number) => night.tasks[number - 1]!.needs ?? [];
    for (let group = 1; pending.length > 0; group++) {
      // In order, so that what a skipped task was needed by is settled after it.
      // A copy, since settling takes from the list.
      for (const number of pending.slice()) {
        const about = { task: number, title: night.tasks[number - 1]!.title };
        const missing = needsOf(number).filter((each) => !combined.includes(each));
        if (missing.some((each) => results.has(each))) {
          const reason = `Needs task ${missing.join(", ")}, not combined.`;
          settle(number, { ...about, status: "skipped", reason });
        } else if (over !== undefined && missing.length === 0) {
          settle(number, { ...about, status: "not_run", reason: over });
        }
      }
      if (pending.length === 0) break;
      const atOnce = yield* step(
        `at-once-${group}`,
        { returns: Schema.Number },
        tasksAtOnce(night),
      );
      const batch: Array<Work> = [];
      const ready = pending.filter((number) =>
        needsOf(number).every((each) => combined.includes(each)),
      );
      for (const number of ready.slice(0, atOnce)) {
        const start = yield* startOf(night, number, needsOf(number), made);
        if (start.from === undefined) {
          const about = { task: number, title: night.tasks[number - 1]!.title };
          settle(number, { ...about, status: "parked", reason: start.reason });
        } else {
          batch.push({ number, from: start.from, pass: 0 });
        }
      }
      const tried = yield* Effect.forEach(batch, (work) => attempt(work), {
        concurrency: "unbounded",
      });
      const opened: Array<{ readonly work: Work; readonly url: string }> = [];
      for (const [index, work] of batch.entries()) {
        if (!(yield* land(work, tried[index]!))) continue;
        const url = yield* publish(work);
        if (url !== undefined) opened.push({ work, url });
      }
      // CI is only waited on, so the group's runs are waited for together.
      yield* Effect.forEach(opened, ({ work, url }) => watch(work, url), {
        concurrency: "unbounded",
        discard: true,
      });
      for (const { work } of opened) yield* mend(work);
      for (const work of batch) {
        const { landed, parked } = work;
        // A fix that came to nothing leaves the task as it was combined, with CI still failing.
        settle(
          work.number,
          landed === undefined
            ? parked!
            : parked === undefined
              ? landed
              : { ...landed, prNote: cut(`CI was not fixed. ${parked.reason ?? ""}`, 2_000) },
        );
      }
    }
    const tasks = night.tasks.map((_, index) => results.get(index + 1)!);

    const last = yield* look(night, "main-end", found);
    moved ??= last.moved;
    const read = found.remote !== undefined && last.read;
    const main = {
      branch: found.branch,
      ...(moved !== undefined
        ? { unchanged: "moved" as const, detail: moved }
        : read
          ? {
              unchanged: "confirmed" as const,
              detail: `${found.branch} is unchanged here and on ${night.remote}.`,
            }
          : {
              unchanged: "not_confirmed" as const,
              detail: `${found.branch} is unchanged here, but ${night.remote} could not be read, so it is not known there.`,
            }),
    };
    const summary = summarize(night, tasks, tip, main.detail);
    const open = tasks.flatMap((task) =>
      task.findings?.length
        ? [`Task ${task.task} has ${task.findings.length} open finding(s).`]
        : [],
    );
    const extras = yield* reportExtras(night, {
      threads,
      builds,
      before: limitsAtStart.outcome === "done" ? limitsAtStart.value : [],
      facts: [summary, ...open].join("\n"),
    });
    return {
      ...(extras.used === undefined ? {} : { used: extras.used }),
      ...(extras.written === undefined ? {} : { written: extras.written }),
      summary,
      trial: night.trial,
      base: night.base,
      branch: night.branch,
      commit: tip,
      main,
      pushed: tasks.some((task) => task.pr !== undefined),
      tasks,
    };
  }),
);
