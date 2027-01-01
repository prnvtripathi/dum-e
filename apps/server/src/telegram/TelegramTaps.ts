// The buttons and replies that start or steer work. The service says who sent them and how
// replies leave; this says what they do.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Semaphore from "effect/Semaphore";
import type * as SqlError from "effect/sql/SqlError";

import type * as TelegramStarts from "./TelegramStarts.ts";
import type * as TelegramStore from "./TelegramStore.ts";
import * as TelegramProof from "./TelegramProof.ts";
import * as TelegramThreads from "./TelegramThreads.ts";
import type * as TelegramApi from "./TelegramApi.ts";

const START_LABELS = {
  start: "Start now",
  plan: "Plan first",
  tonight: "Tonight",
  cancel: "Cancel",
} as const;
const LABELS = {
  ...START_LABELS,
  ...TelegramThreads.THREAD_LABELS,
  "night-proof": TelegramProof.PROOF_LABEL,
};

type Action = keyof typeof LABELS;
const isAction = (action: string): action is Action => Object.hasOwn(LABELS, action);
const isStartAction = (action: Action): action is keyof typeof START_LABELS =>
  Object.hasOwn(START_LABELS, action);

const FAILED = "That did not go through. Check the app.";

interface Outcome {
  readonly text: string;
  readonly buttons?: ReadonlyArray<TelegramThreads.ThreadButton> | undefined;
  readonly photos?: ReadonlyArray<TelegramProof.CaptionedPhoto> | undefined;
  /** The short answer to the tap. */
  readonly ack: string;
  /** Ends the tapped message's buttons. */
  readonly done: boolean;
}

export interface Sender {
  readonly connectionId: string;
  readonly userId: number;
}

export interface TapTransport {
  readonly randomId: Effect.Effect<string>;
  /** Ten a minute. */
  readonly allowed: Effect.Effect<boolean>;
  readonly looking: Semaphore.Semaphore;
  readonly addButtons: (
    buttons: ReadonlyArray<TelegramThreads.ThreadButton>,
  ) => Effect.Effect<ReadonlyArray<TelegramApi.TelegramButton>, SqlError.SqlError>;
  readonly send: (
    sender: Sender,
    text: string,
    buttons?: ReadonlyArray<TelegramApi.TelegramButton>,
  ) => Effect.Effect<unknown>;
  readonly sendPhoto: (
    sender: Sender,
    photo: TelegramProof.CaptionedPhoto,
  ) => Effect.Effect<unknown>;
  /** Runs once the server takes commands, as Telegram, and only if still paired. */
  readonly run: <A, E>(
    effect: Effect.Effect<A, E>,
    sender: Sender,
    failed: A,
  ) => Effect.Effect<Option.Option<A>>;
}

export const make = (
  starts: ReturnType<typeof TelegramStarts.make>,
  threads: ReturnType<typeof TelegramThreads.make>,
  proof: ReturnType<typeof TelegramProof.make>,
  store: Effect.Success<typeof TelegramStore.makeStore>,
  transport: TapTransport,
) => {
  const reply = Effect.fnUntraced(function* (
    sender: Sender,
    text: string,
    buttons: ReadonlyArray<TelegramThreads.ThreadButton> | undefined,
  ) {
    yield* transport.send(
      sender,
      text,
      buttons === undefined ? undefined : yield* transport.addButtons(buttons),
    );
  });

  /** `project: what to do`. Only shows what would start. */
  const propose = Effect.fnUntraced(function* (
    input: { readonly name: string; readonly prompt: string; readonly old: boolean },
    sender: Sender,
  ) {
    const startId = yield* transport.randomId;
    const proposed = yield* transport.run<
      { text: string; startId?: string; canPlan?: boolean; canSave?: boolean },
      unknown
    >(starts.propose({ startId, ...input }), sender, { text: FAILED });
    if (Option.isNone(proposed)) return;
    const { text, startId: saved, canPlan, canSave } = proposed.value;
    const actions: ReadonlyArray<keyof typeof START_LABELS> = [
      "start",
      ...(canPlan ? (["plan"] as const) : []),
      ...(canSave ? (["tonight"] as const) : []),
      "cancel",
    ];
    yield* reply(
      sender,
      text,
      saved === undefined
        ? undefined
        : actions.map((action) => ({ text: LABELS[action], action, value: saved })),
    );
  });

  /** A reply to a message about a thread, which is not the answer to a question. */
  const instruct = Effect.fnUntraced(function* (
    input: Parameters<ReturnType<typeof TelegramThreads.make>["instruct"]>[0],
    sender: Sender,
  ) {
    const result = yield* transport.run(
      transport.looking.withPermit(threads.instruct(input)),
      sender,
      { text: FAILED },
    );
    if (Option.isSome(result)) yield* reply(sender, result.value.text, result.value.buttons);
  });

  const perform = (action: Action, value: string, groupId: string) => {
    if (action === "night-proof") {
      return proof.show(value).pipe(
        Effect.map(({ text, photos, sent }): Outcome => ({
          text,
          photos,
          ack: sent ? "Sending" : "Nothing sent",
          done: sent,
        })),
      );
    }
    if (!isStartAction(action)) {
      return threads
        .tap(action, value, `telegram:thread:${groupId}`)
        .pipe(Effect.map((result): Outcome => ({ ...result, ack: "Done", done: true })));
    }
    const started =
      action === "cancel"
        ? starts.cancel(value)
        : action === "tonight"
          ? starts.tonight(value)
          : starts.confirm(value, action === "plan" ? "plan" : "default");
    return started.pipe(
      Effect.map((result): Outcome => ({
        text: result.text,
        done: result.done,
        ack: result.started ? "Started" : "Nothing started",
      })),
    );
  };

  /** False when the button is not one of these. */
  const tap = Effect.fnUntraced(function* (
    button: { readonly action: string; readonly value: string | null; readonly groupId: string },
    stale: boolean,
    sender: Sender,
    answer: (text: string) => Effect.Effect<void>,
  ) {
    const { action, value, groupId } = button;
    if (!isAction(action) || value === null) return false;
    if (!(yield* transport.allowed)) {
      yield* answer("Too many requests. Wait a minute.");
      return true;
    }
    if (stale && action !== "cancel" && action !== "thread-drop") {
      yield* store.endButtons(groupId);
      yield* reply(sender, "That tap is old. Tap again.", [
        { text: LABELS[action], action, value },
      ]);
      yield* answer("That tap is old. Tap again.");
      return true;
    }
    const result = yield* transport.run(
      // Not during a look, which would take a thread not made yet for a deleted one.
      transport.looking.withPermit(perform(action, value, groupId)),
      sender,
      { text: FAILED, ack: "Failed", done: false },
    );
    if (Option.isNone(result)) return true;
    yield* reply(sender, result.value.text, result.value.buttons);
    yield* Effect.forEach(
      result.value.photos ?? [],
      (photo) => transport.sendPhoto(sender, photo),
      { discard: true },
    );
    yield* answer(result.value.ack);
    // Only after the action: a crash before this finds the button still there.
    if (result.value.done) yield* store.endButtons(groupId);
    return true;
  });

  return { propose, instruct, tap };
};
