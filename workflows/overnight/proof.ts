// Whether what an agent captured shows the task.
// oxlint-disable effecttsgo/global-date-in-effect, effecttsgo/global-date
// oxlint-disable effecttsgo/effect-fn-opportunity
import type { MainAt } from "./combine.ts";
import { commitOf } from "./git.ts";
import { keyIn, promised } from "./guards.ts";
import { cut, describeFindings, judgeBrief, proofBrief } from "./prompts.ts";
import { judgeReview } from "./review.ts";
import { judgedTurn, look, type Thread } from "./turns.ts";
import { Captured, Looked, type NightOf, Proof, Proved, Review, Reviewed } from "./types.ts";

const { nightData } = Dume;

/** The files a thread's browser tools saved while on `commit`, or what is missing. */
export const savedProof = (input: {
  readonly threadId: string;
  readonly since: number;
  readonly cwd: string;
  readonly commit: string;
  /** A recording needs a screenshot beside it, which the reviewer can open. */
  readonly proof: "screenshot" | "recording" | undefined;
}) =>
  Effect.gen(function* () {
    const head = yield* promised(() => commitOf(input.cwd, "HEAD"));
    if (head !== input.commit) {
      return { reason: `It worked on ${head ?? "no commit"}, not on ${input.commit}.` };
    }
    const files = yield* nightData.proof({ threadId: input.threadId, since: input.since });
    const wanted = {
      none: [],
      screenshot: ["screenshot"],
      recording: ["screenshot", "recording"],
    }[input.proof ?? "none"];
    const missing = wanted.filter((kind) => !files.some((file) => file.kind === kind)).join(" or ");
    return missing === "" ? { files } : { reason: `It saved no ${missing}.` };
  });

/**
 * Whether a finished turn of the prover left proof to go by: what its browser tools saved, not what
 * it says it did.
 */
export const judgeProof = (
  night: NightOf,
  input: {
    readonly key: string;
    readonly number: number;
    readonly commit: string;
    readonly since: number;
    readonly cwd: string;
    readonly threadId: string | undefined;
    readonly failed: string | undefined;
    readonly proved: (typeof Proved)["Type"] | undefined;
  },
) =>
  Effect.gen(function* () {
    const { proved, threadId } = input;
    const none = (reason: string) => ({ now: Date.now(), reason });
    const task = night.tasks[input.number - 1]!;
    if (proved === undefined || threadId === undefined) {
      return none(cut(input.failed ?? "The agent gave nothing.", 2_000));
    }
    const note = proved.note === undefined ? undefined : cut(proved.note);
    const held = note === undefined ? undefined : yield* keyIn(input.key, note);
    if (held !== undefined) return none(`Its note was withheld. ${held}`);
    if (proved.status === "blocked") return none(note ?? "It could not show the task working.");
    const saved = yield* savedProof({ ...input, threadId, proof: task.proof });
    if ("reason" in saved) return none(saved.reason!);
    return {
      now: Date.now(),
      proof: { threadId, files: saved.files, ...(note === undefined ? {} : { note }) },
    };
  });

/** With a `reason`, the task is not shown done. */
interface Proven {
  /** The thread that captured it. */
  readonly thread: Thread | undefined;
  readonly spent: number;
  readonly to: number | undefined;
  /** The look at the default branch, once there was a verdict. */
  readonly main?: typeof Looked.Type;
  readonly proof?: typeof Proof.Type;
  readonly reason?: string;
  readonly over?: string | undefined;
}

/**
 * Has the builder's model run the reviewed task and capture it, and the reviewer look at what was
 * saved, in the thread that read the change.
 */
export const proveTask = Effect.fnUntraced(function* (input: {
  readonly night: NightOf;
  readonly run: { readonly id: string };
  readonly number: number;
  /** The task and its round, which name the steps. */
  readonly turn: string;
  readonly commit: string;
  readonly nightEnd: number;
  readonly found: MainAt;
  /** The task's time used so far, and the review's thread and what it read of the worktree. */
  readonly spent: number;
  readonly reviewer: Thread;
  readonly dirt: string;
}) {
  const out = (proven: Proven) => proven;
  const { night, run, number, turn, commit, nightEnd } = input;
  const task = night.tasks[number - 1]!;
  const proving = yield* judgedTurn({
    night,
    who: night.builder,
    task: number,
    gate: `proof-gate-${turn}`,
    name: `proof-${turn}`,
    judgeName: `proved-${turn}`,
    nightEnd,
    spent: input.spent,
    answers: Proved,
    brief: proofBrief(task, commit),
    in: {
      title: `Overnight ${number} proof: ${task.title}`,
      branch: `overnight-proof/${night.date}-${turn}-${run.id.slice(0, 8)}`,
      baseRef: commit,
    },
    returns: Captured,
    judge: ({ answer, ...rest }) =>
      judgeProof(night, {
        ...rest,
        key: `${run.id}/proved-${turn}`,
        number,
        commit,
        proved: answer,
      }),
  });
  const cost = { thread: proving.thread, spent: proving.spent, to: proving.to };
  if ("at" in proving) {
    return out({ ...cost, reason: `No proof. ${proving.reason}`, over: proving.over });
  }
  const proof = proving.value.proof!;
  const shots = proof.files.filter((file) => file.kind === "screenshot");
  const looking = yield* judgedTurn({
    night,
    who: night.reviewer,
    task: number,
    gate: `judge-gate-${turn}`,
    name: `judge-${turn}`,
    judgeName: `ruled-${turn}`,
    nightEnd,
    spent: input.spent + proving.spent,
    answers: Review,
    brief: judgeBrief(
      commit,
      shots.map((file) => file.path),
    ),
    in: { thread: input.reviewer },
    returns: Reviewed,
    judge: ({ answer, failed }) =>
      judgeReview(night, {
        key: `${run.id}/ruled-${turn}`,
        number,
        commit,
        dirt: input.dirt,
        failed,
        review: answer,
      }),
  });
  const both = { ...cost, spent: proving.spent + looking.spent, to: looking.to ?? proving.to };
  const refused = "at" in looking ? `Proof not judged. ${looking.reason}` : "";
  if ("at" in looking && looking.at === "turn") {
    return out({ ...both, reason: refused, over: looking.over });
  }
  const main = yield* look(night, `main-proof-${turn}`, input.found);
  if ("at" in looking) return out({ ...both, main, reason: refused });
  const short = looking.value.findings.filter((finding) => finding.blocking);
  if (short.length === 0) return out({ ...both, main, proof });
  const reason = `The proof does not show it done.\n${cut(describeFindings(short), 2_000)}`;
  return out({ ...both, main, proof, reason });
});
