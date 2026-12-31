// Builds approved tasks overnight and leaves each one that passes its checks and a review by a
// second model on a branch of its own. Nothing is merged or pushed. Turning it on and its limits:
// docs/user/overnight.md.
//
// A doubt parks the task. The input is read once, before anyone is asked, and the night goes by
// what that step stored: never by the workflow `store`, which agents can write to.
// Plain Node, errors and clock: a workflow file may import nothing from Dum-E, and is handed no more.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date-in-effect, effecttsgo/global-date
// oxlint-disable effecttsgo/global-error-in-effect-catch, effecttsgo/effect-fn-opportunity
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { commitOf, descendsFrom, git, worktreeOf } from "./overnight/git.ts";
import {
  buildBrief,
  cut,
  describeFindings,
  FIX_ROUNDS,
  fixBrief,
  question,
  reviewBrief,
  trimFindings,
} from "./overnight/prompts.ts";
import { protectedChanges } from "./overnight/protected.ts";
import { runClean, scratchRepo } from "./overnight/run.ts";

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

const Model = Schema.Struct({ instanceId: Text, model: Text });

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
  builder: Model,
  /** Reads each checked change. Another model than the builder's. */
  reviewer: Model,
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
});

const Built = Schema.Struct({
  status: Schema.Literals(["done", "blocked", "tests_look_wrong"]),
  commit: Schema.optional(Schema.String),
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
  status: Schema.Literals(["reviewed", "parked", "skipped", "not_run"]),
  reason: Schema.optional(Schema.String),
  branch: Schema.optional(Schema.String),
  commit: Schema.optional(Schema.String),
  threadId: Schema.optional(Schema.String),
  /** Fix rounds used. */
  rounds: Schema.optional(Schema.Number),
  /** What the last review found that does not block. */
  findings: Schema.optional(Schema.Array(Finding)),
});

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
    }
    const limits = { ...DEFAULTS, ...input.limits };
    if (input.reviewer.model === input.builder.model) {
      return refuse("The reviewer must be a different model from the builder.");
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
      reviewer: input.reviewer,
      setup: input.setup ?? [],
      tasks: input.tasks,
      limits,
      trial: input.trial ?? false,
      askedAt: now.getTime(),
    };
    const scan = yield* secrets.scan({ cwd: project, commit: base, remote: night.remote });
    if (!scan.ok) return refuse(scan.reason);
    for (const who of [night.builder, night.reviewer]) {
      const allowed = yield* agentCheck(night, who, project);
      // Codex, and Claude after a restart, show the deny list only once they have had a turn.
      if (!allowed.ok && !("notCheckedYet" in allowed)) return refuse(allowed.reason);
      const room = yield* quotaCheck(night, who);
      if (!room.ok) return refuse(room.reason);
    }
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
      protectedChanges({ cwd: project, base: from, commit: tip, mayChange: task.mayChange ?? [] }),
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
  /** Names the steps, apart for each turn asked for. */
  name: string,
  nightEnd: number,
  and: Effect.Effect<string | undefined, Error, never> | undefined,
) {
  for (let tries = 1; ; tries++) {
    const gate = yield* step(
      `${name}-${tries}`,
      {
        returns: Schema.Struct({
          now: Schema.Number,
          ok: Schema.Boolean,
          reason: Schema.optional(Schema.String),
          resetsAt: Schema.optional(Schema.String),
          /** The builder's uncommitted files before a review. */
          dirt: Schema.optional(Schema.String),
        }),
      },
      Effect.gen(function* () {
        const room = yield* quotaCheck(night, who);
        if (!room.ok) {
          return { now: Date.now(), ok: false, reason: room.reason, resetsAt: room.resetsAt };
        }
        if (and === undefined) return { now: Date.now(), ok: true };
        // A reviewer has had no turn here yet when Codex cannot say what it enforces.
        const allowed = yield* agentCheck(night, who, night.project);
        if (!allowed.ok && !("notCheckedYet" in allowed)) {
          return { now: Date.now(), ok: false, reason: allowed.reason };
        }
        const dirt = yield* and;
        return { now: Date.now(), ok: true, dirt };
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
) {
  const { limits, project } = night;
  const task = night.tasks[number - 1]!;
  const branch = branchOf(night.date, number);
  const about = { task: number, title: task.title };
  let thread: { readonly threadId: string } | undefined;
  let rounds = 0;
  let spent = 0;
  let before: string | undefined;
  let feedback: string | undefined;
  /** Why the last commit went back to the builder. */
  let sentBack = "";
  const failures = new Set<string>();

  const kept = () =>
    thread === undefined ? about : { ...about, branch, threadId: thread.threadId, rounds };
  const parked = (reason: string, over?: string) => ({
    outcome: { ...kept(), status: "parked" as const, reason },
    over,
  });
  /** What one turn may take: of the turn's limit, the task's time and the night's. */
  const turnMs = (now: number) =>
    Math.min(limits.turnMinutes * MINUTE, limits.taskMinutes * MINUTE - spent, nightEnd - now);
  const outOfTime = `The task's ${limits.taskMinutes} minutes were used up.`;

  for (;;) {
    const suffix = rounds === 0 ? `${number}` : `${number}-${rounds}`;
    const room = yield* roomFor(night, night.builder, `gate-${suffix}`, nightEnd, undefined);
    if (room.over !== undefined) {
      return thread === undefined
        ? { outcome: { ...about, status: "not_run" as const, reason: room.over }, over: room.over }
        : parked(`${room.over} ${sentBack}`.trim(), room.over);
    }
    if (room.parked !== undefined) return parked(room.parked);
    if (turnMs(room.now!) <= 0) return parked(outOfTime);

    const built = yield* agent.try(rounds === 0 ? `build-${number}` : `fix-${suffix}`, {
      returns: Built,
      timeout: turnMs(room.now!),
      limitWaits: 3,
      ...(thread === undefined
        ? {
            brief: buildBrief(night.setup, task),
            model: night.builder,
            project,
            title: `Overnight ${number}: ${task.title}`,
            workspace: { type: "worktree" as const, baseRef: from, branch },
            runtimeMode: "auto" as const,
          }
        : { brief: feedback!, thread }),
    });
    thread = built.thread ?? thread;
    const turned = yield* step(
      `built-${suffix}`,
      { returns: Schema.Number },
      Effect.sync(() => Date.now()),
    );
    spent += Math.max(0, turned - room.now! - (built.waitedMs ?? 0));
    if (built.outcome === "failed") return parked(cut(built.reason, 2_000));
    if (built.value.status !== "done") {
      return parked(`${built.value.status}: ${cut(built.value.note ?? "no note", 2_000)}`);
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
    const reviewing = yield* roomFor(
      night,
      night.reviewer,
      `review-gate-${turn}`,
      nightEnd,
      uncommitted(project, branch),
    );
    if (reviewing.over !== undefined) {
      return parked(`No review. ${reviewing.over}`, reviewing.over);
    }
    if (reviewing.parked !== undefined) return parked(`No review. ${reviewing.parked}`);
    if (turnMs(reviewing.now!) <= 0) return parked(`No review. ${outOfTime}`);
    // A branch of its own, so nothing it commits lands on the task's.
    const reading = `overnight-review/${night.date}-${turn}-${run.id.slice(0, 8)}`;
    const review = yield* agent.try(`review-${turn}`, {
      brief: reviewBrief(task, from, commit),
      returns: Review,
      model: night.reviewer,
      project,
      title: `Overnight ${number} review: ${task.title}`,
      workspace: { type: "worktree", baseRef: commit, branch: reading },
      runtimeMode: "auto",
      timeout: turnMs(reviewing.now!),
      limitWaits: 3,
    });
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
    spent += Math.max(0, judged.value.now - reviewing.now! - (review.waitedMs ?? 0));
    if (judged.value.reason !== undefined) return parked(judged.value.reason);

    const blocking = judged.value.findings.filter((finding) => finding.blocking);
    const open = judged.value.findings.filter((finding) => !finding.blocking);
    if (blocking.length === 0) {
      return {
        outcome: { ...kept(), status: "reviewed" as const, commit, findings: open },
        over: undefined,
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
    const reviewed = new Map<number, string>();
    let over: string | undefined;
    for (const [index, task] of night.tasks.entries()) {
      const number = index + 1;
      const about = { task: number, title: task.title };
      const needed = task.needs?.[0];
      if (needed !== undefined && !reviewed.has(needed)) {
        tasks.push({ ...about, status: "skipped", reason: `Needs task ${needed}.` });
        continue;
      }
      if (over !== undefined) {
        tasks.push({ ...about, status: "not_run", reason: over });
        continue;
      }
      const from = needed === undefined ? night.base : reviewed.get(needed)!;
      const done = yield* runTask(night, run, number, from, nightEnd);
      over = done.over;
      tasks.push(done.outcome);
      if (done.outcome.status === "reviewed") reviewed.set(number, done.outcome.commit);
    }
    // Combining the reviewed branches goes here (3.7 PR 5), with the commit link and the check
    // that `main` did not move.
    return { trial: night.trial, base: night.base, pushed: false as const, tasks };
  }),
);
