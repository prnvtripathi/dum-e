// A task that changes code: build, check, review and prove it.
// oxlint-disable effecttsgo/global-date-in-effect, effecttsgo/global-date
// oxlint-disable effecttsgo/effect-fn-opportunity
import { type MainAt } from "./combine.ts";
import { commitOf, descendsFrom, worktreeOf } from "./git.ts";
import { agentCheck, keyIn, promised } from "./guards.ts";
import {
  buildBrief,
  cut,
  describeFindings,
  FIX_ROUNDS,
  fixBrief,
  judgeBrief,
  proofBrief,
  reviewBrief,
} from "./prompts.ts";
import { judgeProof } from "./proof.ts";
import { protectedChanges } from "./protected.ts";
import { judgeReview, uncommitted } from "./review.ts";
import { runClean } from "./run.ts";
import { GO_ON, look, turnFor } from "./turns.ts";
import {
  branchOf,
  Built,
  Captured,
  Checked,
  MINUTE,
  type NightOf,
  Proof,
  Proved,
  type Resume,
  Review,
  Reviewed,
} from "./types.ts";

const { step, agent, secrets } = Dume;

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
