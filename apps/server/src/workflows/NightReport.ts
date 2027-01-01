// The morning report: the newest `overnight` run, grouped and ordered for a card. The run is
// written by a workflow file that may be older, newer or your own, so nothing in it is taken for
// granted: what cannot be read is left out, and no status is guessed.
import type {
  NightReport,
  NightReportDecision,
  NightReportEarlier,
  NightReportTask,
  WorkflowRun,
  WorkflowRunDetail,
  WorkflowRunStatus,
  WorkflowStep,
} from "@dume/contracts/workflow";
import { graphemePrefix } from "@dume/shared/graphemes";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as RunGate from "../orchestration-v2/RunGate.ts";
import * as ProjectNotes from "../project/ProjectNotes.ts";
import { readBranch } from "./nightBranch.ts";
import * as Workflows from "./Workflows.ts";

/** How long an ended night stays on the card. */
const KEPT_MS = Duration.toMillis(Duration.days(3));
/** How many nights before the last one are listed, out of how many runs. */
const EARLIER = 5;
const RUNS_READ = 12;
const TITLE_LENGTH = 200;
const DETAIL_LENGTH = 500;
/** A night has up to twelve tasks; a workflow of your own may have more. */
const LISTED = 20;
const NOTES_PER_TASK = 2;
const NOTE_LENGTH = 200;
const FILES = 16;
const PATH_LENGTH = 1_000;
const READINGS = 200;

type Fields = Readonly<Record<string, unknown>>;

const fields = (value: unknown): Fields | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : undefined;
const list = (value: unknown): ReadonlyArray<unknown> | undefined =>
  Array.isArray(value) ? value : undefined;
const string = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);
const count = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
/** A step's value, which `step.try` keeps one level down. */
const stepValue = (step: WorkflowStep | undefined) => {
  const result = fields(step?.result);
  return result?.outcome === undefined ? result : fields(result.value);
};

/** One line of plain text, without control or direction marks, cut short. */
const line = (value: unknown, length = DETAIL_LENGTH) => {
  const flat = string(value)
    ?.replace(/[\s\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu, " ")
    .trim();
  if (!flat) return undefined;
  const kept = graphemePrefix(flat, length);
  return kept.length < flat.length ? `${kept}…` : flat;
};
const firstLine = (value: unknown) => line(string(value)?.trim().split("\n", 1)[0]);

const size = (value: unknown) => {
  const of = fields(value);
  const files = count(of?.files);
  const added = count(of?.added);
  const removed = count(of?.removed);
  return files === undefined || added === undefined || removed === undefined
    ? undefined
    : { files, added, removed };
};

const lines = (values: unknown, of: (value: unknown) => unknown = (value) => value) => {
  const kept = (list(values) ?? []).slice(0, LISTED).flatMap((value) => line(of(value)) ?? []);
  return kept.length === 0 ? undefined : kept;
};

/** The files a browser tool saved, or nothing when none can be read. */
function proofOf(value: unknown): NightReportTask["proof"] {
  const found = fields(value);
  const threadId = string(found?.threadId);
  const files = (list(found?.files) ?? []).slice(0, FILES).flatMap((value) => {
    const file = fields(value);
    const path = string(file?.path);
    const kind = string(file?.kind);
    return path === undefined ||
      path.length > PATH_LENGTH ||
      (kind !== "screenshot" && kind !== "recording")
      ? []
      : [{ kind: kind as "screenshot" | "recording", path }];
  });
  if (threadId === undefined || files.length === 0) return undefined;
  const note = line(found?.note);
  return { threadId, files, ...(note === undefined ? {} : { note }) };
}

const testsOf = (value: unknown): NightReportTask["tests"] => {
  const items = (list(value) ?? []).slice(0, LISTED).flatMap((value) => {
    const item = fields(value);
    const what = line(item?.what);
    const detail = line(item?.detail);
    return what === undefined || typeof item?.ok !== "boolean"
      ? []
      : [{ what, ok: item.ok, ...(detail === undefined ? {} : { detail }) }];
  });
  return items.length === 0 ? undefined : items;
};

const timeOf = (value: unknown) => {
  const of = fields(value);
  const from = count(of?.from);
  const to = count(of?.to);
  return from === undefined || to === undefined || to < from ? undefined : { from, to };
};

/** What the steps that asked for a turn read of each account, oldest first. */
const usageOf = (steps: ReadonlyArray<WorkflowStep>): NightReport["usage"] => {
  const readings = steps
    .flatMap((step) => {
      const value = stepValue(step);
      const account = line(value?.account, TITLE_LENGTH);
      const at = count(value?.now);
      const percent = value?.session;
      return account === undefined || at === undefined || typeof percent !== "number"
        ? []
        : [{ account, at, percent }];
    })
    .toSorted((left, right) => left.at - right.at)
    .slice(-READINGS);
  return readings.length === 0 ? undefined : readings;
};

const task = (input: {
  readonly number?: number | undefined;
  readonly title?: unknown;
  readonly detail?: string | undefined;
  readonly threadId?: unknown;
  readonly rounds?: number | undefined;
  readonly openFindings?: number | undefined;
  readonly size?: NightReportTask["size"];
  readonly pullRequest?: NightReportTask["pullRequest"];
  readonly checks?: NightReportTask["checks"];
  readonly findings?: NightReportTask["findings"];
  readonly proof?: NightReportTask["proof"];
  readonly tests?: NightReportTask["tests"];
  readonly time?: NightReportTask["time"];
}): NightReportTask => {
  const threadId = string(input.threadId);
  return {
    title: line(input.title, TITLE_LENGTH) ?? "",
    ...(input.number === undefined ? {} : { number: input.number }),
    ...(input.detail === undefined ? {} : { detail: input.detail }),
    ...(input.pullRequest === undefined ? {} : { pullRequest: input.pullRequest }),
    ...(threadId === undefined || threadId.length > TITLE_LENGTH ? {} : { threadId }),
    ...(input.rounds === undefined ? {} : { rounds: input.rounds }),
    ...(input.openFindings === undefined ? {} : { openFindings: input.openFindings }),
    ...(input.size === undefined ? {} : { size: input.size }),
    ...(input.checks === undefined ? {} : { checks: input.checks }),
    ...(input.findings === undefined ? {} : { findings: input.findings }),
    ...(input.proof === undefined ? {} : { proof: input.proof }),
    ...(input.tests === undefined ? {} : { tests: input.tests }),
    ...(input.time === undefined ? {} : { time: input.time }),
  };
};

// Most open findings, then most fix rounds, then most changed lines, then the night's order.
const reviewFirst = (left: NightReportTask, right: NightReportTask) =>
  (right.openFindings ?? 0) - (left.openFindings ?? 0) ||
  (right.rounds ?? 0) - (left.rounds ?? 0) ||
  (right.size?.added ?? 0) +
    (right.size?.removed ?? 0) -
    ((left.size?.added ?? 0) + (left.size?.removed ?? 0)) ||
  (left.number ?? 0) - (right.number ?? 0);

/** The result's numbers, or nothing when they are not all there. */
const usedOf = (value: unknown): NightReport["used"] => {
  const used = fields(value);
  const models = list(used?.models)?.flatMap((value) => {
    const of = fields(value);
    const model = line(of?.model, TITLE_LENGTH);
    const inputTokens = count(of?.inputTokens);
    const cachedInputTokens = count(of?.cachedInputTokens);
    const outputTokens = count(of?.outputTokens);
    return model === undefined ||
      inputTokens === undefined ||
      cachedInputTokens === undefined ||
      outputTokens === undefined
      ? []
      : [{ model, inputTokens, cachedInputTokens, outputTokens }];
  });
  if (used === undefined || models === undefined) return undefined;
  const limits = (list(used.limits) ?? []).flatMap((value) => {
    const of = fields(value);
    const account = line(of?.account, TITLE_LENGTH);
    const { before, after } = of ?? {};
    return account === undefined || typeof before !== "number" || typeof after !== "number"
      ? []
      : [{ account, before, after }];
  });
  if (models.length === 0 && limits.length === 0) return undefined;
  // Only a price saved whole is shown: one that is missing or damaged is no price.
  const saved = fields(used.price);
  const usd = saved?.usd;
  const price =
    typeof saved?.atLeast === "boolean" &&
    (usd === null || (typeof usd === "number" && Number.isFinite(usd) && usd >= 0))
      ? { atLeast: saved.atLeast, usd }
      : undefined;
  return {
    atLeast: used.atLeast === true || models.length < (list(used.models)?.length ?? 0),
    models: models.slice(0, LISTED),
    ...(price === undefined ? {} : { price }),
    ...(limits.length === 0 ? {} : { limits: limits.slice(0, LISTED) }),
  };
};

/** The groups with each task's notes, read now. Notes that cannot be read are left out. */
const withNotes = Effect.fnUntraced(function* (grouped: ReturnType<typeof group>) {
  const threadIds = [
    ...grouped.decisions.map((decision) => decision.task),
    ...grouped.ready,
    ...grouped.failed,
    ...grouped.tested,
    ...grouped.didNotRun,
    ...grouped.unknown,
  ].flatMap((task) => (task?.threadId === undefined ? [] : [task.threadId]));
  const notes = yield* (yield* ProjectNotes.ProjectNotes)
    .byThreads(threadIds, NOTES_PER_TASK)
    .pipe(Effect.orElseSucceed(() => new Map<string, ReadonlyArray<string>>()));
  const noted = (task: NightReportTask): NightReportTask => {
    const lines = (notes.get(task.threadId ?? "") ?? []).flatMap(
      (note) => line(note, NOTE_LENGTH) ?? [],
    );
    return lines.length === 0 ? task : { ...task, notes: lines };
  };
  return {
    decisions: grouped.decisions.map((decision) =>
      decision.task === undefined ? decision : { ...decision, task: noted(decision.task) },
    ),
    ready: grouped.ready.map(noted),
    failed: grouped.failed.map(noted),
    tested: grouped.tested.map(noted),
    didNotRun: grouped.didNotRun.map(noted),
    unknown: grouped.unknown.map(noted),
  };
});

function pullRequest(value: unknown): NightReportTask["pullRequest"] {
  const found = fields(value);
  const url = string(found?.url);
  const ci = string(found?.ci);
  // The page links to it, so nothing but a web address gets there.
  if (url === undefined || !url.startsWith("https://")) return undefined;
  return ci === "passing" || ci === "failing" || ci === "pending" || ci === "none"
    ? { url, ci }
    : undefined;
}

/** The tasks of a finished night, by what each asks of you. */
function group(outcomes: ReadonlyArray<unknown>, planned: ReadonlyArray<unknown>) {
  const decisions: Array<NightReportDecision> = [];
  const ready: Array<NightReportTask> = [];
  const failed: Array<NightReportTask> = [];
  const tested: Array<NightReportTask> = [];
  const didNotRun: Array<NightReportTask> = [];
  const unknown: Array<NightReportTask> = [];
  for (const [index, value] of outcomes.slice(0, LISTED).entries()) {
    const outcome = fields(value) ?? {};
    const number = count(outcome.task);
    const status = string(outcome.status);
    const reason = string(outcome.reason);
    const about = {
      number,
      title: outcome.title ?? fields(planned[(number ?? index + 1) - 1])?.title,
      checks: lines(fields(planned[(number ?? index + 1) - 1])?.checks),
      findings: lines(outcome.findings, (finding) => {
        const of = fields(finding);
        const problem = string(of?.problem);
        const file = string(of?.file);
        return problem === undefined || file === undefined ? problem : `${file}: ${problem}`;
      }),
      proof: proofOf(outcome.proof),
      tests: testsOf(outcome.tests),
      time: timeOf(outcome.time),
      threadId: outcome.threadId,
      rounds: count(outcome.rounds),
      openFindings: list(outcome.findings)?.length,
      size: size(outcome.size),
      pullRequest: pullRequest(outcome.pr),
    };
    // 1.1.0 nights say `asked: true`, with what kind of question at the start of the reason.
    const old = reason?.match(/^(blocked|tests_look_wrong): /);
    const asked =
      string(outcome.asked) ?? old?.[1] ?? (outcome.asked === true ? "blocked" : undefined);
    if (status === "parked" && asked !== undefined) {
      decisions.push({
        kind: asked === "tests_look_wrong" ? "wrong_test" : "task",
        task: task({ ...about, detail: line(reason?.slice(old?.[0].length ?? 0)) }),
      });
      continue;
    }
    const entry = task({ ...about, detail: firstLine(reason ?? string(outcome.prNote)) });
    // A task whose CI fails is never ready, though its work is on the night's branch.
    if (status === "combined" && about.pullRequest?.ci !== "failing") ready.push(entry);
    else if (status === "combined") failed.push(entry);
    else if (status === "parked") failed.push(entry);
    else if (status === "tested") tested.push(entry);
    else if (status === "skipped" || status === "not_run") didNotRun.push(entry);
    else unknown.push(entry);
  }
  return { decisions, ready: ready.toSorted(reviewFirst), failed, tested, didNotRun, unknown };
}

/**
 * The task of the step started last, and its first thread, which builds it. A step's value says its
 * task, and the step it makes room for: the names are the workflow file's own. Without that step
 * there is no thread, since the tasks beside it have theirs too.
 */
function currentTask(steps: ReadonlyArray<WorkflowStep>, planned: ReadonlyArray<unknown>) {
  let number: number | undefined;
  let latest = "";
  for (const step of steps) {
    const of = count(stepValue(step)?.task);
    if (of === undefined || step.startedAt < latest) continue;
    latest = step.startedAt;
    number = of;
  }
  if (number === undefined) return undefined;
  const threads = new Map(steps.map((step) => [step.name, step.threadId]));
  const [threadId] = steps
    .filter((step) => count(stepValue(step)?.task) === number)
    .toSorted((left, right) => left.startedAt.localeCompare(right.startedAt))
    .flatMap((step) => threads.get(string(stepValue(step)?.turn) ?? "") ?? []);
  const about = task({
    number,
    title: fields(planned[number - 1])?.title,
    threadId,
  });
  return { task: about, ...(planned.length === 0 ? {} : { total: planned.length }) };
}

/** For an ended run only. */
const stateOf = (status: WorkflowRunStatus): NightReport["state"] => {
  switch (status) {
    case "stopped":
      return "stopped";
    case "cancelled":
      return "cancelled";
    case "completed":
      return "finished";
    default:
      return "ended";
  }
};

const stored = (steps: ReadonlyArray<WorkflowStep>) => {
  // What was approved, or why it was refused.
  const prepared = steps
    .map(stepValue)
    .find((value) => fields(value?.night) !== undefined || value?.ok === false);
  const night = fields(prepared?.night);
  return {
    prepared,
    night,
    planned: list(night?.tasks) ?? [],
    projectPath: string(night?.project) ?? string(prepared?.project),
  };
};

const reportOf = Effect.fnUntraced(function* ({
  run,
  steps,
  questions = [],
}: Pick<WorkflowRunDetail, "run" | "steps" | "questions">) {
  const { prepared, night, planned, projectPath } = stored(steps);
  const result = fields(run.result);
  const outcomes = list(result?.tasks);
  const grouped = yield* withNotes(group(outcomes ?? [], planned));
  const ended = run.endedAt !== null;
  const starting = questions.some((question) => question.name.startsWith("start-"));
  // Stop everything holds every run that has not ended, whether or not it could record its pause.
  const stop = ended ? null : yield* (yield* RunGate.RunGate).current;
  const state = ended
    ? stateOf(run.status)
    : stop !== null || run.status === "paused"
      ? "paused"
      : starting
        ? "waiting_for_start"
        : prepared === undefined
          ? "preparing"
          : "running";

  // What stops everything comes first: a pause or a moved default branch, then the questions.
  const decisions: Array<NightReportDecision> = [];
  const add = (kind: NightReportDecision["kind"], text: string | undefined) =>
    decisions.push({ kind, ...(text === undefined ? {} : { text }) });
  if (stop !== null) {
    const from = stop.unreadable === true ? undefined : line(stop.stoppedBy, TITLE_LENGTH);
    add("paused", `Everything is stopped${from === undefined ? "" : `, from ${from}`}.`);
  } else if (state === "paused") {
    add("paused", firstLine(run.detail));
  }
  const main = fields(result?.main);
  const moved =
    main?.unchanged === "moved"
      ? (line(main.detail) ?? "")
      : steps.map((step) => line(stepValue(step)?.moved)).find((text) => text !== undefined);
  if (moved !== undefined) add("main_moved", moved || undefined);
  for (const question of questions) {
    add(
      question.name.startsWith("start-") ? "start" : "question",
      line(fields(question.request)?.title),
    );
  }

  const trial = result?.trial ?? night?.trial;
  const reason =
    state === "stopped" || state === "cancelled" ? line(run.detail ?? prepared?.reason) : undefined;
  // A night stopped by hand or by the engine may have got as far as a task.
  const current = ended && state !== "stopped" ? undefined : currentTask(steps, planned);
  const branch = string(result?.branch);
  const commit = string(result?.commit);
  const written = line(result?.written, 400);
  const used = usedOf(result?.used);
  const asking = questions.find((question) => question.name.startsWith("start-"));
  const body = string(fields(fields(asking?.request)?.data)?.body);
  const usage = usageOf(steps);
  const report: NightReport = {
    ...(usage === undefined ? {} : { usage }),
    ...(ended || asking === undefined || body === undefined
      ? {}
      : { start: { name: asking.name, body } }),
    ...(written === undefined ? {} : { written }),
    ...(used === undefined ? {} : { used }),
    runId: run.runId,
    state,
    ...(projectPath === undefined ? {} : { projectPath }),
    ...(typeof trial === "boolean" ? { trial } : {}),
    ...(reason === undefined ? {} : { reason }),
    ...(current === undefined ? {} : { current }),
    ...(state === "finished" && outcomes === undefined ? { unreadable: true } : {}),
    ...(outcomes !== undefined && commit === undefined ? { nothingCombined: true } : {}),
    ...(branch === undefined || commit === undefined
      ? {}
      : {
          branch: yield* readBranch({
            cwd: projectPath,
            name: line(branch, TITLE_LENGTH) ?? "",
            branch,
            commit,
            main: string(main?.branch),
            remote: string(night?.remote) ?? "origin",
          }),
        }),
    ...(main?.unchanged === "confirmed"
      ? { main: "unchanged" as const }
      : main?.unchanged === "not_confirmed"
        ? { main: "not_confirmed" as const }
        : {}),
    needsDecision: [...decisions, ...grouped.decisions],
    ready: grouped.ready,
    failed: grouped.failed,
    ...(grouped.tested.length === 0 ? {} : { tested: grouped.tested }),
    didNotRun: grouped.didNotRun,
    unknown: grouped.unknown,
  };
  return report;
});

/** A night as one line, or nothing when it never got to a result that can be read. */
const earlierOf = Effect.fnUntraced(function* (runId: string) {
  const { run, steps } = yield* (yield* Workflows.Workflows).get(runId);
  const result = fields(run.result);
  const outcomes = list(result?.tasks);
  if (run.endedAt === null || outcomes === undefined) return [];
  const { night, planned, projectPath } = stored(steps);
  const { ready, decisions } = group(outcomes, planned);
  const trial = result?.trial ?? night?.trial;
  const earlier: NightReportEarlier = {
    runId,
    endedAt: run.endedAt,
    ...(projectPath === undefined ? {} : { projectPath }),
    ...(typeof trial === "boolean" ? { trial } : {}),
    ready: ready.length,
    needsDecision: decisions.length + (fields(result?.main)?.unchanged === "moved" ? 1 : 0),
  };
  return [earlier];
});

/** The newest nights, real ones before trials when there are too many, in their own order. */
const fewest = (nights: ReadonlyArray<NightReportEarlier>) => {
  const kept = new Set(
    nights
      .toSorted((a, b) => Number(a.trial === true) - Number(b.trial === true))
      .slice(0, EARLIER),
  );
  return nights.filter((night) => kept.has(night));
};

const read = Effect.fnUntraced(function* (runId: string | undefined) {
  const workflows = yield* Workflows.Workflows;
  const now = yield* Clock.currentTimeMillis;
  const kept = (run: WorkflowRun) =>
    run.endedAt === null || now - Date.parse(run.endedAt) <= KEPT_MS;
  if (runId !== undefined) {
    const found = yield* workflows.get(runId);
    return found.run.workflow === "overnight" && kept(found.run) ? yield* reportOf(found) : null;
  }
  const runs = yield* workflows.list({ workflow: "overnight", limit: RUNS_READ });
  const [newest, ...others] = runs;
  if (newest === undefined || !kept(newest)) return null;
  const report = yield* reportOf(yield* workflows.get(newest.runId));
  // The list shortens results, so each night is read whole. One that cannot be is left out.
  const earlier = fewest(
    (yield* Effect.forEach(others.filter(kept), (run) =>
      earlierOf(run.runId).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("An earlier night could not be read", cause).pipe(Effect.as([])),
        ),
      ),
    )).flat(),
  );
  return earlier.length === 0 ? report : { ...report, earlier };
});

/** The last night on this server, or the one asked for. Null when there is none to show. */
export const latest = Effect.fn("NightReport.latest")(function* (runId?: string) {
  return yield* read(runId).pipe(
    // Workflows that are off, or a run that cannot be read, mean no card and no broken page.
    Effect.catch((error) => Effect.logDebug("No night report", error).pipe(Effect.as(null))),
    Effect.catchDefect((defect) =>
      Effect.logWarning("The night report could not be read", defect).pipe(Effect.as(null)),
    ),
  );
});
