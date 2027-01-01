// A test task: one agent tries what was asked, and the other says whether it was covered.
// oxlint-disable effecttsgo/global-date-in-effect, effecttsgo/global-date
// oxlint-disable effecttsgo/effect-fn-opportunity
import { type MainAt } from "./combine.ts";
import { commitOf, worktreeOf } from "./git.ts";
import { agentCheck, keyIn, promised } from "./guards.ts";
import { coverageBrief, cut, describeFindings, testBrief, trimFindings } from "./prompts.ts";
import { GO_ON, look, turnFor } from "./turns.ts";
import {
  MINUTE,
  type NightOf,
  Reported,
  Review,
  Reviewed,
  type TaskOutcome,
  Tested,
  TestRun,
} from "./types.ts";

const { step, agent, nightData } = Dume;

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
export const runTest = Effect.fnUntraced(function* (
  night: NightOf,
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
