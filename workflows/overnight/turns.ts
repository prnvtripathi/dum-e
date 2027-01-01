// One turn of an agent: room for it, its usage limits, and a look at the default branch.
// oxlint-disable effecttsgo/global-date-in-effect, effecttsgo/global-date
// oxlint-disable effecttsgo/effect-fn-opportunity
import { type MainAt, mainAt, mainMoved } from "./combine.ts";
import { worktreeOf } from "./git.ts";
import { agentCheck, promised, quotaCheck } from "./guards.ts";
import { cut } from "./prompts.ts";
import { Looked, MINUTE, type NightOf, type Role } from "./types.ts";

const { agent, nightData, secrets, step, sleep } = Dume;

/** Without room there is a reason, and `over` when no later turn will have any either. */
type Room =
  | { readonly now: number; readonly dirt: string }
  | { readonly reason: string; readonly over: string | undefined };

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
  const out = (room: Room) => room;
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
      const over = `The night's ${night.limits.nightHours} hours were over.`;
      return out({ reason: over, over });
    }
    if (gate.ok) return out({ now: gate.now, dirt: gate.dirt ?? "" });
    const resetsAt = gate.resetsAt === undefined ? undefined : Date.parse(gate.resetsAt);
    if (resetsAt === undefined) {
      return out({ reason: gate.reason ?? "No room for a turn.", over: undefined });
    }
    if (resetsAt + 2 * MINUTE >= nightEnd || tries > 3) {
      const over = gate.reason ?? "Out of quota.";
      return out({ reason: over, over });
    }
    yield* sleep(`${name}-${tries}-wait`, Math.max(MINUTE, resetsAt + 2 * MINUTE - gate.now));
  }
});

/** How often one turn waits out a usage limit. */
const LIMIT_WAITS = 3;

const GO_ON = "Continue where you left off.";

export interface Thread {
  readonly threadId: string;
}

/** What an agent is asked, and where. */
interface Asked<T, I> {
  readonly night: NightOf;
  readonly who: Role;
  readonly task: number;
  /** Names the steps that wait for room, and the agent's own. */
  readonly gate: string;
  readonly name: string;
  readonly nightEnd: number;
  /** The task's time used before this turn. */
  readonly spent: number;
  /** Read before the turn, once the agent may have it. */
  readonly and?: Effect.Effect<string | undefined, Error, never> | undefined;
  /** What the agent must answer with. */
  readonly answers: Schema.Codec<T, I>;
  readonly brief: string;
  /** A fresh worktree and thread, or a thread to go on in. */
  readonly in:
    | { readonly title: string; readonly branch: string; readonly baseRef: string }
    | { readonly thread: Thread };
}

/**
 * One turn of `who`, once there is room for it. A usage limit is waited out here and not by the
 * step, so the night's caps are read again before the agent goes on.
 */
export const turnFor = <T, I>(input: Asked<T, I>) =>
  Effect.gen(function* () {
    const { night, who, nightEnd } = input;
    const { limits } = night;
    const place = input.in;
    let thread: Thread | undefined = "thread" in place ? place.thread : undefined;
    /** What tries that ended on a limit took. */
    let earlier = 0;
    for (let waits = 0; ; waits++) {
      const after = waits === 0 ? "" : `-after-${waits}`;
      const name = `${input.name}${after}`;
      const room = yield* roomFor(
        night,
        who,
        input.task,
        `${input.gate}${after}`,
        name,
        nightEnd,
        input.and,
      );
      if (!("now" in room)) return { ...room, thread, earlier };
      const timeout =
        Math.min(
          limits.turnMinutes * MINUTE,
          limits.taskMinutes * MINUTE - input.spent,
          nightEnd - room.now,
        ) - earlier;
      if (timeout <= 0) {
        const reason = `The task's ${limits.taskMinutes} minutes were used up.`;
        return { reason, over: undefined, thread, earlier };
      }
      const answer = yield* agent.try<T, I>(name, {
        returns: input.answers,
        timeout,
        deadline: nightEnd,
        limitWaits: 0,
        // A thread that has its brief only stopped for a usage limit.
        ...(thread === undefined && !("thread" in place)
          ? {
              brief: input.brief,
              model: who,
              project: night.project,
              title: place.title,
              workspace: {
                type: "worktree" as const,
                baseRef: place.baseRef,
                branch: place.branch,
              },
              runtimeMode: "auto" as const,
            }
          : { brief: waits === 0 ? input.brief : GO_ON, thread: thread! }),
      });
      thread = answer.thread ?? thread;
      const done = { now: room.now, dirt: room.dirt, answer, thread, earlier };
      if (answer.outcome === "done" || answer.usageLimited !== true) return done;
      const resetsAt = answer.resetAt === undefined ? Number.NaN : Date.parse(answer.resetAt);
      if (!(waits < LIMIT_WAITS && resetsAt + 2 * MINUTE < nightEnd) || !thread) return done;
      const limited = yield* step(
        `${name}-limit`,
        { returns: Schema.Number },
        Effect.sync(() => Date.now()),
      );
      earlier += Math.max(0, limited - room.now);
      yield* sleep(`${name}-limit-wait`, Math.max(0, resetsAt + 2 * MINUTE - limited));
    }
  });

/** What a stage cost, whether or not it came to anything. */
interface Cost {
  readonly thread: Thread | undefined;
  /** Milliseconds to add to the task's. */
  readonly spent: number;
  readonly from?: number | undefined;
  readonly to?: number | undefined;
  /** What `and` read before the turn. */
  readonly dirt?: string | undefined;
}

type Judged<J> = Cost &
  (
    | { readonly value: J }
    /** `at`: no turn was taken, or one was and it is not accepted. */
    | {
        readonly at: "turn" | "judge";
        readonly reason: string;
        readonly over?: string | undefined;
      }
  );

/** The services one of Dum-E's functions needs, which have no names here. */
type Needs<F extends (...input: never) => unknown> =
  ReturnType<F> extends Effect.Effect<infer _A, infer _E, infer R> ? R : never;

/** A turn and what is made of it, which counts only once the agent's deny list is confirmed. */
export const judgedTurn = <
  T,
  I,
  J extends { readonly now: number; readonly reason?: string | undefined },
  K,
>(
  input: Asked<T, I> & {
    readonly judgeName: string;
    readonly returns: Schema.Codec<J, K>;
    readonly judge: (turn: {
      readonly answer: T | undefined;
      readonly failed: string | undefined;
      readonly cwd: string;
      readonly since: number;
      readonly threadId: string | undefined;
      readonly dirt: string;
    }) => Effect.Effect<J, Error, Needs<typeof secrets.scan> | Needs<typeof nightData.proof>>;
  },
) =>
  Effect.gen(function* () {
    const out = (judged: Judged<J>) => judged;
    const { night, who } = input;
    const place = input.in;
    const taken = yield* turnFor(input);
    const { thread, earlier } = taken;
    if (!("answer" in taken)) {
      return out({ at: "turn", reason: taken.reason, over: taken.over, thread, spent: earlier });
    }
    const { now: since, dirt, answer } = taken;
    const judging = yield* step.try(
      input.judgeName,
      { returns: input.returns },
      Effect.gen(function* () {
        const own =
          "branch" in place
            ? yield* promised(() => worktreeOf(night.project, place.branch))
            : undefined;
        const cwd = own ?? night.project;
        // First, since it may have to put a branch back, whatever the deny list says.
        const value = yield* input.judge({
          answer: answer.outcome === "done" ? answer.value : undefined,
          failed: answer.outcome === "failed" ? answer.reason : undefined,
          cwd,
          since,
          threadId: thread?.threadId,
          dirt,
        });
        if (value.reason !== undefined) return value;
        const allowed = yield* agentCheck(night, who, cwd);
        return allowed.ok ? value : { ...value, reason: allowed.reason };
      }),
    );
    if (judging.outcome === "failed") {
      return out({ at: "judge", reason: judging.reason, thread, spent: earlier, dirt });
    }
    const { value } = judging;
    const cost = {
      thread,
      spent: earlier + Math.max(0, value.now - since),
      from: since,
      to: value.now,
      dirt,
    };
    return out(
      value.reason === undefined
        ? { ...cost, value }
        : { ...cost, at: "judge", reason: value.reason },
    );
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
