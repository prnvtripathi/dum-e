// What is asked before an agent gets a turn or any text is passed on.
// oxlint-disable effecttsgo/global-error-in-effect-catch, effecttsgo/effect-fn-opportunity
import { scratchRepo } from "./run.ts";
import { type NightOf, type Role } from "./types.ts";

const { agents, quota, secrets } = Dume;

export const promised = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (error) => error as Error });

type Guarded = Pick<NightOf, "limits" | "trial" | "began">;

export const quotaCheck = (night: Guarded, who: Role): ReturnType<typeof quota.check> => {
  const { session, longer, points } = night.limits;
  const start = night.began?.filter((each) => each.account === who.instanceId);
  return quota.check({
    ...who,
    session,
    longer,
    ...(points === undefined || start === undefined ? {} : { night: { points, start } }),
    allowUnmetered: night.trial,
  });
};

// Only the Replay agent passes `quota.check` with no limit windows: a real account without any is
// refused. That is how a trial knows it, and the one guard a trial gets past is `agents.check`.
export const agentCheck = Effect.fnUntraced(function* (night: Guarded, who: Role, cwd: string) {
  if (night.trial) {
    const room = yield* quotaCheck(night, who);
    if (room.ok && room.windows.length === 0) return { ok: true as const };
  }
  return yield* agents.check({ ...who, cwd });
});

/** The kind of key `text` holds, or why it could not be told. Undefined when it may be passed on. */
export const keyIn = (key: string, text: string) =>
  Effect.gen(function* () {
    const scratch = yield* promised(() => scratchRepo(key, text));
    const scan = yield* secrets
      .scan({ cwd: scratch.cwd, commit: "HEAD" })
      .pipe(Effect.ensuring(Effect.sync(scratch.remove)));
    if (scan.ok) return undefined;
    return "matches" in scan
      ? `It holds something that looks like a key: ${[...new Set(scan.matches.map((m) => m.type))].join(", ")}.`
      : scan.reason;
  });
