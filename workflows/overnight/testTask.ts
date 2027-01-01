// A test task: one agent tries what was asked, and the other says whether it was covered.
// oxlint-disable effecttsgo/global-date-in-effect, effecttsgo/global-date
// oxlint-disable effecttsgo/effect-fn-opportunity
import { type MainAt } from "./combine.ts";
import { keyIn } from "./guards.ts";
import { coverageBrief, cut, testBrief } from "./prompts.ts";
import { readReview } from "./review.ts";
import { savedProof } from "./proof.ts";
import { judgedTurn, look } from "./turns.ts";
import {
  type NightOf,
  Reported,
  Review,
  Reviewed,
  type TaskOutcome,
  Tested,
  TestRun,
} from "./types.ts";

const KEPT_TESTS = 20;

/** What a tester reported, and the proof it saved. Its word counts only for what it says it saw. */
const judgeTest = (
  night: NightOf,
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
    const saved = yield* savedProof({ ...input, threadId, proof: task.proof });
    if ("reason" in saved) return none(saved.reason!);
    const { files } = saved;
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
export const runTest = Effect.fnUntraced(function* (
  night: NightOf,
  run: { readonly id: string },
  number: number,
  from: string,
  nightEnd: number,
  found: MainAt,
) {
  const { project } = night;
  const task = night.tasks[number - 1]!;
  const about = { task: number, title: task.title };
  const threads = new Set<string>();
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
  const done = (outcome: TaskOutcome, over?: string) => ({
    threads,
    state: undefined,
    outcome,
    over,
    moved,
    read,
  });
  const parked = (reason: string, over?: string) =>
    done({ ...kept(), status: "parked", reason }, over);
  const tree = (what: string) => `overnight-${what}/${night.date}-${number}-${run.id.slice(0, 8)}`;

  const testing = yield* judgedTurn({
    night,
    who: night.builder,
    task: number,
    gate: `test-gate-${number}`,
    name: `test-${number}`,
    judgeName: `tested-${number}`,
    nightEnd,
    spent: 0,
    answers: TestRun,
    brief: testBrief(night.setup, task, from),
    in: {
      title: `Overnight ${number} test: ${task.title}`,
      branch: tree("test"),
      baseRef: from,
    },
    returns: Reported,
    judge: ({ answer, ...rest }) =>
      judgeTest(night, {
        ...rest,
        key: `${run.id}/tested-${number}`,
        number,
        commit: from,
        run: answer,
      }),
  });
  began = testing.from;
  ended = testing.to ?? 0;
  thread = testing.thread?.threadId;
  if (thread !== undefined) threads.add(thread);
  if ("at" in testing && testing.at === "turn") {
    return thread === undefined && testing.over !== undefined
      ? done({ ...about, status: "not_run", reason: testing.reason }, testing.over)
      : parked(testing.reason, testing.over);
  }
  ({ moved, read } = yield* look(night, `main-${number}`, found));
  if (moved !== undefined)
    return parked(`The night stopped: ${moved}`, `The night stopped: ${moved}`);
  if ("at" in testing) return parked(testing.reason);
  const { items, proof } = testing.value;
  /** What was found stays shown, however the review of it goes. */
  const results = { tests: items, ...(proof === undefined ? {} : { proof }) };
  const held = (why: string, over?: string) =>
    done({ ...kept(), ...results, status: "parked", reason: why }, over);

  const reviewing = yield* judgedTurn({
    night,
    who: night.reviewer,
    task: number,
    gate: `coverage-gate-${number}`,
    name: `coverage-${number}`,
    judgeName: `covered-${number}`,
    nightEnd,
    spent: testing.spent,
    and: Effect.undefined,
    answers: Review,
    brief: coverageBrief(
      task,
      from,
      reportLines(items),
      (proof?.files ?? []).filter((file) => file.kind === "screenshot").map((file) => file.path),
    ),
    in: {
      title: `Overnight ${number} review: ${task.title}`,
      branch: tree("review"),
      baseRef: from,
    },
    returns: Reviewed,
    judge: ({ answer, failed }) =>
      readReview({
        key: `${run.id}/covered-${number}`,
        commit: from,
        project,
        review: answer,
        failed,
      }),
  });
  ended = reviewing.to ?? ended;
  if (reviewing.thread !== undefined) threads.add(reviewing.thread.threadId);
  if ("at" in reviewing) {
    const { at, reason, over } = reviewing;
    return held(at === "turn" ? `No review. ${reason}` : reason, over);
  }
  const missed = reviewing.value.findings.filter((finding) => finding.blocking);
  if (missed.length > 0) {
    return held(
      `Not all of it was covered.\n${cut(missed.map((finding) => finding.problem).join("\n"), 2_000)}`,
    );
  }
  return done({ ...kept(), ...results, status: "tested" });
});
