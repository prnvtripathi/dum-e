// Whether what an agent captured shows the task.
// oxlint-disable effecttsgo/global-date-in-effect, effecttsgo/global-date
// oxlint-disable effecttsgo/effect-fn-opportunity
import { commitOf } from "./git.ts";
import { keyIn, promised } from "./guards.ts";
import { cut } from "./prompts.ts";
import { type NightOf, Proved } from "./types.ts";

const { nightData } = Dume;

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
    const head = yield* promised(() => commitOf(input.cwd, "HEAD"));
    if (head !== input.commit) {
      return none(`What it ran was at ${head ?? "no commit"}, not at ${input.commit}.`);
    }
    const files = yield* nightData.proof({ threadId, since: input.since });
    const missing = (["screenshot", ...(task.proof === "recording" ? ["recording"] : [])] as const)
      .filter((kind) => !files.some((file) => file.kind === kind))
      .join(" or ");
    if (missing !== "") return none(`It saved no ${missing}.`);
    return {
      now: Date.now(),
      proof: { threadId, files, ...(note === undefined ? {} : { note }) },
    };
  });
