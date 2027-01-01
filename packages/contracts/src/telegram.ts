import * as Schema from "effect/Schema";

import { IsoDateTime, ProjectId } from "./baseSchemas.ts";

/** A Telegram account. The name is whatever that account calls itself, so show it as text only. */
export const TelegramAccount = Schema.Struct({
  userId: Schema.Int,
  name: Schema.String,
});
export type TelegramAccount = typeof TelegramAccount.Type;

export const TelegramAlertLevel = Schema.Literals(["stuck", "balanced", "everything"]);
export type TelegramAlertLevel = typeof TelegramAlertLevel.Type;

const TimeOfDay = Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/));

/** In the server's own time zone. `end` before `start` runs across midnight. */
export const TelegramQuietHours = Schema.Struct({
  enabled: Schema.Boolean,
  start: TimeOfDay,
  end: TimeOfDay,
});
export type TelegramQuietHours = typeof TelegramQuietHours.Type;

export const TelegramSettings = Schema.Struct({
  alertLevel: TelegramAlertLevel,
  quietHours: TelegramQuietHours,
  /** Nothing about any other project leaves the machine. */
  allowedProjectIds: Schema.Array(ProjectId),
  /** Off, a permission request offers only Deny. */
  allowCommands: Schema.Boolean,
  /** A morning report offers the night's screenshots. Absent from a server that cannot send them. */
  screenshots: Schema.optionalKey(Schema.Boolean),
});
export type TelegramSettings = typeof TelegramSettings.Type;

export const TelegramSettingsInput = Schema.Struct({
  alertLevel: Schema.optionalKey(TelegramAlertLevel),
  quietHours: Schema.optionalKey(TelegramQuietHours),
  allowedProjectIds: Schema.optionalKey(Schema.Array(ProjectId)),
  allowCommands: Schema.optionalKey(Schema.Boolean),
  screenshots: Schema.optionalKey(Schema.Boolean),
});
export type TelegramSettingsInput = typeof TelegramSettingsInput.Type;

/** What Settings shows. It never holds the token or the pairing code. */
export const TelegramState = Schema.Struct({
  /** Absent from a server without alerts. */
  settings: Schema.optionalKey(TelegramSettings),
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
