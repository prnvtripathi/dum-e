// The saved connection, what was sent under it, and the settings. Disconnect keeps the settings.
import { TelegramSettings } from "@dume/contracts/telegram";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

export const TELEGRAM_TOKEN_SECRET = "telegram-bot-token";

export interface TelegramConnectionRow {
  readonly connectionId: string;
  readonly botUsername: string;
  readonly userId: number | null;
  readonly userName: string | null;
  readonly offset: number;
  readonly paused: "conflict" | "unauthorized" | null;
  readonly lastPollAt: string;
}

export const DEFAULT_TELEGRAM_SETTINGS: TelegramSettings = {
  alertLevel: "balanced",
  quietHours: { enabled: true, start: "23:00", end: "07:00" },
  allowedProjectIds: [],
  allowCommands: true,
};
const SettingsJson = Schema.fromJsonString(TelegramSettings);
const decodeSettings = Schema.decodeUnknownOption(SettingsJson);
const encodeSettings = Schema.encodeEffect(SettingsJson);

export interface TelegramAlertRow {
  readonly key: string;
  readonly messageId: number | null;
  readonly threadId: string | null;
  readonly requestId: string | null;
  readonly fingerprint: string | null;
  readonly body: string;
  readonly open: number;
}

export const makeStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const read = sql<TelegramConnectionRow>`
    SELECT connection_id AS "connectionId", bot_username AS "botUsername", user_id AS "userId",
      user_name AS "userName", update_offset AS "offset", paused, last_poll_at AS "lastPollAt"
    FROM telegram_connection WHERE id = 1
  `.pipe(Effect.map(([row]) => row));

  const alertWhere = (condition: Statement.Fragment) => sql<TelegramAlertRow>`
    SELECT alert_key AS "key", message_id AS "messageId", thread_id AS "threadId",
      request_id AS "requestId", fingerprint, body, open
    FROM telegram_alerts WHERE ${condition}
    ORDER BY created_at DESC LIMIT 100
  `;

  return {
    read,
    create: (input: { connectionId: string; botUsername: string; now: string }) =>
      sql`
        INSERT INTO telegram_connection (id, connection_id, bot_username, last_poll_at)
        VALUES (1, ${input.connectionId}, ${input.botUsername}, ${input.now})
      `,
    pair: (connectionId: string, userId: number, name: string) =>
      sql`
        UPDATE telegram_connection SET user_id = ${userId}, user_name = ${name}
        WHERE connection_id = ${connectionId}
      `,
    setOffset: (connectionId: string, offset: number) =>
      sql`
        UPDATE telegram_connection SET update_offset = ${offset}
        WHERE connection_id = ${connectionId}
      `,
    setLastPoll: (connectionId: string, at: string) =>
      sql`
        UPDATE telegram_connection SET last_poll_at = ${at} WHERE connection_id = ${connectionId}
      `,
    setPaused: (connectionId: string, paused: TelegramConnectionRow["paused"]) =>
      sql`
        UPDATE telegram_connection SET paused = ${paused} WHERE connection_id = ${connectionId}
      `,
    addButton: (input: {
      buttonId: string;
      groupId: string;
      action: string;
      alertKey?: string | undefined;
      value?: string | undefined;
      now: string;
      expiresAt: string;
    }) =>
      sql`DELETE FROM telegram_buttons WHERE expires_at < ${input.now}`.pipe(
        Effect.andThen(sql`
          INSERT INTO telegram_buttons (button_id, group_id, action, expires_at, alert_key, value)
          VALUES (
            ${input.buttonId}, ${input.groupId}, ${input.action}, ${input.expiresAt},
            ${input.alertKey ?? null}, ${input.value ?? null}
          )
        `),
      ),
    button: (buttonId: string, now: string) =>
      sql<{ action: string; groupId: string; alertKey: string | null; value: string | null }>`
        SELECT action, group_id AS "groupId", alert_key AS "alertKey", value FROM telegram_buttons
        WHERE button_id = ${buttonId} AND expires_at >= ${now}
      `.pipe(Effect.map(([row]) => row)),
    /** A message's buttons end together. */
    endButtons: (groupId: string) => sql`DELETE FROM telegram_buttons WHERE group_id = ${groupId}`,
    endAlertButtons: (alertKey: string) =>
      sql`DELETE FROM telegram_buttons WHERE alert_key = ${alertKey}`,
    settings: sql<{ json: string }>`
      SELECT settings_json AS "json" FROM telegram_settings WHERE id = 1
    `.pipe(
      Effect.map(([row]) =>
        Option.getOrElse(decodeSettings(row?.json), () => DEFAULT_TELEGRAM_SETTINGS),
      ),
    ),
    saveSettings: (settings: TelegramSettings) =>
      encodeSettings(settings).pipe(
        Effect.orDie,
        Effect.flatMap(
          (json) => sql`
            INSERT INTO telegram_settings (id, settings_json) VALUES (1, ${json})
            ON CONFLICT (id) DO UPDATE SET settings_json = excluded.settings_json
          `,
        ),
      ),
    alert: (key: string) => alertWhere(sql`alert_key = ${key}`).pipe(Effect.map(([row]) => row)),
    alertByMessage: (messageId: number) =>
      alertWhere(sql`message_id = ${messageId}`).pipe(Effect.map(([row]) => row)),
    /** Alerts about a request that may still carry buttons or take a reply. */
    openAlerts: alertWhere(sql`open = 1 AND message_id IS NOT NULL`),
    claimAlert: (input: {
      key: string;
      threadId?: string | undefined;
      requestId?: string | undefined;
      fingerprint?: string | undefined;
      body: string;
      now: string;
      olderThan: string;
    }) =>
      // Old rows go, but not one whose request may still be open.
      sql`DELETE FROM telegram_alerts WHERE created_at < ${input.olderThan} AND open = 0`.pipe(
        Effect.andThen(sql`
          INSERT OR IGNORE INTO telegram_alerts
            (alert_key, thread_id, request_id, fingerprint, body, open, created_at)
          VALUES (
            ${input.key}, ${input.threadId ?? null}, ${input.requestId ?? null},
            ${input.fingerprint ?? null}, ${input.body},
            ${input.requestId === undefined ? 0 : 1}, ${input.now}
          )
        `),
      ),
    alertSent: (key: string, messageId: number) =>
      sql`UPDATE telegram_alerts SET message_id = ${messageId} WHERE alert_key = ${key}`,
    /** It never left, so a later look sends it. */
    dropAlert: (key: string) =>
      sql`DELETE FROM telegram_alerts WHERE alert_key = ${key}`.pipe(
        Effect.andThen(sql`DELETE FROM telegram_buttons WHERE alert_key = ${key}`),
      ),
    closeAlert: (key: string) => sql`UPDATE telegram_alerts SET open = 0 WHERE alert_key = ${key}`,
  };
});

/**
 * Ends the connection, then removes the token. The row goes first: every action reads it just
 * before it runs. Also what `dume telegram disconnect` does when no server runs.
 */
export const forgetConnection = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  yield* sql.withTransaction(
    sql`DELETE FROM telegram_connection`.pipe(
      Effect.andThen(sql`DELETE FROM telegram_buttons`),
      Effect.andThen(sql`DELETE FROM telegram_alerts`),
    ),
  );
  yield* secrets.remove(TELEGRAM_TOKEN_SECRET);
});
