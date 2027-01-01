// Builds approved tasks overnight and combines each one that passes its checks and a review by a
// second model into `overnight/<date>`. That branch stays here. Each combined task's own branch is
// pushed and gets a pull request, unless the night says not to. Nothing is merged for you.
// Turning it on and its limits: docs/user/overnight.md.
//
// A doubt parks the task. The input is read once, before anyone is asked, and the night goes by
// what that step stored: never by the workflow `store`, which agents can write to.
// Plain Node, errors and clock: a workflow file may import nothing from Dum-E, and is handed no more.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/effect-fn-opportunity
import * as NodePath from "node:path";

import { runTask } from "./overnight/buildTask.ts";
import { mainAt } from "./overnight/combine.ts";
import { promised, quotaCheck } from "./overnight/guards.ts";
import { landing, startOf, type Tried, type Work } from "./overnight/landing.ts";
import { prepare } from "./overnight/prepare.ts";
import { question } from "./overnight/prompts.ts";
import { reportExtras, summarize, weekly } from "./overnight/report.ts";
import { runTest } from "./overnight/testTask.ts";
import { look } from "./overnight/turns.ts";
import {
  HOUR,
  Input,
  MainSchema,
  Night,
  type NightOf,
  Outcome,
  type Resume,
  type TaskOutcome,
  Used,
} from "./overnight/types.ts";

const { workflow, step, ask, stop, title } = Dume;

const APPROVAL_WINDOW = 12 * HOUR;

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
    const approved = prepared.value.night;
    const { limits, project } = approved;
    yield* title(
      `${approved.trial ? "Trial night" : "Overnight"}: ${approved.tasks.length} task(s) in ${NodePath.basename(project)}`,
    );

    // Only an answer given in the app carries a session. An agent's answer asks again.
    let lastAnswer = approved.askedAt;
    let startedAt: number | undefined;
    for (let asked = 1; startedAt === undefined; asked++) {
      const left = approved.askedAt + APPROVAL_WINDOW - lastAnswer;
      if (left <= 0 || asked > 20) break;
      const { title: heading, body } = question(approved);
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
      promised(() => mainAt(project, approved.remote)),
    );

    const limitsAtStart = yield* weekly(approved, "limits-start");
    const began = limitsAtStart.outcome === "done" ? limitsAtStart.value : [];
    const night: NightOf = { ...approved, began };
    const attempt = ({ number, from }: Work, resume?: Resume) =>
      Effect.gen(function* () {
        const done: Tried =
          night.tasks[number - 1]!.kind === "test"
            ? yield* runTest(night, run, number, from, nightEnd, found)
            : yield* runTask(night, run, number, from, nightEnd, found, resume);
        return done;
      });
    const { board, land, publish, watch, mend } = landing({ night, run, found, nightEnd, attempt });
    const results = new Map<number, TaskOutcome>();
    const pending = night.tasks.map((_, index) => index + 1);
    const settle = (number: number, outcome: TaskOutcome) => {
      results.set(number, outcome);
      pending.splice(pending.indexOf(number), 1);
    };
    const needsOf = (number: number) => night.tasks[number - 1]!.needs ?? [];
    for (let group = 1; pending.length > 0; group++) {
      const { combined, made, over } = board();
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
          batch.push({ number, from: start.from });
        }
      }
      const tried = yield* Effect.forEach(batch, (work) => attempt(work), {
        concurrency: "unbounded",
      });
      const opened: Array<Parameters<typeof watch>> = [];
      for (const [index, work] of batch.entries()) {
        const landed = yield* land(work, 0, tried[index]!);
        if ("parked" in landed) {
          settle(work.number, landed.parked);
          continue;
        }
        const published = yield* publish(work, 0, landed.landed);
        if (published.url === undefined) settle(work.number, published.landed.outcome);
        else opened.push([work, 0, published.landed, published.url]);
      }
      // CI is only waited on, so the group's runs are waited for together.
      const watched = yield* Effect.forEach(opened, (each) => watch(...each), {
        concurrency: "unbounded",
      });
      for (const [index, [work]] of opened.entries()) {
        settle(work.number, yield* mend(work, watched[index]!));
      }
    }
    const tasks = night.tasks.map((_, index) => results.get(index + 1)!);

    const last = yield* look(night, "main-end", found);
    const { tip, threads, builds } = board();
    const moved = board().moved ?? last.moved;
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
      before: began,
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
