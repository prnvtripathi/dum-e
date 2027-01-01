// Pairing, polling, alerts and what Telegram can ask for: the commands in `Action` and the answers
// in `Answer`. Anything in neither cannot be done from there.
import {
  type TelegramAccount,
  TelegramError,
  type TelegramPairResult,
  type TelegramSettingsInput,
  type TelegramState,
} from "@dume/contracts/telegram";
import { makeDrainableWorker } from "@dume/shared/DrainableWorker";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as FiberHandle from "effect/FiberHandle";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { DecisionActor } from "../decisionLog/DecisionActor.ts";
import { removeSecrets, shorten } from "../decisionLog/redact.ts";
import * as ServerActivation from "../serverActivation.ts";
import type * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as TelegramAlerts from "./TelegramAlerts.ts";
import * as TelegramApi from "./TelegramApi.ts";
import * as TelegramProof from "./TelegramProof.ts";
import * as TelegramStarts from "./TelegramStarts.ts";
import * as TelegramStore from "./TelegramStore.ts";
import * as TelegramTaps from "./TelegramTaps.ts";
import type { Sender } from "./TelegramTaps.ts";
import * as TelegramThreads from "./TelegramThreads.ts";
import { TelegramThreadWorld } from "./TelegramThreadWorld.ts";
import { TelegramWorld } from "./TelegramWorld.ts";

const PAIRING_LASTS = Duration.minutes(5);
const PAIRING_ATTEMPTS = 5;
const OLD_AFTER_MS = Duration.toMillis(Duration.minutes(5));
const BUTTON_LASTS = Duration.hours(12);
const ACTIONS_PER_MINUTE = 10;
const TEST_EVERY_MS = 10_000;
const LONG_POLL_SECONDS = 30;
const POLL_LIMIT = 100;
const MAX_BACKOFF_MS = 60_000;
const MESSAGE_MAX = 3_500;
const SEND_ATTEMPTS = 3;
// Quiet hours ending and a client going idle raise no event, so alerts are also looked for.
const LOOK_EVERY = Duration.seconds(30);
// Lets alerts that arrive together leave as one message.
const GATHER = Duration.seconds(3);
// A send Telegram refuses for good is tried again after this, doubling up to the longest.
const REFUSED_WAIT = Duration.toMillis(Duration.minutes(1));
const REFUSED_LONGEST = Duration.toMillis(Duration.hours(1));
const HELP =
  "Send /status to see what is running, /stop to stop everything, or a task as “project: what to do”.";
// A made-up token from BotFather's shape. It goes into a request path, so nothing else passes.
const TOKEN_SHAPE = /^\d{3,20}:[A-Za-z0-9_-]{20,128}$/;

/** What the server does for a command. Each returns the reply. */
export class TelegramActions extends Context.Service<
  TelegramActions,
  {
    /** Waits until the server takes commands, then runs. */
    readonly whenReady: <A, E>(
      effect: Effect.Effect<A, E>,
    ) => Effect.Effect<A, E | ServerRuntimeStartup.ServerRuntimeStartupError>;
    /** `alongside` is saved together with the stop. */
    readonly stopEverything: (
      alongside: Effect.Effect<void, SqlError.SqlError>,
    ) => Effect.Effect<string, TelegramError>;
    readonly status: Effect.Effect<string, TelegramError>;
  }
>()("dume/telegram/TelegramService/TelegramActions") {}

const Action = Schema.Literals(["stop", "status"]);
type Action = typeof Action.Type;
const decodeAction = Schema.decodeUnknownOption(Action);

const Answer = Schema.Literals([
  "accept",
  "decline",
  "option",
  "toggle",
  "done",
  "skip",
  "send-reply",
]);
const decodeAnswer = Schema.decodeUnknownOption(Answer);

const CONFIRM: Record<typeof Answer.Type, string> = {
  accept: "Allow once",
  decline: "Deny",
  option: "Send the answer",
  toggle: "Choose",
  done: "Send the answer",
  skip: "Skip",
  "send-reply": "Send the reply",
};

const ASK: Record<Action, { readonly question: string; readonly button: string }> = {
  stop: {
    question: "That /stop is more than 5 minutes old. Stop everything now?",
    button: "Stop everything",
  },
  status: { question: "That /status is more than 5 minutes old. Show it now?", button: "Show" },
};

const From = Schema.Struct({
  id: Schema.Int,
  is_bot: Schema.Boolean,
  first_name: Schema.optionalKey(Schema.String),
  last_name: Schema.optionalKey(Schema.String),
  username: Schema.optionalKey(Schema.String),
});
const Chat = Schema.Struct({ id: Schema.Int, type: Schema.String });
const Message = Schema.Struct({
  date: Schema.Int,
  from: From,
  chat: Chat,
  text: Schema.optionalKey(Schema.String),
  reply_to_message: Schema.optionalKey(Schema.Struct({ message_id: Schema.Int })),
  forward_origin: Schema.optionalKey(Schema.Unknown),
  forward_date: Schema.optionalKey(Schema.Unknown),
});
const CallbackQuery = Schema.Struct({
  id: Schema.String,
  from: From,
  data: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.Struct({ chat: Chat })),
});
const decodeMessage = Schema.decodeUnknownOption(Message);
const decodeCallback = Schema.decodeUnknownOption(CallbackQuery);
/** Only what is acted on, which is also all that is kept of it. */
const Incoming = Schema.Struct({
  message: Schema.optionalKey(Message),
  callback_query: Schema.optionalKey(CallbackQuery),
});
type Incoming = typeof Incoming.Type;
const IncomingJson = Schema.fromJsonString(Incoming);
const encodeIncoming = Schema.encodeEffect(IncomingJson);
const decodeIncoming = Schema.decodeUnknownEffect(IncomingJson);
const isTelegramError = Schema.is(TelegramError);
const isApiError = Schema.is(TelegramApi.TelegramApiError);

/** The one account, in its private chat with the bot, and not a bot itself. */
const isPrivateSender = (from: typeof From.Type, chat: typeof Chat.Type) =>
  !from.is_bot && chat.type === "private" && chat.id === from.id;

const isForwarded = (message: typeof Message.Type) =>
  message.forward_origin !== undefined || message.forward_date !== undefined;

const isFromAccount = ({ message, callback_query: tap }: Incoming, userId: number) =>
  message === undefined
    ? tap?.message !== undefined &&
      tap.from.id === userId &&
      isPrivateSender(tap.from, tap.message.chat)
    : !isForwarded(message) &&
      message.from.id === userId &&
      isPrivateSender(message.from, message.chat);

const accountName = (from: typeof From.Type) => {
  const name = [from.first_name, from.last_name].filter(Boolean).join(" ");
  const full = from.username === undefined ? name : `${name} (@${from.username})`.trim();
  // No control or direction-changing characters in what the app asks you to confirm.
  return shorten(full.replace(/[\p{Cc}\p{Cf}]/gu, "").trim(), 80).text;
};

export interface TelegramOptions {
  /** Telegram allows one message a second. */
  readonly sendInterval?: Duration.Duration;
  readonly retryBase?: Duration.Duration;
  readonly lookEvery?: Duration.Duration;
  readonly gather?: Duration.Duration;
}

interface Pairing {
  readonly connectionId: string;
  /** Null once a candidate used the code. */
  readonly codeHash: string | null;
  readonly expiresAt: number;
  readonly failures: number;
  readonly candidate: TelegramAccount | null;
}

interface Outgoing {
  readonly connectionId: string;
  readonly chatId: number;
  readonly text: string;
  readonly buttons?: ReadonlyArray<TelegramApi.TelegramButton> | undefined;
  readonly silent?: boolean | undefined;
  /** Replaces this message and its buttons. */
  readonly editMessageId?: number | undefined;
  /** Sent with `text` as its caption. */
  readonly photo?: TelegramProof.Photo | undefined;
  /** The alerts this message tells of. */
  readonly alertKeys?: ReadonlyArray<string> | undefined;
}

export class TelegramService extends Context.Service<
  TelegramService,
  {
    readonly changes: Stream.Stream<TelegramState>;
    readonly connect: (token: string) => Effect.Effect<TelegramState, TelegramError>;
    readonly disconnect: Effect.Effect<TelegramState, TelegramError>;
    readonly pair: Effect.Effect<TelegramPairResult, TelegramError>;
    readonly confirm: (userId: number) => Effect.Effect<TelegramState, TelegramError>;
    readonly cancelPairing: Effect.Effect<TelegramState, TelegramError>;
    readonly reconnect: Effect.Effect<TelegramState, TelegramError>;
    readonly updateSettings: (
      input: TelegramSettingsInput,
    ) => Effect.Effect<TelegramState, TelegramError>;
    /** Sends one message now, whatever the hour, and fails with why it did not arrive. */
    readonly sendTest: Effect.Effect<TelegramState, TelegramError>;
    /** Looks for alerts now, and resolves once they were sent or dropped. */
    readonly look: Effect.Effect<void>;
    /** Resolves once queued actions ran and every queued reply was sent or dropped. */
    readonly drain: Effect.Effect<void>;
  }
>()("dume/telegram/TelegramService") {}

const fail = (message: string) => new TelegramError({ message });

export const make = Effect.fnUntraced(function* (options: TelegramOptions = {}) {
  const api = yield* TelegramApi.TelegramApi;
  const actions = yield* TelegramActions;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const activation = yield* ServerActivation.ServerActivation;
  const world = yield* TelegramWorld;
  const threadWorld = yield* TelegramThreadWorld;
  const store = yield* TelegramStore.makeStore;
  const sql = yield* SqlClient.SqlClient;
  const forget = TelegramStore.forgetConnection.pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
  );
  const sendInterval = options.sendInterval ?? Duration.seconds(1);
  const retryBase = options.retryBase ?? Duration.seconds(1);

  /** One change to the connection at a time. */
  const turn = yield* Semaphore.make(1);
  const poller = yield* FiberHandle.make<void>();
  const expiry = yield* FiberHandle.make<void>();
  const watcher = yield* FiberHandle.make<void>();
  /** Holds one: any number of reasons to look are one look. */
  const wanted = yield* Queue.sliding<void>(1);
  const looking = yield* Semaphore.make(1);
  let pairing: Pairing | null = null;
  let recentActions: Array<number> = [];
  let testedAt = Number.NEGATIVE_INFINITY;
  /** Set while Telegram refuses sends for good: the bot is blocked, or the chat is gone. */
  let refused: { readonly wait: number; readonly until: number } | null = null;

  const randomId = random.randomBytes(16).pipe(
    Effect.map((bytes) => Buffer.from(bytes).toString("base64url")),
    Effect.orDie,
  );
  const hash = (value: string) =>
    digest.digest(Digest.sha256, new TextEncoder().encode(value)).pipe(
      Effect.map((bytes) => Buffer.from(bytes).toString("base64url")),
      Effect.orDie,
    );
  const nowMs = Effect.map(DateTime.now, DateTime.toEpochMillis);
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

  const readToken = secrets
    .get(TelegramStore.TELEGRAM_TOKEN_SECRET)
    .pipe(
      Effect.map(Option.map((bytes) => new TextDecoder().decode(bytes))),
      Effect.map(Option.getOrUndefined),
    );

  const snapshot = Effect.gen(function* () {
    const row = yield* store.read;
    const now = yield* nowMs;
    const current =
      pairing !== null && pairing.connectionId === row?.connectionId && pairing.expiresAt > now
        ? pairing
        : null;
    return {
      settings: yield* store.settings,
      connection:
        row === undefined
          ? null
          : {
              botUsername: row.botUsername,
              account:
                row.userId === null ? null : { userId: row.userId, name: row.userName ?? "" },
              paused: row.paused,
            },
      pairing:
        current === null
          ? null
          : { expiresAt: isoAt(current.expiresAt), candidate: current.candidate },
    } satisfies TelegramState;
  }).pipe(Effect.orDie);

  const state = yield* SubscriptionRef.make<TelegramState>(yield* snapshot);
  const publish = snapshot.pipe(Effect.tap((next) => SubscriptionRef.set(state, next)));

  /** The connection as it is right now, if it is still this one and this account's. */
  const stillPaired = (connectionId: string, userId: number) =>
    store.read.pipe(
      Effect.map((row) => row?.connectionId === connectionId && row.userId === userId),
      Effect.orDie,
    );

  const sender = yield* makeDrainableWorker((outgoing: Outgoing) =>
    Effect.gen(function* () {
      const keys = outgoing.alertKeys ?? [];
      // Not delivered for certain, so a later look may send it again.
      const unsent = Effect.forEach(keys, store.dropAlert, { discard: true });
      for (let attempt = 1; attempt <= SEND_ATTEMPTS; attempt += 1) {
        if (!(yield* stillPaired(outgoing.connectionId, outgoing.chatId))) return yield* unsent;
        const token = yield* readToken;
        if (token === undefined) return yield* unsent;
        const sent = yield* Effect.result(
          outgoing.photo !== undefined
            ? api.sendPhoto(token, {
                chatId: outgoing.chatId,
                bytes: outgoing.photo.bytes,
                type: outgoing.photo.type,
                caption: outgoing.text,
              })
            : outgoing.editMessageId === undefined
              ? api.sendMessage(token, {
                  chatId: outgoing.chatId,
                  text: outgoing.text,
                  buttons: outgoing.buttons,
                  silent: outgoing.silent,
                })
              : api
                  .editMessageText(token, {
                    chatId: outgoing.chatId,
                    messageId: outgoing.editMessageId,
                    text: outgoing.text,
                    buttons: outgoing.buttons,
                  })
                  .pipe(Effect.as(undefined)),
        );
        yield* Effect.sleep(sendInterval);
        if (Result.isSuccess(sent)) {
          refused = null;
          const messageId = sent.success?.message_id;
          if (messageId !== undefined) {
            yield* Effect.forEach(keys, (key) => store.alertSent(key, messageId), {
              discard: true,
            });
          }
          return;
        }
        const wait = sent.failure.retryAfterSeconds;
        if (wait === null || attempt === SEND_ATTEMPTS) {
          const { code } = sent.failure;
          if (outgoing.photo !== undefined) {
            yield* Effect.logWarning(sent.failure.message);
            // About this picture, not about the chat, so alerts go on.
            const text = `A screenshot could not be sent: ${outgoing.text}. Open the app.`;
            return yield* send({ ...outgoing, text, photo: undefined });
          }
          if (outgoing.editMessageId === undefined && (code === 400 || code === 403)) {
            const now = yield* nowMs;
            // Said once, however long it lasts.
            if (refused === null) yield* Effect.logWarning(sent.failure.message);
            if (refused === null || refused.until <= now) {
              const next = Math.min((refused?.wait ?? REFUSED_WAIT / 2) * 2, REFUSED_LONGEST);
              refused = { wait: next, until: now + next };
            }
          } else {
            yield* Effect.logWarning(sent.failure.message);
          }
          // With no answer in time it may have arrived, and an alert is sent once.
          yield* sent.failure.timedOut
            ? Effect.forEach(keys, store.alertMaybeSent, { discard: true })
            : unsent;
          return;
        }
        yield* Effect.sleep(Duration.seconds(wait));
      }
    }).pipe(Effect.catchCause((cause) => Effect.logError("Could not send to Telegram", cause))),
  );

  /** Every message leaves through here: secrets removed, then cut. */
  const send = (outgoing: Outgoing): Effect.Effect<void> => {
    const clean = shorten(removeSecrets(outgoing.text), MESSAGE_MAX);
    return sender.enqueue({
      ...outgoing,
      text: clean.shortened ? `${clean.text}\nRead the rest in the app.` : clean.text,
    });
  };

  /** A message's buttons end together, 12 hours from now. */
  const addButtons = Effect.fnUntraced(function* (
    buttons: NonNullable<TelegramAlerts.AlertMessage["buttons"]>,
    alertKey: string | undefined,
  ) {
    const groupId = yield* randomId;
    const now = yield* nowMs;
    return yield* Effect.forEach(buttons, (button) =>
      Effect.gen(function* () {
        const buttonId = yield* randomId;
        yield* store.addButton({
          buttonId,
          groupId,
          action: button.action,
          alertKey,
          value: button.value,
          now: isoAt(now),
          expiresAt: isoAt(now + Duration.toMillis(BUTTON_LASTS)),
        });
        return { text: button.text, data: buttonId };
      }),
    );
  });

  /** To the paired account, whoever it is by now. */
  const toPaired = (message: (connectionId: string, chatId: number) => Effect.Effect<void>) =>
    store.read.pipe(
      Effect.orDie,
      Effect.flatMap((row) =>
        row === undefined || row.userId === null
          ? Effect.void
          : message(row.connectionId, row.userId),
      ),
    );

  const starts = TelegramStarts.make(world, store);
  const threads = TelegramThreads.make(world, threadWorld, store);

  const alerts = TelegramAlerts.make(world, threadWorld, threads, store, {
    deliver: (message, alertKeys) =>
      toPaired((connectionId, chatId) =>
        addButtons(message.buttons ?? [], alertKeys[0]).pipe(
          Effect.orDie,
          Effect.flatMap((buttons) =>
            send({
              connectionId,
              chatId,
              text: message.text,
              silent: message.silent,
              alertKeys,
              buttons: buttons.length === 0 ? undefined : buttons,
            }),
          ),
        ),
      ),
    edit: (editMessageId, text, tapped) =>
      toPaired((connectionId, chatId) =>
        Effect.gen(function* () {
          const saved = tapped === undefined ? [] : yield* store.alertButtons(tapped.alertKey);
          // The same buttons, so a tap made before this arrives still counts.
          const buttons = tapped?.buttons?.flatMap(({ text, action, value }) => {
            const button = saved.find(
              (candidate) => candidate.action === action && candidate.value === (value ?? null),
            );
            return button === undefined ? [] : [{ text, data: button.buttonId }];
          });
          yield* send({ connectionId, chatId, text, editMessageId, buttons });
        }).pipe(Effect.orDie),
      ),
  });

  const isListening = Effect.gen(function* () {
    const row = yield* store.read;
    return row !== undefined && row.userId !== null && row.paused === null;
  });

  const lookNow = looking.withPermit(
    Effect.gen(function* () {
      if (refused !== null && refused.until > (yield* nowMs)) return;
      if (yield* isListening) yield* alerts.look;
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logError("Could not look for Telegram alerts", cause),
      ),
    ),
  );

  const watch = Effect.gen(function* () {
    if (activation !== undefined) yield* activation;
    const events = yield* world.milestones;
    yield* Stream.runForEach(events, (event) => {
      alerts.noteMilestone(event);
      return Queue.offer(wanted, undefined);
    }).pipe(Effect.forkScoped);
    yield* Queue.offer(wanted, undefined).pipe(
      Effect.andThen(Effect.sleep(options.lookEvery ?? LOOK_EVERY)),
      Effect.forever,
      Effect.forkScoped,
    );
    while (true) {
      yield* Queue.take(wanted);
      yield* Effect.sleep(options.gather ?? GATHER);
      yield* lookNow;
    }
  }).pipe(Effect.scoped);

  /** Watches only with a paired account and an allowed project; otherwise does nothing at all. */
  const refreshWatch = Effect.gen(function* () {
    const settings = yield* store.settings;
    if (!(yield* isListening) || settings.allowedProjectIds.length === 0) {
      return yield* FiberHandle.clear(watcher);
    }
    yield* FiberHandle.run(watcher, ServerActivation.withoutParentSpan(watch), {
      onlyIfMissing: true,
    });
    yield* Queue.offer(wanted, undefined);
  });

  /** Ten a minute. `/stop` is never counted or refused. */
  const allowed = Effect.map(nowMs, (now) => {
    recentActions = recentActions.filter((at) => at > now - 60_000);
    if (recentActions.length >= ACTIONS_PER_MINUTE) return false;
    recentActions.push(now);
    return true;
  });

  /** Runs what Telegram asked for, once the server takes commands and if still paired. */
  const runChecked = <A, E>(effect: Effect.Effect<A, E>, from: Sender, failed: A) =>
    actions
      .whenReady(
        // Read again here: a disconnect may have happened while this waited.
        Effect.flatMap(stillPaired(from.connectionId, from.userId), (paired) =>
          paired ? Effect.asSome(effect) : Effect.succeedNone,
        ),
      )
      .pipe(
        Effect.provideService(DecisionActor, { kind: "rule", name: "Telegram" }),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logError("A Telegram command failed", cause).pipe(
                Effect.as(Option.some(failed)),
              ),
        ),
      );

  const say = (to: Sender, text: string, buttons?: ReadonlyArray<TelegramApi.TelegramButton>) =>
    send({ connectionId: to.connectionId, chatId: to.userId, text, buttons });

  const runAction = Effect.fnUntraced(function* (action: Action, from: Sender, updateId: number) {
    const reply = yield* runChecked(
      action === "stop"
        ? // Saved as one: were it heard again after a release, it would stop everything again.
          actions.stopEverything(store.finishUpdate(from.connectionId, updateId))
        : actions.status,
      from,
      action === "stop" ? "Stopping failed. Check the app." : "Could not read the status.",
    );
    if (Option.isSome(reply)) yield* say(from, reply.value);
  });

  const runAnswer = (input: TelegramAlerts.AlertAnswer, from: Sender) =>
    runChecked(
      // Not during a look, which would call a request answered here answered elsewhere.
      looking.withPermit(alerts.answer(input)),
      from,
      "That did not go through. Check the app.",
    );

  const taps = TelegramTaps.make(starts, threads, TelegramProof.make(world, store), store, {
    randomId,
    allowed,
    looking,
    addButtons: (buttons) => addButtons(buttons, undefined),
    send: say,
    sendPhoto: (to, { caption, ...photo }) =>
      send({ connectionId: to.connectionId, chatId: to.userId, text: caption, photo }),
    run: runChecked,
  });

  /**
   * What may wait for a look or a Git push runs here, one at a time, so that polling goes on and
   * `/stop` is still heard.
   */
  const acting = yield* makeDrainableWorker((job: Effect.Effect<void>) => job);
  const later = <E>(from: Sender, job: Effect.Effect<void, E>) =>
    acting.enqueue(
      Effect.flatMap(stillPaired(from.connectionId, from.userId), (paired) =>
        paired ? Effect.orDie(job) : Effect.void,
      ),
    );

  /** An old request acts only after a tap on a new button. */
  const ask = Effect.fnUntraced(function* (
    from: Sender,
    question: string,
    button: NonNullable<TelegramAlerts.AlertMessage["buttons"]>[number],
    alertKey?: string,
  ) {
    yield* say(from, question, yield* addButtons([button], alertKey));
  });

  const handleCallback = Effect.fnUntraced(function* (
    query: typeof CallbackQuery.Type,
    from: Sender,
    updateId: number,
    token: string,
    stale: boolean,
  ) {
    const answer = (text: string) =>
      api.answerCallbackQuery(token, { id: query.id, text }).pipe(Effect.ignore);
    refused = null;
    const find = Effect.gen(function* () {
      return query.data === undefined ? undefined : yield* store.button(query.data, yield* nowIso);
    });
    const button = yield* find;
    if (button === undefined) return yield* answer("This button no longer works.");
    const action = Option.getOrUndefined(decodeAction(button.action));
    // `/stop` and `/status` are never queued.
    if (action !== undefined) {
      if (action !== "stop" && !(yield* allowed)) {
        return yield* answer("Too many requests. Wait a minute.");
      }
      if (stale) {
        yield* store.endButtons(button.groupId);
        yield* ask(from, ASK[action].question, { text: ASK[action].button, action });
        return yield* answer("That tap is old. Tap again.");
      }
      yield* runAction(action, from, updateId);
      // Answered after: a slow Telegram must not hold up a stop.
      yield* answer("Done");
      // Only after the action: a crash before this finds the button still there.
      return yield* store.endButtons(button.groupId);
    }
    yield* later(
      from,
      Effect.gen(function* () {
        // A tap queued behind another on the same button finds it ended.
        const current = yield* find;
        if (current === undefined) return;
        if (yield* taps.tap(current, stale, from, answer)) return;
        const reply = Option.getOrUndefined(decodeAnswer(current.action));
        if (reply === undefined || current.alertKey === null) {
          return yield* answer("This button no longer works.");
        }
        // A tick sends nothing yet, so it is never too many or too old.
        const tick = reply === "toggle";
        if (!tick && !(yield* allowed)) {
          return yield* answer("Too many requests. Wait a minute.");
        }
        const input = {
          alertKey: current.alertKey,
          action: reply,
          value: current.value ?? undefined,
        };
        if (stale && !tick) {
          yield* store.endButtons(current.groupId);
          yield* ask(
            from,
            "That tap is old. Tap again.",
            { text: CONFIRM[reply], action: reply, value: input.value },
            input.alertKey,
          );
          return yield* answer("That tap is old. Tap again.");
        }
        const result = yield* runAnswer(
          { ...input, commandId: `telegram:${current.groupId}` },
          from,
        );
        if (Option.isSome(result)) yield* answer(result.value);
      }),
    );
  });

  /** `/start <code>` from an account that may become the paired one. */
  const handlePairing = Effect.fnUntraced(function* (
    message: typeof Message.Type,
    connectionId: string,
  ) {
    const code = /^\/start ([A-Za-z0-9_-]{1,64})$/.exec(message.text?.trim() ?? "")?.[1];
    const current = pairing;
    if (
      code === undefined ||
      current === null ||
      current.connectionId !== connectionId ||
      current.codeHash === null ||
      current.expiresAt <= (yield* nowMs)
    ) {
      return;
    }
    if ((yield* hash(code)) !== current.codeHash) {
      const failures = current.failures + 1;
      pairing = failures >= PAIRING_ATTEMPTS ? null : { ...current, failures };
      if (pairing === null) yield* publish;
      return;
    }
    yield* startPairing({
      ...current,
      codeHash: null,
      expiresAt: (yield* nowMs) + Duration.toMillis(PAIRING_LASTS),
      candidate: { userId: message.from.id, name: accountName(message.from) },
    });
  });

  const handleMessage = Effect.fnUntraced(function* (
    message: typeof Message.Type,
    from: Sender,
    updateId: number,
  ) {
    // They write, so the bot is not blocked now.
    refused = null;
    const command = /^\/(stop|status)(?:@\w+)?$/.exec(message.text?.trim() ?? "")?.[1];
    const action = Option.getOrUndefined(decodeAction(command));
    if (action !== "stop" && !(yield* allowed)) return;
    const old = (yield* nowMs) - message.date * 1000 > OLD_AFTER_MS;
    const alert =
      action !== undefined || message.reply_to_message === undefined
        ? undefined
        : yield* store.alertByMessage(message.reply_to_message.message_id);
    if (alert !== undefined && alert.threadId !== null) {
      const text = message.text?.trim();
      if (text === undefined || text === "" || text.startsWith("/")) return;
      // Only a reply to a question's own message answers it.
      const asked =
        alert.requestId === null
          ? undefined
          : yield* world.request(alert.threadId, alert.requestId);
      if (alert.requestId === null || asked?.kind === "approval") {
        return yield* later(
          from,
          taps.instruct(
            {
              threadId: alert.threadId,
              text,
              old,
              commandId: `telegram:${from.connectionId}:${updateId}`,
            },
            from,
          ),
        );
      }
      const input = { alertKey: alert.key, action: "send-reply" as const, value: text };
      if (old) {
        return yield* ask(
          from,
          "That reply is more than 5 minutes old. Send it now?",
          { text: CONFIRM[input.action], action: input.action, value: text },
          alert.key,
        );
      }
      return yield* later(
        from,
        Effect.gen(function* () {
          const result = yield* runAnswer(
            { ...input, commandId: `telegram:${from.connectionId}:${updateId}` },
            from,
          );
          if (Option.isSome(result)) yield* say(from, result.value);
        }),
      );
    }
    if (action === undefined) {
      const start = TelegramStarts.parseStart(message.text ?? "");
      if (start !== undefined) return yield* taps.propose({ ...start, old }, from);
      return yield* say(from, HELP);
    }
    if (old) {
      return yield* ask(from, ASK[action].question, { text: ASK[action].button, action });
    }
    yield* runAction(action, from, updateId);
  });

  /** The update is left out of the log: it may hold a stranger's words. */
  const logged = <E>(effect: Effect.Effect<void, E>) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logError("Could not handle a Telegram update", cause),
      ),
    );

  /** Kept updates waiting in `acting`, which a poll that starts again must leave alone. */
  const inHand = new Set<string>();

  /** Acts on an update that is kept, and deletes it once all it asked for ended. */
  const act = Effect.fnUntraced(function* (
    incoming: Incoming,
    from: Sender,
    updateId: number,
    token: string,
    stale: boolean,
  ) {
    const { message, callback_query: query } = incoming;
    yield* logged(
      message !== undefined
        ? handleMessage(message, from, updateId)
        : query !== undefined
          ? handleCallback(query, from, updateId, token, stale)
          : Effect.void,
    );
    const key = `${from.connectionId}:${updateId}`;
    inHand.add(key);
    // Behind whatever this update queued.
    yield* acting.enqueue(
      store
        .finishUpdate(from.connectionId, updateId)
        .pipe(Effect.ensuring(Effect.sync(() => inHand.delete(key))), Effect.orDie),
    );
  });

  const handle = Effect.fnUntraced(function* (
    update: TelegramApi.TelegramUpdate,
    connectionId: string,
    token: string,
    stale: boolean,
  ) {
    const row = yield* store.read;
    if (row?.connectionId !== connectionId) return;
    const message = Option.getOrUndefined(decodeMessage(update.message));
    const query = Option.getOrUndefined(decodeCallback(update.callback_query));
    const incoming: Incoming = {
      ...(message === undefined ? {} : { message }),
      ...(query === undefined ? {} : { callback_query: query }),
    };
    const updateId = update.update_id;
    if (row.userId === null || !isFromAccount(incoming, row.userId)) {
      if (
        row.userId === null &&
        message !== undefined &&
        !isForwarded(message) &&
        isPrivateSender(message.from, message.chat)
      ) {
        yield* logged(handlePairing(message, connectionId));
      }
      // Everyone else is ignored: no reply, and nothing of what they wrote is kept.
      return yield* store.setOffset(connectionId, updateId + 1);
    }
    yield* store.keepUpdate({
      connectionId,
      updateId,
      payload: yield* encodeIncoming(incoming),
      // A tap has no time of its own. One that was old already stays old.
      receivedAt: stale ? isoAt(0) : yield* nowIso,
    });
    yield* act(incoming, { connectionId, userId: row.userId }, updateId, token, stale);
  });

  /** What the server was told and had not done when it ended, or when polling was cut off. */
  const finishKept = Effect.fnUntraced(function* (connectionId: string) {
    const row = yield* store.read;
    const token = yield* readToken;
    if (row?.connectionId !== connectionId || row.userId === null || token === undefined) return;
    for (const { updateId, payload, receivedAt } of yield* store.openUpdates(connectionId)) {
      if (inHand.has(`${connectionId}:${updateId}`)) continue;
      const stale = (yield* nowMs) - Date.parse(receivedAt) > OLD_AFTER_MS;
      const incoming = yield* Effect.option(decodeIncoming(payload));
      if (Option.isNone(incoming)) {
        yield* Effect.logWarning("Dropped a kept Telegram update this version cannot read");
        yield* store.finishUpdate(connectionId, updateId);
        continue;
      }
      yield* act(incoming.value, { connectionId, userId: row.userId }, updateId, token, stale);
    }
  });

  const pause = (connectionId: string, reason: "conflict" | "unauthorized") =>
    store
      .setPaused(connectionId, reason)
      .pipe(
        Effect.andThen(Effect.logWarning("Telegram polling stopped", { reason })),
        Effect.andThen(publish),
        Effect.andThen(refreshWatch),
      );

  const poll = Effect.fnUntraced(function* (connectionId: string) {
    if (activation !== undefined) yield* activation;
    yield* logged(finishKept(connectionId));
    let failures = 0;
    let stale = false;
    while (true) {
      const row = yield* store.read;
      const token = yield* readToken;
      if (row?.connectionId !== connectionId || token === undefined) return;
      // After a gap, what is waiting may be old: fetch it all at once and ask before acting.
      if ((yield* nowMs) - Date.parse(row.lastPollAt) > OLD_AFTER_MS) stale = true;
      const updates = yield* Effect.result(
        api.getUpdates(token, {
          offset: row.offset,
          timeoutSeconds: stale ? 0 : LONG_POLL_SECONDS,
          limit: POLL_LIMIT,
        }),
      );
      if (Result.isFailure(updates)) {
        const error = updates.failure;
        if (error.code === 409) return yield* pause(connectionId, "conflict");
        if (error.code === 401) return yield* pause(connectionId, "unauthorized");
        // Said once, however long it lasts.
        if (failures === 0) yield* Effect.logWarning(error.message);
        const backoff = Math.min(Duration.toMillis(retryBase) * 2 ** failures, MAX_BACKOFF_MS);
        failures += 1;
        yield* Effect.sleep(
          error.retryAfterSeconds === null
            ? Duration.millis(backoff)
            : Duration.seconds(error.retryAfterSeconds),
        );
        continue;
      }
      if (failures > 0) yield* Effect.logInfo("Telegram can be reached again");
      failures = 0;
      for (const update of updates.success) {
        yield* handle(update, connectionId, token, stale);
      }
      if (updates.success.length < POLL_LIMIT) stale = false;
      yield* store.setLastPoll(connectionId, yield* nowIso);
    }
  });

  /** Polls when there is a connection that is not paused; otherwise does nothing at all. */
  const restart = Effect.gen(function* () {
    const row = yield* store.read;
    if (row === undefined || row.paused !== null) return yield* FiberHandle.clear(poller);
    yield* FiberHandle.run(
      poller,
      ServerActivation.withoutParentSpan(
        poll(row.connectionId).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logError("Telegram polling failed", cause),
          ),
        ),
      ),
    );
  });

  const startPairing = Effect.fn("TelegramService.startPairing")(function* (next: Pairing) {
    pairing = next;
    yield* publish;
    yield* FiberHandle.run(
      expiry,
      Effect.sleep(Duration.millis(next.expiresAt - (yield* nowMs))).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            pairing = null;
            return publish;
          }),
        ),
        ServerActivation.withoutParentSpan,
      ),
    );
  });

  const endPairing = Effect.suspend(() => {
    pairing = null;
    return FiberHandle.clear(expiry);
  });

  const change = <A, E>(effect: Effect.Effect<A, E>) =>
    turn.withPermit(effect).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        const error = Option.getOrUndefined(Cause.findErrorOption(cause));
        if (isTelegramError(error)) return Effect.fail(error);
        if (isApiError(error)) {
          return Effect.fail(fail(error.message));
        }
        return Effect.logError("A Telegram change failed", cause).pipe(
          Effect.andThen(Effect.fail(fail("That did not work. See the server log."))),
        );
      }),
    );

  const connection = store.read.pipe(
    Effect.filterOrFail(
      (row) => row !== undefined,
      () => fail("Telegram is not connected."),
    ),
  );

  const connect: TelegramService["Service"]["connect"] = (input) =>
    change(
      Effect.gen(function* () {
        const token = input.trim();
        if (!TOKEN_SHAPE.test(token)) {
          return yield* fail("That is not a bot token. Copy it again from BotFather.");
        }
        if ((yield* store.read) !== undefined) {
          return yield* fail("A bot is already connected. Disconnect it first.");
        }
        const bot = yield* api.getMe(token).pipe(
          Effect.catchIf(
            (error) => error.code === 401 || error.code === 404,
            () => fail("Telegram refused this token. Copy it again from BotFather."),
          ),
        );
        if ((yield* api.getWebhookInfo(token)).url !== "") {
          return yield* fail(
            "This bot has a webhook, so something else uses it. Remove the webhook or use another bot.",
          );
        }
        yield* secrets.set(TelegramStore.TELEGRAM_TOKEN_SECRET, new TextEncoder().encode(token));
        yield* store.create({
          connectionId: yield* randomId,
          botUsername: bot.username,
          now: yield* nowIso,
        });
        yield* restart;
        return yield* publish;
      }),
    );

  const disconnect: TelegramService["Service"]["disconnect"] = change(
    Effect.gen(function* () {
      yield* endPairing;
      // Marked ended first, so an action about to run sees it. Needs nothing from Telegram.
      yield* forget;
      yield* FiberHandle.clear(poller);
      yield* FiberHandle.clear(watcher);
      return yield* publish;
    }),
  );

  const pair: TelegramService["Service"]["pair"] = change(
    Effect.gen(function* () {
      const row = yield* connection;
      if (row.userId !== null) {
        return yield* fail("An account is already paired. Disconnect to pair another.");
      }
      if (row.paused !== null) return yield* fail("Press Reconnect first.");
      const code = yield* randomId;
      const expiresAt = (yield* nowMs) + Duration.toMillis(PAIRING_LASTS);
      yield* startPairing({
        connectionId: row.connectionId,
        codeHash: yield* hash(code),
        expiresAt,
        failures: 0,
        candidate: null,
      });
      return {
        link: `https://t.me/${row.botUsername}?start=${code}`,
        expiresAt: isoAt(expiresAt),
      };
    }),
  );

  const confirm: TelegramService["Service"]["confirm"] = (userId) =>
    change(
      Effect.gen(function* () {
        const row = yield* connection;
        const candidate = pairing?.connectionId === row.connectionId ? pairing.candidate : null;
        if (
          candidate === null ||
          candidate.userId !== userId ||
          (pairing?.expiresAt ?? 0) <= (yield* nowMs)
        ) {
          return yield* fail("That pairing has ended. Press Pair again.");
        }
        yield* store.pair(row.connectionId, candidate.userId, candidate.name);
        yield* endPairing;
        yield* send({
          connectionId: row.connectionId,
          chatId: candidate.userId,
          text: `Paired with Dum-E. ${HELP}`,
        });
        yield* refreshWatch;
        return yield* publish;
      }),
    );

  const cancelPairing: TelegramService["Service"]["cancelPairing"] = change(
    endPairing.pipe(Effect.andThen(publish)),
  );

  const reconnect: TelegramService["Service"]["reconnect"] = change(
    Effect.gen(function* () {
      const row = yield* connection;
      yield* store.setPaused(row.connectionId, null);
      yield* restart;
      yield* refreshWatch;
      return yield* publish;
    }),
  );

  const sendTest: TelegramService["Service"]["sendTest"] = change(
    Effect.gen(function* () {
      const row = yield* connection;
      const token = yield* readToken;
      if (row.userId === null || token === undefined) return yield* fail("Pair an account first.");
      if ((yield* nowMs) - testedAt < TEST_EVERY_MS) {
        return yield* fail("A test was just sent. Wait 10 seconds.");
      }
      yield* api.sendMessage(token, {
        chatId: row.userId,
        text: "Test from Dum-E. Alerts reach this chat.",
      });
      testedAt = yield* nowMs;
      refused = null;
      return yield* publish;
    }),
  );

  const updateSettings: TelegramService["Service"]["updateSettings"] = (input) =>
    change(
      Effect.gen(function* () {
        const next = { ...(yield* store.settings), ...input };
        yield* store.saveSettings({
          ...next,
          allowedProjectIds: [...new Set(next.allowedProjectIds)],
        });
        yield* refreshWatch;
        return yield* publish;
      }),
    );

  // What an earlier run claimed and never sent. Nothing has looked yet.
  yield* store.dropUnsentAlerts;
  yield* restart;
  yield* refreshWatch;

  const drain = acting.drain.pipe(Effect.andThen(sender.drain));
  return TelegramService.of({
    changes: SubscriptionRef.changes(state),
    connect,
    disconnect,
    pair,
    confirm,
    cancelPairing,
    reconnect,
    updateSettings,
    sendTest,
    look: lookNow.pipe(Effect.andThen(sender.drain)),
    drain,
  });
});

export const layer = (options?: TelegramOptions) => Layer.effect(TelegramService, make(options));
