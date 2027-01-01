// Builds approved tasks overnight and combines each one that passes its checks and a review by a
// second model into `overnight/<date>`. That branch stays here. Each combined task's own branch is
// pushed and gets a pull request, unless the night says not to. Nothing is merged for you.
// Turning it on and its limits: docs/user/overnight.md.
//
// A doubt parks the task. The input is read once, before anyone is asked, and the night goes by
// what that step stored: never by the workflow `store`, which agents can write to.
// Plain Node, errors and clock: a workflow file may import nothing from Dum-E, and is handed no more.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date-in-effect
// oxlint-disable effecttsgo/effect-fn-opportunity
import * as NodePath from "node:path";

import { runTask } from "./overnight/buildTask.ts";
import { mainAt } from "./overnight/combine.ts";
import { changedSize, commitOf } from "./overnight/git.ts";
import { promised, quotaCheck } from "./overnight/guards.ts";
import { CI_MINUTES, combine, pullRequestBody, startOf } from "./overnight/landing.ts";
import { prepare } from "./overnight/prepare.ts";
import { cut, FIX_ROUNDS, fixBrief, question } from "./overnight/prompts.ts";
import { reportExtras, summarize, weekly } from "./overnight/report.ts";
import { runTest } from "./overnight/testTask.ts";
import { look } from "./overnight/turns.ts";
import {
  branchOf,
  HOUR,
  Input,
  MainSchema,
  MINUTE,
  Night,
  type NightOf,
  Outcome,
  type Resume,
  type TaskOutcome,
  Used,
} from "./overnight/types.ts";

const { workflow, step, ask, stop, title, pullRequests } = Dume;

const APPROVAL_WINDOW = 12 * HOUR;

/** One task of a group, as it goes from its first try to the night's branch. */
interface Work {
  readonly number: number;
  readonly from: string;
  /** How often CI has sent it back, which keeps each pass's steps apart. */
  pass: number;
  state?: Resume | Omit<Resume, "feedback" | "sentBack"> | undefined;
  over?: string | undefined;
  /** The task as it stands on the night's branch, once it is there. */
  landed?: TaskOutcome | undefined;
  parked?: TaskOutcome | undefined;
}

type Gives<T> = T extends Effect.Effect<infer A, infer _E, infer _R> ? A : never;

type Tried = Gives<ReturnType<typeof runTask>> | Gives<ReturnType<typeof runTest>>;

const suffixOf = (work: Work) =>
  work.pass === 0 ? `${work.number}` : `${work.number}-again-${work.pass}`;

const AT_ONCE = 3;

/** From this much of a 5-hour limit on, one task fewer starts beside the others. */
const EASE_AT = 70;

/** How many tasks may start now. With no room or no reading it is one, whose gate says why. */
const tasksAtOnce = (night: NightOf) =>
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
    const results = new Map<number, TaskOutcome>();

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
      let outcome: typeof done.outcome & { readonly size?: TaskOutcome["size"] } = done.outcome;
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
    const settle = (number: number, outcome: TaskOutcome) => {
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
