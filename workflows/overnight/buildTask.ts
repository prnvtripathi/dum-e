// A task that changes code: build, check, review and prove it.
// oxlint-disable effecttsgo/global-date-in-effect, effecttsgo/global-date
// oxlint-disable effecttsgo/effect-fn-opportunity
import { type MainAt } from "./combine.ts";
import { commitOf, descendsFrom, worktreeOf } from "./git.ts";
import { agentCheck, keyIn, promised } from "./guards.ts";
import { buildBrief, cut, describeFindings, FIX_ROUNDS, fixBrief, reviewBrief } from "./prompts.ts";
import { protectedChanges } from "./protected.ts";
import { proveTask } from "./proof.ts";
import { judgeReview, uncommitted } from "./review.ts";
import { runClean } from "./run.ts";
import { judgedTurn, look, turnFor } from "./turns.ts";
import {
  branchOf,
  Built,
  Checked,
  MINUTE,
  type NightOf,
  Proof,
  type Resume,
  Review,
  Reviewed,
} from "./types.ts";

const { step, secrets } = Dume;

/** The agent's word counts for nothing: the commit is read from Git and checked from scratch. */
export const check = (
  night: NightOf,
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

/**
 * One task: build, then check and review, with up to two fix rounds in the builder's own thread.
 * `over` is set when the night has no room left, for this task or any after it.
 */
export const runTask = Effect.fnUntraced(function* (
  night: NightOf,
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

  for (;;) {
    const suffix = rounds === 0 ? `${number}` : `${number}-${rounds}`;
    // Not a `judgedTurn`: `check` judges it, and confirms the deny list before any output of the
    // checks goes back to the builder.
    const building = yield* turnFor({
      night,
      who: night.builder,
      task: number,
      gate: `gate-${suffix}`,
      name: rounds === 0 ? `build-${number}` : `fix-${suffix}`,
      nightEnd,
      spent,
      answers: Built,
      brief: thread === undefined ? buildBrief(night.setup, task, night) : feedback!,
      in:
        thread === undefined
          ? { title: `Overnight ${number}: ${task.title}`, branch, baseRef: from }
          : { thread },
    });
    spent += building.earlier;
    thread = building.thread;
    if (thread !== undefined) threads.add(thread.threadId);
    if (!("answer" in building)) {
      const { reason, over } = building;
      if (over === undefined) return parked(reason);
      return thread === undefined
        ? {
            threads,
            state: undefined,
            outcome: { ...about, status: "not_run" as const, reason },
            over,
            moved,
            read,
          }
        : parked(`${reason} ${sentBack}`.trim(), over);
    }
    const built = building.answer;
    const turned = yield* step(
      `built-${suffix}`,
      { returns: Schema.Number },
      Effect.sync(() => Date.now()),
    );
    spent += Math.max(0, turned - building.now);
    began ??= building.now;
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
    const reviewing = yield* judgedTurn({
      night,
      who: night.reviewer,
      task: number,
      gate: `review-gate-${turn}`,
      name: `review-${turn}`,
      judgeName: `reviewed-${turn}`,
      nightEnd,
      spent,
      and: uncommitted(project, branch),
      answers: Review,
      brief: reviewBrief(task, from, commit),
      in: { title: `Overnight ${number} review: ${task.title}`, branch: reading, baseRef: commit },
      returns: Reviewed,
      judge: ({ answer, failed, dirt }) =>
        judgeReview(night, {
          key: `${run.id}/reviewed-${turn}`,
          number,
          commit,
          dirt,
          failed,
          review: answer,
        }),
    });
    spent += reviewing.spent;
    ended = reviewing.to ?? ended;
    if (reviewing.thread !== undefined) threads.add(reviewing.thread.threadId);
    if ("at" in reviewing && reviewing.at === "turn") {
      return parked(`No review. ${reviewing.reason}`, reviewing.over);
    }
    ({ moved, read } = yield* look(night, `main-review-${turn}`, found));
    if (moved !== undefined) return stopped();
    if ("at" in reviewing) return parked(reviewing.reason);

    const blocking = reviewing.value.findings.filter((finding) => finding.blocking);
    const open = reviewing.value.findings.filter((finding) => !finding.blocking);
    if (blocking.length === 0) {
      let proof: (typeof Proof)["Type"] | undefined;
      if (task.proof !== undefined) {
        const proved = yield* proveTask({
          night,
          run,
          number,
          turn,
          commit,
          nightEnd,
          found,
          spent,
          reviewer: reviewing.thread!,
          dirt: reviewing.dirt!,
        });
        spent += proved.spent;
        ended = proved.to ?? ended;
        if (proved.thread !== undefined) threads.add(proved.thread.threadId);
        if (proved.main !== undefined) ({ moved, read } = proved.main);
        if (moved !== undefined) return stopped();
        proof = proved.proof;
        if (proved.reason !== undefined) {
          const done = parked(proved.reason, proved.over);
          if (proof === undefined) return done;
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
