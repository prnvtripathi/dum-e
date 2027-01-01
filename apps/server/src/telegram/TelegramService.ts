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

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { DecisionActor } from "../decisionLog/DecisionActor.ts";
import { removeSecrets, shorten } from "../decisionLog/redact.ts";
import * as ServerActivation from "../serverActivation.ts";
import type * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as TelegramAlerts from "./TelegramAlerts.ts";
import * as TelegramApi from "./TelegramApi.ts";
import * as TelegramStarts from "./TelegramStarts.ts";
import * as TelegramStore from "./TelegramStore.ts";
import { TelegramWorld } from "./TelegramWorld.ts";

const PAIRING_LASTS = Duration.minutes(5);
const PAIRING_ATTEMPTS = 5;
const OLD_AFTER_MS = Duration.toMillis(Duration.minutes(5));
const BUTTON_LASTS = Duration.hours(12);
const ACTIONS_PER_MINUTE = 10;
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
    readonly stopEverything: Effect.Effect<string, TelegramError>;
    readonly status: Effect.Effect<string, TelegramError>;
  }
>()("dume/telegram/TelegramService/TelegramActions") {}

const Action = Schema.Literals(["stop", "status"]);
type Action = typeof Action.Type;
const decodeAction = Schema.decodeUnknownOption(Action);

const Answer = Schema.Literals(["accept", "decline", "option", "send-reply"]);
const decodeAnswer = Schema.decodeUnknownOption(Answer);

const Start = Schema.Literals(["start", "cancel"]);
const decodeStart = Schema.decodeUnknownOption(Start);

const CONFIRM: Record<typeof Answer.Type, string> = {
  accept: "Allow once",
  decline: "Deny",
  option: "Send the answer",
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
const isTelegramError = Schema.is(TelegramError);
const isApiError = Schema.is(TelegramApi.TelegramApiError);

/** The one account, in its private chat with the bot, and not a bot itself. */
const isPrivateSender = (from: typeof From.Type, chat: typeof Chat.Type) =>
  !from.is_bot && chat.type === "private" && chat.id === from.id;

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
  /** Replaces this message and takes its buttons away. */
  readonly editMessageId?: number | undefined;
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
    /** Looks for alerts now, and resolves once they were sent or dropped. */
    readonly look: Effect.Effect<void>;
    /** Resolves once every queued reply was sent or dropped. */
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
          outgoing.editMessageId === undefined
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
          if (!sent.failure.timedOut) yield* unsent;
          return;
        }
        yield* Effect.sleep(Duration.seconds(wait));
      }
    }).pipe(Effect.catchCause((cause) => Effect.logError("Could not send to Telegram", cause))),
  );

  /** Every message leaves through here: secrets removed, then cut. */
  const send = (outgoing: Outgoing) => {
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
  const startButtons = (startId: string) => [
    { text: "Start now", action: "start", value: startId },
    { text: "Cancel", action: "cancel", value: startId },
  ];

  const alerts = TelegramAlerts.make(world, store, {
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
    edit: (editMessageId, text) =>
      toPaired((connectionId, chatId) => send({ connectionId, chatId, text, editMessageId })),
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
  const runChecked = <A, E>(
    effect: Effect.Effect<A, E>,
    connectionId: string,
    userId: number,
    failed: A,
  ) =>
    actions
      .whenReady(
        // Read again here: a disconnect may have happened while this waited.
        Effect.flatMap(stillPaired(connectionId, userId), (paired) =>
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

  const runAction = Effect.fnUntraced(function* (
    action: Action,
    connectionId: string,
    userId: number,
  ) {
    const reply = yield* runChecked(
      action === "stop" ? actions.stopEverything : actions.status,
      connectionId,
      userId,
      action === "stop" ? "Stopping failed. Check the app." : "Could not read the status.",
    );
    if (Option.isSome(reply)) yield* send({ connectionId, chatId: userId, text: reply.value });
  });

  const runAnswer = (input: TelegramAlerts.AlertAnswer, connectionId: string, userId: number) =>
    runChecked(
      // Not during a look, which would call a request answered here answered elsewhere.
      looking.withPermit(alerts.answer(input)),
      connectionId,
      userId,
      "That did not go through. Check the app.",
    );

  /** `project: what to do`. Only shows what would start. */
  const runPropose = Effect.fnUntraced(function* (
    input: { readonly name: string; readonly prompt: string; readonly old: boolean },
    connectionId: string,
    userId: number,
  ) {
    const startId = yield* randomId;
    const proposed = yield* runChecked<{ text: string; startId?: string }, unknown>(
      starts.propose({ startId, ...input }),
      connectionId,
      userId,
      { text: "That did not go through. Check the app." },
    );
    if (Option.isNone(proposed)) return;
    const buttons =
      proposed.value.startId === undefined
        ? undefined
        : yield* addButtons(startButtons(proposed.value.startId), undefined);
    yield* send({ connectionId, chatId: userId, text: proposed.value.text, buttons });
  });

  /** An old request acts only after a tap on a new button. */
  const askFirst = Effect.fnUntraced(function* (
    action: Action,
    connectionId: string,
    userId: number,
  ) {
    const buttonId = yield* randomId;
    const now = yield* nowMs;
    yield* store.addButton({
      buttonId,
      groupId: buttonId,
      action,
      now: isoAt(now),
      expiresAt: isoAt(now + Duration.toMillis(BUTTON_LASTS)),
    });
    yield* send({
      connectionId,
      chatId: userId,
      text: ASK[action].question,
      buttons: [{ text: ASK[action].button, data: buttonId }],
    });
  });

  /** As `askFirst`, for an answer. */
  const askAgain = Effect.fnUntraced(function* (
    input: {
      readonly alertKey: string;
      readonly action: typeof Answer.Type;
      readonly value: string | undefined;
    },
    question: string,
    connectionId: string,
    userId: number,
  ) {
    const buttons = yield* addButtons(
      [{ text: CONFIRM[input.action], action: input.action, value: input.value }],
      input.alertKey,
    );
    yield* send({ connectionId, chatId: userId, text: question, buttons });
  });

  const handleStartTap = Effect.fnUntraced(function* (
    tap: {
      readonly action: typeof Start.Type;
      readonly startId: string;
      readonly groupId: string;
      readonly stale: boolean;
    },
    connectionId: string,
    userId: number,
    answer: (text: string) => Effect.Effect<void>,
  ) {
    if (!(yield* allowed)) return yield* answer("Too many requests. Wait a minute.");
    if (tap.action === "start" && tap.stale) {
      yield* store.endButtons(tap.groupId);
      const buttons = yield* addButtons(startButtons(tap.startId), undefined);
      const text = "That tap is old. Tap again to start the task above.";
      yield* send({ connectionId, chatId: userId, text, buttons });
      return yield* answer("That tap is old. Tap again.");
    }
    const result = yield* runChecked(
      // Not during a look, which would take a thread not made yet for a deleted one.
      looking.withPermit(
        tap.action === "start" ? starts.confirm(tap.startId) : starts.cancel(tap.startId),
      ),
      connectionId,
      userId,
      { text: "That did not go through. Check the app.", started: false, done: false },
    );
    if (Option.isNone(result)) return;
    const { text, started, done } = result.value;
    yield* send({ connectionId, chatId: userId, text });
    yield* answer(started ? "Started" : "Nothing started");
    // Only after the action: a crash before this finds the button still there.
    if (done) yield* store.endButtons(tap.groupId);
  });

  const handleCallback = Effect.fnUntraced(function* (
    query: typeof CallbackQuery.Type,
    row: TelegramStore.TelegramConnectionRow,
    token: string,
    stale: boolean,
  ) {
    if (
      row.userId === null ||
      query.message === undefined ||
      query.from.id !== row.userId ||
      !isPrivateSender(query.from, query.message.chat)
    ) {
      return;
    }
    const answer = (text: string) =>
      api.answerCallbackQuery(token, { id: query.id, text }).pipe(Effect.ignore);
    refused = null;
    const button =
      query.data === undefined ? undefined : yield* store.button(query.data, yield* nowIso);
    const start = Option.getOrUndefined(decodeStart(button?.action));
    if (button !== undefined && start !== undefined && button.value !== null) {
      return yield* handleStartTap(
        { action: start, startId: button.value, groupId: button.groupId, stale },
        row.connectionId,
        row.userId,
        answer,
      );
    }
    const action = Option.getOrUndefined(decodeAction(button?.action));
    const reply = Option.getOrUndefined(decodeAnswer(button?.action));
    if (button !== undefined && reply !== undefined && button.alertKey !== null) {
      if (!(yield* allowed)) return yield* answer("Too many requests. Wait a minute.");
      const input = {
        alertKey: button.alertKey,
        action: reply,
        value: button.value ?? undefined,
      };
      if (stale) {
        yield* store.endButtons(button.groupId);
        yield* askAgain(input, "That tap is old. Tap again.", row.connectionId, row.userId);
        return yield* answer("That tap is old. Tap again.");
      }
      const result = yield* runAnswer(
        { ...input, commandId: `telegram:${button.groupId}` },
        row.connectionId,
        row.userId,
      );
      if (Option.isSome(result)) yield* answer(result.value);
      return;
    }
    if (button === undefined || action === undefined) {
      return yield* answer("This button no longer works.");
    }
    if (action !== "stop" && !(yield* allowed)) {
      return yield* answer("Too many requests. Wait a minute.");
    }
    if (stale) {
      yield* store.endButtons(button.groupId);
      yield* askFirst(action, row.connectionId, row.userId);
      return yield* answer("That tap is old. Tap again.");
    }
    yield* runAction(action, row.connectionId, row.userId);
    // Answered after: a slow Telegram must not hold up a stop.
    yield* answer("Done");
    // Only after the action: a crash before this finds the button still there.
    yield* store.endButtons(button.groupId);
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
    row: TelegramStore.TelegramConnectionRow,
    updateId: number,
  ) {
    // Everyone else is ignored: no reply, and nothing of what they wrote is kept.
    if (message.forward_origin !== undefined || message.forward_date !== undefined) return;
    if (!isPrivateSender(message.from, message.chat)) return;
    if (row.userId === null) return yield* handlePairing(message, row.connectionId);
    if (message.from.id !== row.userId) return;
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
    if (alert !== undefined) {
      const text = message.text?.trim();
      if (text === undefined || text === "" || text.startsWith("/")) return;
      const input = { alertKey: alert.key, action: "send-reply" as const, value: text };
      if (old) {
        return yield* askAgain(
          input,
          "That reply is more than 5 minutes old. Send it now?",
          row.connectionId,
          row.userId,
        );
      }
      const result = yield* runAnswer(
        { ...input, commandId: `telegram:${row.connectionId}:${updateId}` },
        row.connectionId,
        row.userId,
      );
      if (Option.isSome(result)) {
        yield* send({ connectionId: row.connectionId, chatId: row.userId, text: result.value });
      }
      return;
    }
    if (action === undefined) {
      const start = TelegramStarts.parseStart(message.text ?? "");
      if (start !== undefined) {
        return yield* runPropose({ ...start, old }, row.connectionId, row.userId);
      }
      return yield* send({ connectionId: row.connectionId, chatId: row.userId, text: HELP });
    }
    if (old) {
      return yield* askFirst(action, row.connectionId, row.userId);
    }
    yield* runAction(action, row.connectionId, row.userId);
  });

  const handle = Effect.fnUntraced(function* (
    update: TelegramApi.TelegramUpdate,
    connectionId: string,
    token: string,
    stale: boolean,
  ) {
    const row = yield* store.read;
    if (row?.connectionId !== connectionId) return;
    const message = decodeMessage(update.message);
    if (Option.isSome(message)) {
      return yield* handleMessage(message.value, row, update.update_id);
    }
    const query = decodeCallback(update.callback_query);
    if (Option.isSome(query)) yield* handleCallback(query.value, row, token, stale);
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
        yield* handle(update, connectionId, token, stale).pipe(
          // The update is left out of the log: it may hold a stranger's words.
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logError("Could not handle a Telegram update", cause),
          ),
        );
        // Only now, so a crash during the action finds the update again.
        yield* store.setOffset(connectionId, update.update_id + 1);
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

  yield* restart;
  yield* refreshWatch;

  return TelegramService.of({
    changes: SubscriptionRef.changes(state),
    connect,
    disconnect,
    pair,
    confirm,
    cancelPairing,
    reconnect,
    updateSettings,
    look: lookNow.pipe(Effect.andThen(sender.drain)),
    drain: sender.drain,
  });
});

export const layer = (options?: TelegramOptions) => Layer.effect(TelegramService, make(options));
