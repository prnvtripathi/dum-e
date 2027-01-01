// The saved connection, what was sent under it, and the settings. Disconnect clears them all.
import { ModelSelection } from "@dume/contracts/modelSelection";
import type { RuntimeMode } from "@dume/contracts/providerPolicy";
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

export interface TelegramStartRow {
  readonly startId: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly prompt: string;
  readonly runtimeMode: RuntimeMode;
  readonly modelSelection: ModelSelection;
  readonly createdAt: string;
}

const ModelJson = Schema.fromJsonString(ModelSelection);
const decodeModel = Schema.decodeUnknownEffect(ModelJson);
const encodeModel = Schema.encodeEffect(ModelJson);

const DEFAULT_TELEGRAM_SETTINGS: TelegramSettings = {
  alertLevel: "balanced",
  quietHours: { enabled: true, start: "23:00", end: "07:00" },
  allowedProjectIds: [],
  allowCommands: true,
  screenshots: false,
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
  /** The answer to one part of a question: what is ticked while open, what was given once closed. */
  readonly answerJson: string | null;
}

export const makeStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const setOffset = (connectionId: string, offset: number) =>
    sql`
      UPDATE telegram_connection SET update_offset = ${offset}
      WHERE connection_id = ${connectionId}
    `;

  const read = sql<TelegramConnectionRow>`
    SELECT connection_id AS "connectionId", bot_username AS "botUsername", user_id AS "userId",
      user_name AS "userName", update_offset AS "offset", paused, last_poll_at AS "lastPollAt"
    FROM telegram_connection WHERE id = 1
  `.pipe(Effect.map(([row]) => row));

  const alertWhere = (condition: Statement.Fragment) => sql<TelegramAlertRow>`
    SELECT alert_key AS "key", NULLIF(message_id, 0) AS "messageId", thread_id AS "threadId",
      request_id AS "requestId", fingerprint, body, open, answer_json AS "answerJson"
    FROM telegram_alerts WHERE ${condition}
    ORDER BY created_at DESC LIMIT 100
  `;

  const startsWhere = (condition: Statement.Fragment) =>
    sql<Omit<TelegramStartRow, "modelSelection"> & { readonly modelJson: string }>`
      SELECT start_id AS "startId", thread_id AS "threadId", project_id AS "projectId", prompt,
        runtime_mode AS "runtimeMode", model_json AS "modelJson", created_at AS "createdAt"
      FROM telegram_starts WHERE ${condition}
      ORDER BY created_at LIMIT 100
    `.pipe(
      Effect.flatMap(
        Effect.forEach(({ modelJson, ...row }) =>
          decodeModel(modelJson).pipe(
            Effect.map((modelSelection): TelegramStartRow => ({ ...row, modelSelection })),
            Effect.orDie,
          ),
        ),
      ),
    );

  const addStart = Effect.fn("TelegramStore.addStart")(function* (
    input: Omit<TelegramStartRow, "createdAt"> & {
      readonly now: string;
      readonly unconfirmedBefore: string;
      readonly startedBefore: string;
    },
  ) {
    yield* sql`
          DELETE FROM telegram_starts
          WHERE (started_at IS NULL AND created_at < ${input.unconfirmedBefore})
            OR started_at < ${input.startedBefore}
        `;
    yield* sql`
          INSERT INTO telegram_starts
            (start_id, thread_id, project_id, prompt, runtime_mode, model_json, created_at)
          VALUES (
            ${input.startId}, ${input.threadId}, ${input.projectId}, ${input.prompt},
            ${input.runtimeMode}, ${yield* encodeModel(input.modelSelection).pipe(Effect.orDie)},
            ${input.now}
          )
        `;
  });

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
    setOffset,
    /** Saves what the account sent and moves the offset past it, so Telegram sends it no more. */
    keepUpdate: (input: {
      connectionId: string;
      updateId: number;
      payload: string;
      receivedAt: string;
    }) =>
      sql.withTransaction(
        // Nothing is kept for a connection that ended meanwhile.
        sql`
          INSERT OR IGNORE INTO telegram_updates (connection_id, update_id, payload, received_at)
          SELECT connection_id, ${input.updateId}, ${input.payload}, ${input.receivedAt}
          FROM telegram_connection WHERE connection_id = ${input.connectionId}
        `.pipe(Effect.andThen(setOffset(input.connectionId, input.updateId + 1))),
      ),
    openUpdates: (connectionId: string) =>
      sql<{ updateId: number; payload: string; receivedAt: string }>`
        SELECT update_id AS "updateId", payload, received_at AS "receivedAt"
        FROM telegram_updates WHERE connection_id = ${connectionId} ORDER BY update_id
      `,
    finishUpdate: (connectionId: string, updateId: number) =>
      sql`
        DELETE FROM telegram_updates
        WHERE connection_id = ${connectionId} AND update_id = ${updateId}
      `.pipe(Effect.asVoid),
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
      Effect.map(([row]) => ({
        ...DEFAULT_TELEGRAM_SETTINGS,
        ...Option.getOrUndefined(decodeSettings(row?.json)),
      })),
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
    openAlerts: alertWhere(sql`open = 1 AND message_id > 0`),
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
    /** No answer in time, so it may have arrived. 0 keeps it from being sent again. */
    alertMaybeSent: (key: string) =>
      sql`UPDATE telegram_alerts SET message_id = 0 WHERE alert_key = ${key}`.pipe(
        // The end of a task counts as told, or it would hold back later news of its thread.
        Effect.andThen(
          sql`UPDATE telegram_starts SET told = 1 WHERE 'start:' || start_id = ${key}`,
        ),
      ),
    /** Alerts still queued when the server ended. Only for before the first look. */
    dropUnsentAlerts: sql`
      DELETE FROM telegram_buttons
      WHERE alert_key IN (SELECT alert_key FROM telegram_alerts WHERE message_id IS NULL)
    `.pipe(Effect.andThen(sql`DELETE FROM telegram_alerts WHERE message_id IS NULL`)),
    /** It never left, so a later look sends it. */
    dropAlert: (key: string) =>
      sql`DELETE FROM telegram_alerts WHERE alert_key = ${key}`.pipe(
        Effect.andThen(sql`DELETE FROM telegram_buttons WHERE alert_key = ${key}`),
      ),
    /** Saves the answer to a part. `open` while it may still change. */
    savePart: (key: string, answerJson: string, open: boolean) =>
      sql`
        UPDATE telegram_alerts SET answer_json = ${answerJson}, open = ${open ? 1 : 0}
        WHERE alert_key = ${key}
      `,
    alertButtons: (alertKey: string) =>
      sql<{ buttonId: string; action: string; value: string | null }>`
        SELECT button_id AS "buttonId", action, value FROM telegram_buttons
        WHERE alert_key = ${alertKey}
      `,
    closeAlert: (key: string) => sql`UPDATE telegram_alerts SET open = 0 WHERE alert_key = ${key}`,
    addStart,
    start: (startId: string) =>
      startsWhere(sql`start_id = ${startId}`).pipe(Effect.map(([row]) => row)),
    /** Marks a start as begun. The first time counts. */
    claimStart: (startId: string, now: string) =>
      sql`
        UPDATE telegram_starts SET started_at = ${now}
        WHERE start_id = ${startId} AND started_at IS NULL
      `,
    releaseStart: (startId: string) =>
      sql`UPDATE telegram_starts SET started_at = NULL WHERE start_id = ${startId}`,
    /** True when there was one that had not begun. */
    cancelStart: (startId: string) =>
      sql`
        DELETE FROM telegram_starts
        WHERE start_id = ${startId} AND started_at IS NULL RETURNING start_id
      `.pipe(Effect.map((rows) => rows.length > 0)),
    startsSince: (since: string, excluding: string) =>
      sql<{ count: number }>`
        SELECT COUNT(*) AS "count" FROM telegram_starts
        WHERE started_at >= ${since} AND start_id <> ${excluding}
      `.pipe(Effect.map(([row]) => row?.count ?? 0)),
    /** The newest tasks that began. */
    recentStarts: startsWhere(
      sql`started_at IS NOT NULL
        AND start_id IN (SELECT start_id FROM telegram_starts ORDER BY created_at DESC LIMIT 100)`,
    ),
    /** Started, and its end not told yet. */
    untoldStarts: startsWhere(sql`started_at IS NOT NULL AND told = 0`),
    startUntold: (threadId: string) =>
      startsWhere(sql`thread_id = ${threadId} AND started_at IS NOT NULL AND told = 0`).pipe(
        Effect.map((rows) => rows.length > 0),
      ),
    toldStart: (startId: string) =>
      sql`UPDATE telegram_starts SET told = 1 WHERE start_id = ${startId}`,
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
      Effect.andThen(sql`DELETE FROM telegram_starts`),
      Effect.andThen(sql`DELETE FROM telegram_updates`),
      Effect.andThen(sql`DELETE FROM telegram_settings`),
    ),
  );
  yield* secrets.remove(TELEGRAM_TOKEN_SECRET);
});
