// The morning report: the newest `overnight` run, grouped and ordered for a card. The run is
// written by a workflow file that may be older, newer or your own, so nothing in it is taken for
// granted: what cannot be read is left out, and no status is guessed.
import type {
  NightReport,
  NightReportDecision,
  NightReportTask,
  WorkflowRunStatus,
  WorkflowStep,
} from "@dume/contracts/workflow";
import { graphemePrefix } from "@dume/shared/graphemes";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as RunGate from "../orchestration-v2/RunGate.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as Workflows from "./Workflows.ts";

/** How long an ended night stays on the card. */
const KEPT_MS = Duration.toMillis(Duration.days(3));
const TITLE_LENGTH = 200;
const DETAIL_LENGTH = 500;
/** A night has up to five tasks; a workflow of your own may have more. */
const LISTED = 20;
const GIT_TIMEOUT_MS = 5_000;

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

const task = (input: {
  readonly number?: number | undefined;
  readonly title?: unknown;
  readonly detail?: string | undefined;
  readonly threadId?: unknown;
  readonly rounds?: number | undefined;
  readonly openFindings?: number | undefined;
  readonly size?: NightReportTask["size"];
}): NightReportTask => {
  const threadId = string(input.threadId);
  return {
    title: line(input.title, TITLE_LENGTH) ?? "",
    ...(input.number === undefined ? {} : { number: input.number }),
    ...(input.detail === undefined ? {} : { detail: input.detail }),
    ...(threadId === undefined || threadId.length > TITLE_LENGTH ? {} : { threadId }),
    ...(input.rounds === undefined ? {} : { rounds: input.rounds }),
    ...(input.openFindings === undefined ? {} : { openFindings: input.openFindings }),
    ...(input.size === undefined ? {} : { size: input.size }),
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

/** The tasks of a finished night, by what each asks of you. */
function group(outcomes: ReadonlyArray<unknown>, planned: ReadonlyArray<unknown>) {
  const decisions: Array<NightReportDecision> = [];
  const ready: Array<NightReportTask> = [];
  const failed: Array<NightReportTask> = [];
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
      threadId: outcome.threadId,
      rounds: count(outcome.rounds),
      openFindings: list(outcome.findings)?.length,
      size: size(outcome.size),
    };
    // Older nights say that a task has a question only at the start of its reason.
    const question = reason?.match(/^(blocked|tests_look_wrong): /);
    if (status === "parked" && (outcome.asked === true || question)) {
      decisions.push({
        kind: question?.[1] === "tests_look_wrong" ? "wrong_test" : "task",
        task: task({ ...about, detail: line(reason?.slice(question?.[0].length ?? 0)) }),
      });
      continue;
    }
    const entry = task({ ...about, detail: firstLine(reason) });
    if (status === "combined") ready.push(entry);
    else if (status === "parked") failed.push(entry);
    else if (status === "skipped" || status === "not_run") didNotRun.push(entry);
    else unknown.push(entry);
  }
  return { decisions, ready: ready.toSorted(reviewFirst), failed, didNotRun, unknown };
}

const TASK_STEP =
  /^(?:gate|build|built|main|main-review|fix|check|review-gate|review|reviewed|merge|move)-(\d+)(?:-|$)/;

/** The task of the step started last. */
function currentTask(steps: ReadonlyArray<WorkflowStep>, planned: ReadonlyArray<unknown>) {
  let number: number | undefined;
  let started = "";
  for (const step of steps) {
    const found = step.name.match(TASK_STEP)?.[1];
    if (found !== undefined && step.startedAt >= started) {
      started = step.startedAt;
      number = Number(found);
    }
  }
  if (number === undefined) return undefined;
  const about = task({
    number,
    title: fields(planned[number - 1])?.title,
    threadId: steps.find((step) => step.name === `build-${number}`)?.threadId,
  });
  return { task: about, ...(planned.length === 0 ? {} : { total: planned.length }) };
}

const stateOf = (status: WorkflowRunStatus): NightReport["state"] => {
  switch (status) {
    case "running":
    case "waiting":
      return "running";
    case "paused":
      return "paused";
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

/**
 * Where the night's branch is and whether its commit reached the default branch, here or in what
 * was last fetched. It only reads: nothing is fetched and no ref moves, and a folder that is gone
 * or is no repository answers `unknown`.
 */
const readBranch = Effect.fnUntraced(function* (input: {
  readonly cwd: string | undefined;
  readonly branch: string;
  readonly commit: string;
  readonly main: string | undefined;
  readonly remote: string;
}) {
  const name = line(input.branch, TITLE_LENGTH) ?? "";
  const { cwd, commit } = input;
  if (cwd === undefined || !/^[0-9a-f]{40,64}$/.test(commit)) {
    return { name, at: "unknown" as const };
  }
  const process = yield* VcsProcess.VcsProcess;
  const git = (...args: ReadonlyArray<string>) =>
    process
      .run({
        operation: "NightReport.readBranch",
        command: "git",
        args: [
          "--no-replace-objects",
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.fsmonitor=false",
          ...args,
        ],
        cwd,
        // A partial clone would otherwise fetch a commit it does not hold.
        env: { GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
        allowNonZeroExit: true,
        timeoutMs: GIT_TIMEOUT_MS,
        maxOutputBytes: 1_024,
      })
      .pipe(Effect.orElseSucceed(() => undefined));
  const tip = yield* git(
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `refs/heads/${input.branch}^{commit}`,
  );
  const at =
    tip?.exitCode === 0
      ? tip.stdout.trim() === commit
        ? ("there" as const)
        : ("changed" as const)
      : tip?.exitCode === 1
        ? ("gone" as const)
        : ("unknown" as const);
  let merged: boolean | undefined;
  const refs =
    tip === undefined || input.main === undefined
      ? []
      : [`refs/heads/${input.main}`, `refs/remotes/${input.remote}/${input.main}`];
  for (const ref of refs) {
    // 0 is yes and 1 is no; anything else is a ref or commit that is not there.
    const found = yield* git("merge-base", "--is-ancestor", commit, ref);
    if (found?.exitCode === 0) merged = true;
    else if (found?.exitCode === 1) merged ??= false;
  }
  return { name, at, ...(merged === undefined ? {} : { merged }) };
});

const read = Effect.fnUntraced(function* () {
  const workflows = yield* Workflows.Workflows;
  const [newest] = yield* workflows.list({ workflow: "overnight", limit: 1 });
  if (newest === undefined) return null;
  const now = yield* Clock.currentTimeMillis;
  if (newest.endedAt !== null && now - Date.parse(newest.endedAt) > KEPT_MS) return null;
  const { run, steps, questions } = yield* workflows.get(newest.runId);

  const prepared = stepValue(steps.find((step) => step.name === "prepare"));
  const night = fields(prepared?.night);
  const planned = list(night?.tasks) ?? [];
  const result = fields(run.result);
  const outcomes = list(result?.tasks);
  const grouped = group(outcomes ?? [], planned);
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
      : steps
          .filter((step) => /^(?:main|move)-/.test(step.name))
          .map((step) => line(stepValue(step)?.moved))
          .find((text) => text !== undefined);
  if (moved !== undefined) add("main_moved", moved || undefined);
  for (const question of questions) {
    add(
      question.name.startsWith("start-") ? "start" : "question",
      line(fields(question.request)?.title),
    );
  }

  const projectPath = string(night?.project) ?? string(prepared?.project);
  const trial = result?.trial ?? night?.trial;
  const reason =
    state === "stopped" || state === "cancelled" ? line(run.detail ?? prepared?.reason) : undefined;
  // A night stopped by hand or by the engine may have got as far as a task.
  const current = ended && state !== "stopped" ? undefined : currentTask(steps, planned);
  const branch = string(result?.branch);
  const commit = string(result?.commit);
  const report: NightReport = {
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
    didNotRun: grouped.didNotRun,
    unknown: grouped.unknown,
  };
  return report;
});

/** The last night on this server, or null when there is none to show. */
export const latest = Effect.fn("NightReport.latest")(function* () {
  return yield* read().pipe(
    // Workflows that are off, or a run that cannot be read, mean no card and no broken page.
    Effect.catch((error) => Effect.logDebug("No night report", error).pipe(Effect.as(null))),
    Effect.catchDefect((defect) =>
      Effect.logWarning("The night report could not be read", defect).pipe(Effect.as(null)),
    ),
  );
});
