// The only module that calls Telegram. The bot token is part of every request address, so nothing
// here lets an address, or the error that holds one, reach a span, a log or a caller.
import * as HostProcess from "@dume/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

const TELEGRAM_URL = "https://api.telegram.org";
/** Read only by a server run from source, for the fake server. */
export const TELEGRAM_DEV_URL_ENV = "DUME_TELEGRAM_DEV_URL";
const LOOPBACK_URL = /^http:\/\/(127\.0\.0\.1|\[::1\]):\d{1,5}$/;
const CALL_TIMEOUT = Duration.seconds(15);

/**
 * Where calls go. A built server always uses Telegram, whatever its settings and environment say,
 * since a changed address would receive the token. A source run may name a loopback address, and
 * gets no address at all for anything else.
 */
export function telegramBaseUrl(
  env: Readonly<Record<string, string | undefined>>,
  moduleUrl: string,
): string | undefined {
  const override = env[TELEGRAM_DEV_URL_ENV];
  if (!moduleUrl.endsWith(".ts") || override === undefined || override === "") return TELEGRAM_URL;
  return LOOPBACK_URL.test(override) ? override : undefined;
}

export type TelegramMethod =
  | "getMe"
  | "getWebhookInfo"
  | "getUpdates"
  | "sendMessage"
  | "sendPhoto"
  | "editMessageText"
  | "answerCallbackQuery";

// A photo may be 10 MB, over a home's upload.
const PHOTO_TIMEOUT = Duration.minutes(2);
const TIMED_OUT = "Telegram did not answer in time";

/** The method, Telegram's code and a fixed reason. Never anything Telegram or `fetch` wrote. */
export class TelegramApiError extends Schema.TaggedError<TelegramApiError>()("TelegramApiError", {
  method: Schema.String,
  code: Schema.NullOr(Schema.Number),
  reason: Schema.String,
  retryAfterSeconds: Schema.NullOr(Schema.Number),
}) {
  override get message(): string {
    return `Telegram ${this.method}: ${this.reason}.`;
  }

  /** The request may have reached Telegram all the same. */
  get timedOut(): boolean {
    return this.reason === TIMED_OUT;
  }
}

const isTelegramApiError = Schema.is(TelegramApiError);

const reasonFor = (code: number): string =>
  code === 401
    ? "the token was refused"
    : code === 409
      ? "another program uses this bot"
      : code === 429
        ? "too many requests"
        : code === 403
          ? "the bot is blocked there. Open its chat and press Start"
          : "Telegram refused the request";

const Reply = Schema.Struct({
  ok: Schema.Boolean,
  result: Schema.optionalKey(Schema.Unknown),
  error_code: Schema.optionalKey(Schema.Number),
  parameters: Schema.optionalKey(Schema.Struct({ retry_after: Schema.optionalKey(Schema.Number) })),
});
const decodeReply = Schema.decodeUnknownEffect(Reply);
const BotUser = Schema.Struct({ is_bot: Schema.Boolean, username: Schema.String });
const WebhookInfo = Schema.Struct({ url: Schema.String });
/** The rest of an update is read one update at a time, so a strange one cannot block the queue. */
const RawUpdate = Schema.Struct({
  update_id: Schema.Int,
  message: Schema.optionalKey(Schema.Unknown),
  callback_query: Schema.optionalKey(Schema.Unknown),
});
export type TelegramUpdate = typeof RawUpdate.Type;

const SentMessage = Schema.Struct({ message_id: Schema.Int });
const decodeSent = Schema.decodeUnknownEffect(SentMessage);
const decodeBotUser = Schema.decodeUnknownEffect(BotUser);
const decodeWebhookInfo = Schema.decodeUnknownEffect(WebhookInfo);
const decodeUpdates = Schema.decodeUnknownEffect(Schema.Array(RawUpdate));

export interface TelegramButton {
  readonly text: string;
  readonly data: string;
}

export class TelegramApi extends Context.Service<
  TelegramApi,
  {
    readonly getMe: (token: string) => Effect.Effect<typeof BotUser.Type, TelegramApiError>;
    readonly getWebhookInfo: (
      token: string,
    ) => Effect.Effect<typeof WebhookInfo.Type, TelegramApiError>;
    readonly getUpdates: (
      token: string,
      input: { readonly offset: number; readonly timeoutSeconds: number; readonly limit: number },
    ) => Effect.Effect<ReadonlyArray<TelegramUpdate>, TelegramApiError>;
    /** Plain text, with no formatting mode and no link preview. */
    readonly sendMessage: (
      token: string,
      input: {
        readonly chatId: number;
        readonly text: string;
        readonly buttons?: ReadonlyArray<TelegramButton> | undefined;
        /** Arrives without a sound. */
        readonly silent?: boolean | undefined;
      },
    ) => Effect.Effect<{ readonly message_id: number }, TelegramApiError>;
    readonly sendPhoto: (
      token: string,
      input: {
        readonly chatId: number;
        readonly bytes: Uint8Array;
        readonly type: string;
        readonly caption: string;
      },
    ) => Effect.Effect<{ readonly message_id: number }, TelegramApiError>;
    /** Replaces the text and the buttons. Without `buttons`, none are left. */
    readonly editMessageText: (
      token: string,
      input: {
        readonly chatId: number;
        readonly messageId: number;
        readonly text: string;
        readonly buttons?: ReadonlyArray<TelegramButton> | undefined;
      },
    ) => Effect.Effect<void, TelegramApiError>;
    readonly answerCallbackQuery: (
      token: string,
      input: { readonly id: string; readonly text: string },
    ) => Effect.Effect<void, TelegramApiError>;
  }
>()("dume/telegram/TelegramApi") {}

const keyboard = (buttons: ReadonlyArray<TelegramButton> | undefined) =>
  buttons === undefined
    ? {}
    : {
        reply_markup: {
          // One to a row, so a long choice can be read.
          inline_keyboard: buttons.map(({ text, data }) => [{ text, callback_data: data }]),
        },
      };

export const make = Effect.fnUntraced(function* (
  baseUrl: string | undefined,
  callTimeout: Duration.Duration = CALL_TIMEOUT,
) {
  const http = yield* HttpClient.HttpClient;

  const call = <A>(
    token: string,
    method: TelegramMethod,
    body: unknown,
    decodeResult: (result: unknown) => Effect.Effect<A, Schema.SchemaError>,
    timeout: Duration.Duration = callTimeout,
  ): Effect.Effect<A, TelegramApiError> => {
    const failed = (reason: string, code: number | null = null, retryAfter?: number) =>
      new TelegramApiError({ method, code, reason, retryAfterSeconds: retryAfter ?? null });
    return Effect.gen(function* () {
      if (baseUrl === undefined) {
        return yield* failed("the development address is not a loopback address");
      }
      const response = yield* http.execute(
        HttpClientRequest.post(`${baseUrl}/bot${token}/${method}`).pipe(
          body instanceof FormData
            ? HttpClientRequest.bodyFormData(body)
            : HttpClientRequest.bodyJsonUnsafe(body),
        ),
      );
      const reply = yield* decodeReply(yield* response.json);
      if (!reply.ok) {
        const code = reply.error_code ?? response.status;
        return yield* failed(reasonFor(code), code, reply.parameters?.retry_after);
      }
      return yield* decodeResult(reply.result);
    }).pipe(
      Effect.timeout(timeout),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      // Failures and defects alike are replaced: either may carry the address.
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        const error = Option.getOrUndefined(Cause.findErrorOption(cause));
        if (isTelegramApiError(error)) return Effect.fail(error);
        return Effect.fail(
          failed(
            Cause.isTimeoutError(error)
              ? TIMED_OUT
              : "could not reach Telegram, or its reply could not be read",
          ),
        );
      }),
    );
  };

  const ignore = () => Effect.void;

  return TelegramApi.of({
    getMe: Effect.fn("TelegramApi.getMe")((token) => call(token, "getMe", {}, decodeBotUser)),
    getWebhookInfo: Effect.fn("TelegramApi.getWebhookInfo")((token) =>
      call(token, "getWebhookInfo", {}, decodeWebhookInfo),
    ),
    getUpdates: Effect.fn("TelegramApi.getUpdates")((token, input) =>
      call(
        token,
        "getUpdates",
        {
          offset: input.offset,
          timeout: input.timeoutSeconds,
          limit: input.limit,
          allowed_updates: ["message", "callback_query"],
        },
        decodeUpdates,
        Duration.sum(callTimeout, Duration.seconds(input.timeoutSeconds)),
      ),
    ),
    sendMessage: Effect.fn("TelegramApi.sendMessage")((token, input) =>
      call(
        token,
        "sendMessage",
        {
          chat_id: input.chatId,
          text: input.text,
          link_preview_options: { is_disabled: true },
          ...(input.silent === true ? { disable_notification: true } : {}),
          ...keyboard(input.buttons),
        },
        decodeSent,
      ),
    ),
    sendPhoto: Effect.fn("TelegramApi.sendPhoto")((token, input) => {
      const form = new FormData();
      form.set("chat_id", String(input.chatId));
      form.set("caption", input.caption);
      // Named here, so the file's own name and place stay on this machine.
      form.set("photo", new Blob([Uint8Array.from(input.bytes)], { type: input.type }), "photo");
      return call(token, "sendPhoto", form, decodeSent, PHOTO_TIMEOUT);
    }),
    editMessageText: Effect.fn("TelegramApi.editMessageText")((token, input) =>
      call(
        token,
        "editMessageText",
        {
          chat_id: input.chatId,
          message_id: input.messageId,
          text: input.text,
          link_preview_options: { is_disabled: true },
          ...keyboard(input.buttons),
        },
        ignore,
      ),
    ),
    answerCallbackQuery: Effect.fn("TelegramApi.answerCallbackQuery")((token, input) =>
      call(token, "answerCallbackQuery", { callback_query_id: input.id, text: input.text }, ignore),
    ),
  });
});

export const layer = Layer.effect(
  TelegramApi,
  Effect.flatMap(HostProcess.Environment, (env) => make(telegramBaseUrl(env, import.meta.url))),
);
