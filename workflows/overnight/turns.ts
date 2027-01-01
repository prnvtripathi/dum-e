// One turn of an agent: room for it, its usage limits, and a look at the default branch.
// oxlint-disable effecttsgo/global-date-in-effect, effecttsgo/global-date
// oxlint-disable effecttsgo/effect-fn-opportunity
import { type MainAt, mainAt, mainMoved } from "./combine.ts";
import { agentCheck, promised, quotaCheck } from "./guards.ts";
import { cut } from "./prompts.ts";
import { Looked, MINUTE, type NightOf, type Role } from "./types.ts";

const { step, sleep } = Dume;

/** Room for one turn of `who`: a limit that resets before the night ends is waited out. */
const roomFor = Effect.fnUntraced(function* (
  night: NightOf,
  who: Role,
  /** Said by the step, which is how the morning report knows the task it is on. */
  task: number,
  /** Names the steps, apart for each turn asked for. */
  name: string,
  /** The step this makes room for, which is how the report finds the task's thread. */
  turn: string,
  nightEnd: number,
  and: Effect.Effect<string | undefined, Error, never> | undefined,
) {
  for (let tries = 1; ; tries++) {
    const gate = yield* step(
      `${name}-${tries}`,
      {
        returns: Schema.Struct({
          task: Schema.optionalKey(Schema.Number),
          turn: Schema.optionalKey(Schema.String),
          now: Schema.Number,
          ok: Schema.Boolean,
          reason: Schema.optional(Schema.String),
          resetsAt: Schema.optional(Schema.String),
          /** How full the account's 5-hour window was, which the report draws. */
          account: Schema.optionalKey(Schema.String),
          session: Schema.optionalKey(Schema.Number),
          /** The builder's uncommitted files before a review. */
          dirt: Schema.optional(Schema.String),
        }),
      },
      Effect.gen(function* () {
        const room = yield* quotaCheck(night, who);
        if (!room.ok) {
          return {
            task,
            turn,
            now: Date.now(),
            ok: false,
            reason: room.reason,
            resetsAt: room.resetsAt,
          };
        }
        const window = room.windows.find((each) => each.kind === "session");
        const used =
          window === undefined ? {} : { account: who.instanceId, session: window.usedPercent };
        if (and === undefined) return { task, turn, now: Date.now(), ok: true, ...used };
        // A reviewer has had no turn here yet when Codex cannot say what it enforces.
        const allowed = yield* agentCheck(night, who, night.project);
        if (!allowed.ok && !("notCheckedYet" in allowed)) {
          return { task, turn, now: Date.now(), ok: false, reason: allowed.reason };
        }
        // Unreadable files park this task: failing the step would pause the whole night.
        return yield* and.pipe(
          Effect.match({
            onSuccess: (dirt) => ({ task, turn, now: Date.now(), ok: true, dirt, ...used }),
            onFailure: (error) => ({
              task,
              turn,
              now: Date.now(),
              ok: false,
              reason: cut(error.message, 2_000),
            }),
          }),
        );
      }),
    );
    if (gate.now >= nightEnd) {
      return { over: `The night's ${night.limits.nightHours} hours were over.` };
    }
    if (gate.ok) return { now: gate.now, dirt: gate.dirt ?? "" };
    const resetsAt = gate.resetsAt === undefined ? undefined : Date.parse(gate.resetsAt);
    if (resetsAt === undefined) return { parked: gate.reason ?? "No room for a turn." };
    if (resetsAt + 2 * MINUTE >= nightEnd || tries > 3) {
      return { over: gate.reason ?? "Out of quota." };
    }
    yield* sleep(`${name}-${tries}-wait`, Math.max(MINUTE, resetsAt + 2 * MINUTE - gate.now));
  }
});

/** How often one turn waits out a usage limit. */
const LIMIT_WAITS = 3;

export const GO_ON = "Continue where you left off.";

/** `answer` is there when none of `over`, `parked` and `timedOut` is. */
interface Taken<A> {
  readonly over?: string | undefined;
  readonly parked?: string | undefined;
  readonly timedOut?: boolean;
  readonly now?: number | undefined;
  readonly dirt?: string | undefined;
  readonly answer?: A;
  readonly thread: { readonly threadId: string } | undefined;
  /** What tries that ended on a usage limit took. */
  readonly earlier: number;
}

/**
 * One turn of `who`, once there is room for it. A usage limit is waited out here and not by the
 * step, so the night's caps are read again before the agent goes on.
 */
export const turnFor = <
  A extends {
    readonly outcome: string;
    readonly thread?: { readonly threadId: string } | undefined;
    readonly usageLimited?: boolean | undefined;
    readonly resetAt?: string | undefined;
  },
  E,
  R,
>(input: {
  readonly night: NightOf;
  readonly who: Role;
  readonly task: number;
  readonly gate: string;
  readonly name: string;
  readonly nightEnd: number;
  readonly and?: Effect.Effect<string | undefined, Error, never> | undefined;
  /** What the task has left, less what this turn's earlier tries took. */
  readonly turnMs: (now: number, spent: number) => number;
  readonly thread: { readonly threadId: string } | undefined;
  readonly ask: (
    step: string,
    thread: { readonly threadId: string } | undefined,
    timeout: number,
  ) => Effect.Effect<A, E, R>;
}) =>
  Effect.gen(function* () {
    const out = (taken: Taken<A>) => taken;
    let thread = input.thread;
    /** What tries that ended on a limit took. */
    let earlier = 0;
    for (let waits = 0; ; waits++) {
      const after = waits === 0 ? "" : `-after-${waits}`;
      const room = yield* roomFor(
        input.night,
        input.who,
        input.task,
        `${input.gate}${after}`,
        `${input.name}${after}`,
        input.nightEnd,
        input.and,
      );
      if (room.over !== undefined || room.parked !== undefined)
        return out({ over: room.over, parked: room.parked, thread, earlier });
      const timeout = input.turnMs(room.now!, earlier);
      if (timeout <= 0) return out({ timedOut: true, thread, earlier });
      const answer = yield* input.ask(`${input.name}${after}`, thread, timeout);
      thread = answer.thread ?? thread;
      const done = out({ now: room.now, dirt: room.dirt, answer, thread, earlier });
      if (answer.outcome === "done" || answer.usageLimited !== true) return done;
      const resetsAt = answer.resetAt === undefined ? Number.NaN : Date.parse(answer.resetAt);
      if (!(waits < LIMIT_WAITS && resetsAt + 2 * MINUTE < input.nightEnd) || !thread) return done;
      const limited = yield* step(
        `${input.name}${after}-limit`,
        { returns: Schema.Number },
        Effect.sync(() => Date.now()),
      );
      earlier += Math.max(0, limited - room.now!);
      yield* sleep(
        `${input.name}${after}-limit-wait`,
        Math.max(0, resetsAt + 2 * MINUTE - limited),
      );
    }
  });

/** Compares the default branch, here and on the remote, with where the night found it. */
export const look = (night: NightOf, name: string, found: MainAt) =>
  step(
    name,
    { returns: Looked },
    promised(async () => {
      const now = await mainAt(night.project, night.remote, found.branch);
      return { moved: mainMoved(found, now, night.remote), read: now.remote !== undefined };
    }),
  );
