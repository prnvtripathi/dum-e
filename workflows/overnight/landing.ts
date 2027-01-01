// Puts reviewed work on the night's branch and words its pull request.
// oxlint-disable effecttsgo/global-date, effecttsgo/effect-fn-opportunity
import {
  type MainAt,
  mainAt,
  mainMoved,
  mergeCommit,
  mergeMessage,
  moveBranch,
  movedBySomeone,
} from "./combine.ts";
import { commitOf } from "./git.ts";
import { keyIn, promised } from "./guards.ts";
import { block, cut } from "./prompts.ts";
import { runClean } from "./run.ts";
import { MINUTE, type NightOf, Task } from "./types.ts";

const { step, secrets } = Dume;

/** Builds the merge of a reviewed task and checks it. No ref moves here. */
export const merge = (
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
export const combine = Effect.fnUntraced(function* (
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

export const CI_MINUTES = 60;

/** The pull request's words: what was asked, and what the night did with it. */
export const pullRequestBody = (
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
