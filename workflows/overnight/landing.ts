// Puts reviewed work on the night's branch and words its pull request.
// oxlint-disable effecttsgo/global-date-in-effect, effecttsgo/global-date
// oxlint-disable effecttsgo/effect-fn-opportunity
import {
  type MainAt,
  mainAt,
  mainMoved,
  mergeCommit,
  mergeMessage,
  moveBranch,
  movedBySomeone,
} from "./combine.ts";
import type { runTask } from "./buildTask.ts";
import { changedSize, commitOf } from "./git.ts";
import { keyIn, promised } from "./guards.ts";
import { block, cut, FIX_ROUNDS, fixBrief } from "./prompts.ts";
import { runClean } from "./run.ts";
import type { runTest } from "./testTask.ts";
import {
  branchOf,
  MINUTE,
  type NightOf,
  Outcome,
  type Resume,
  Task,
  type TaskOutcome,
} from "./types.ts";

const { pullRequests, step, secrets } = Dume;

/** Builds the merge of a reviewed task and checks it. No ref moves here. */
const merge = (
  night: NightOf,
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
export const startOf = Effect.fnUntraced(function* (
  night: NightOf,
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
  night: NightOf,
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

const CI_MINUTES = 60;

/** The pull request's words: what was asked, and what the night did with it. */
const pullRequestBody = (
  night: NightOf,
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

/** One task of a group, and the commit it starts from. */
export interface Work {
  readonly number: number;
  readonly from: string;
}

/** A task on the night's branch. */
interface Landed {
  readonly outcome: TaskOutcome;
  readonly state: Omit<Resume, "feedback" | "sentBack">;
  readonly over: string | undefined;
}

/** The night's branch and what is on it. */
interface Board {
  readonly tip: string | undefined;
  /** Why no task may start any more. */
  readonly over: string | undefined;
  readonly moved: string | undefined;
  /** The tasks on the branch, in the order they got there. */
  readonly combined: ReadonlyArray<number>;
  /** Where each combined task ended, for those that need it. */
  readonly made: ReadonlyMap<number, { readonly commit: string; readonly pushed: boolean }>;
  /** Every thread the night's turns ran in, and of those the builders'. */
  readonly threads: ReadonlyArray<string>;
  readonly builds: ReadonlyArray<string>;
}

type Gives<T> = T extends Effect.Effect<infer A, infer _E, infer _R> ? A : never;
export type Tried = Gives<ReturnType<typeof runTask>> | Gives<ReturnType<typeof runTest>>;

/** Sets each pass of a task's steps apart: CI may send it back more than once. */
const suffixOf = (work: Work, pass: number) =>
  pass === 0 ? `${work.number}` : `${work.number}-again-${pass}`;

/** Puts tried tasks on the night's branch and sees to their pull requests. Only it has the board. */
export const landing = <E, R>(input: {
  readonly night: NightOf;
  readonly run: { readonly id: string };
  readonly found: MainAt;
  readonly nightEnd: number;
  readonly attempt: (work: Work, resume?: Resume) => Effect.Effect<Tried, E, R>;
}) => {
  const { night, run, found, nightEnd } = input;
  const { project } = night;
  let board: Board = {
    tip: undefined,
    over: undefined,
    moved: undefined,
    combined: [],
    made: new Map(),
    threads: [],
    builds: [],
  };

  const sizeOf = Effect.fnUntraced(function* (
    work: Work,
    suffix: string,
    reviewed: string | undefined,
  ) {
    const measured = yield* step.try(
      `size-${suffix}`,
      { returns: Schema.Struct({ size: Outcome.fields.size }) },
      promised(async () => {
        const commit =
          reviewed ?? (await commitOf(project, `refs/heads/${branchOf(night.date, work.number)}`));
        const size =
          commit === undefined ? undefined : await changedSize(project, work.from, commit);
        return size === undefined || size.files === 0 ? {} : { size };
      }),
    );
    return measured.outcome === "done" ? measured.value.size : undefined;
  });

  /** Puts a reviewed try on the night's branch. One task at a time, in their order. */
  const land = Effect.fnUntraced(function* (
    work: Work,
    pass: number,
    done: Tried,
    /** The task as it stood there, when this is a fix that CI asked for. */
    before?: Landed,
  ) {
    const out = (landing: { readonly landed: Landed } | { readonly parked: TaskOutcome }) =>
      landing;
    const { number } = work;
    const suffix = suffixOf(work, pass);
    const [build] = done.threads;
    board = {
      ...board,
      over: board.over ?? done.over,
      moved: board.moved ?? done.moved,
      threads: [...new Set([...board.threads, ...done.threads])],
      builds: pass === 0 && build !== undefined ? [...board.builds, build] : board.builds,
    };
    const tried = done.outcome;
    const size =
      "branch" in tried
        ? yield* sizeOf(work, suffix, tried.status === "reviewed" ? tried.commit : undefined)
        : undefined;
    const first = before?.outcome.time?.from;
    const extras = {
      ...(size === undefined ? {} : { size }),
      // A fix that CI asked for is more of the same task.
      ...(first === undefined || !("time" in tried) || tried.time === undefined
        ? {}
        : { time: { from: first, to: tried.time.to } }),
    };
    if (tried.status !== "reviewed") return out({ parked: { ...tried, ...extras } });
    const parked = (reason: string | undefined) =>
      out({ parked: { ...tried, ...extras, status: "parked", reason } });
    // Nothing more is combined once the default branch has moved.
    if (board.moved !== undefined) return parked(`The night stopped: ${board.moved}`);
    const added = yield* combine(night, run, {
      number,
      suffix,
      commit: tried.commit,
      threadId: tried.threadId,
      tip: board.tip,
      combined: board.combined,
      nightEnd,
      found,
    });
    if (added.moved !== undefined) {
      const over = `The night stopped: ${added.moved}`;
      board = { ...board, moved: added.moved, over };
      return parked(over);
    }
    if (added.merge === undefined) return parked(added.reason);
    const pr = before?.outcome.pr;
    board = {
      ...board,
      tip: added.merge,
      combined: [...new Set([...board.combined, number])],
      made: new Map(board.made).set(number, { commit: tried.commit, pushed: pr !== undefined }),
    };
    return out({
      landed: {
        outcome: {
          ...tried,
          ...extras,
          status: "combined",
          merge: added.merge,
          ...(pr === undefined ? {} : { pr }),
        },
        state: done.state!,
        over: done.over,
      },
    });
  });

  /** Pushes what landed and opens its pull request. Without a `url` there is none to watch. */
  const publish = Effect.fnUntraced(function* (work: Work, pass: number, landed: Landed) {
    const out = (published: { readonly landed: Landed; readonly url?: string }) => published;
    if (night.pullRequests !== true || landed.over !== undefined || board.moved !== undefined) {
      return out({ landed });
    }
    const task = night.tasks[work.number - 1]!;
    const needed = task.needs ?? [];
    // One need that was pushed is a base to stack on; else the default branch.
    const under = needed.length === 1 && board.made.get(needed[0]!)?.pushed === true;
    const opened = yield* step.try(
      `pr-${suffixOf(work, pass)}`,
      { returns: Schema.Struct({ url: Schema.String }) },
      pullRequests.create({
        project,
        branch: branchOf(night.date, work.number),
        base: under ? branchOf(night.date, needed[0]!) : found.branch,
        title: cut(task.title.replace(/\s+/g, " "), 200),
        body: pullRequestBody(night, task, landed.outcome, under ? [] : needed),
      }),
    );
    if (opened.outcome === "failed") {
      const prNote = cut(opened.reason, 2_000);
      return out({ landed: { ...landed, outcome: { ...landed.outcome, prNote } } });
    }
    const made = { commit: landed.outcome.commit!, pushed: true };
    board = { ...board, made: new Map(board.made).set(work.number, made) };
    return out({ landed, url: opened.value.url });
  });

  /** Waits for the pull request's CI. */
  const watch = Effect.fnUntraced(function* (
    work: Work,
    pass: number,
    landed: Landed,
    url: string,
  ) {
    const suffix = suffixOf(work, pass);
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
    return { ...landed, outcome: { ...landed.outcome, pr: { url, ci } } } satisfies Landed;
  });

  /** Sends a failing CI back to the builder, within the fix rounds the task has left. */
  const mend = Effect.fnUntraced(function* (work: Work, first: Landed) {
    let landed = first;
    for (let pass = 0; ; pass++) {
      const { outcome, state } = landed;
      if (outcome.pr?.ci !== "failing" || landed.over !== undefined) return outcome;
      if (state.rounds >= FIX_ROUNDS) {
        return { ...outcome, prNote: "CI still fails after the fix rounds." };
      }
      const { url } = outcome.pr;
      const read = yield* step.try(
        `ci-failed-${suffixOf(work, pass)}`,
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
      const done = yield* input.attempt(work, {
        ...state,
        rounds: state.rounds + 1,
        feedback: fixBrief("checks", reason),
        sentBack: reason,
      });
      const fixed = yield* land(work, pass + 1, done, landed);
      // A fix that came to nothing leaves the task as it was combined, with CI still failing.
      if ("parked" in fixed) {
        return {
          ...outcome,
          prNote: cut(`CI was not fixed. ${fixed.parked.reason ?? ""}`, 2_000),
        };
      }
      const published = yield* publish(work, pass + 1, fixed.landed);
      if (published.url === undefined) return published.landed.outcome;
      landed = yield* watch(work, pass + 1, published.landed, published.url);
    }
  });

  return { board: () => board, land, publish, watch, mend };
};
