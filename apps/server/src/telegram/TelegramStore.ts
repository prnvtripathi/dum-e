// The saved connection and the buttons sent under it. Disconnect removes both.
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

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

export const makeStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const read = sql<TelegramConnectionRow>`
    SELECT connection_id AS "connectionId", bot_username AS "botUsername", user_id AS "userId",
      user_name AS "userName", update_offset AS "offset", paused, last_poll_at AS "lastPollAt"
    FROM telegram_connection WHERE id = 1
  `.pipe(Effect.map(([row]) => row));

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
      now: string;
      expiresAt: string;
    }) =>
      sql`DELETE FROM telegram_buttons WHERE expires_at < ${input.now}`.pipe(
        Effect.andThen(sql`
          INSERT INTO telegram_buttons (button_id, group_id, action, expires_at)
          VALUES (${input.buttonId}, ${input.groupId}, ${input.action}, ${input.expiresAt})
        `),
      ),
    button: (buttonId: string, now: string) =>
      sql<{ action: string; groupId: string }>`
        SELECT action, group_id AS "groupId" FROM telegram_buttons
        WHERE button_id = ${buttonId} AND expires_at >= ${now}
      `.pipe(Effect.map(([row]) => row)),
    /** A message's buttons end together. */
    endButtons: (groupId: string) => sql`DELETE FROM telegram_buttons WHERE group_id = ${groupId}`,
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
    sql`DELETE FROM telegram_connection`.pipe(Effect.andThen(sql`DELETE FROM telegram_buttons`)),
  );
  yield* secrets.remove(TELEGRAM_TOKEN_SECRET);
});
