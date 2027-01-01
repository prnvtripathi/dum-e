import * as Schema from "effect/Schema";

import { IsoDateTime } from "./baseSchemas.ts";

/** A Telegram account. The name is whatever that account calls itself, so show it as text only. */
export const TelegramAccount = Schema.Struct({
  userId: Schema.Int,
  name: Schema.String,
});
export type TelegramAccount = typeof TelegramAccount.Type;

/** What Settings shows. It never holds the token or the pairing code. */
export const TelegramState = Schema.Struct({
  connection: Schema.NullOr(
    Schema.Struct({
      botUsername: Schema.String,
      account: Schema.NullOr(TelegramAccount),
      /** Why polling stopped until someone presses Reconnect. */
      paused: Schema.NullOr(Schema.Literals(["conflict", "unauthorized"])),
    }),
  ),
  pairing: Schema.NullOr(
    Schema.Struct({
      expiresAt: IsoDateTime,
      /** The account that sent the code, waiting for a press in the app. */
      candidate: Schema.NullOr(TelegramAccount),
    }),
  ),
});
export type TelegramState = typeof TelegramState.Type;

// No checks on the token: a failed check would repeat the value in its error.
export const TelegramConnectInput = Schema.Struct({ token: Schema.String });
export type TelegramConnectInput = typeof TelegramConnectInput.Type;

export const TelegramPairResult = Schema.Struct({
  link: Schema.String,
  expiresAt: IsoDateTime,
});
export type TelegramPairResult = typeof TelegramPairResult.Type;

export const TelegramConfirmInput = Schema.Struct({ userId: Schema.Int });
export type TelegramConfirmInput = typeof TelegramConfirmInput.Type;

export class TelegramError extends Schema.TaggedError<TelegramError>()(
  "TelegramError",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}
