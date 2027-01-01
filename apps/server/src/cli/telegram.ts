import { AuthOrchestrationReadScope, AuthSettingsWriteScope } from "@dume/contracts/auth";
import { TelegramError } from "@dume/contracts/telegram";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TelegramStore from "../telegram/TelegramStore.ts";
import { refuseFromAgentShell, TELEGRAM_REFUSAL } from "./agentShell.ts";
import { authLocationFlags, type CliAuthLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as RunningServer from "./runningServer.ts";
import { authLayer, requireDatabase, ServerChangeError, serverErrorFor } from "./serverChange.ts";

const serverError = serverErrorFor(Schema.is(TelegramError), "Telegram");

const SCOPES = [AuthSettingsWriteScope, AuthOrchestrationReadScope];

/** Refuses an agent's shell before anything opens the database, then runs with the server's auth. */
const prepare = Effect.fn("cli.telegram.prepare")(function* (
  flags: Required<CliAuthLocationFlags>,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, {
    quietLogs: true,
    prepareDirectories: false,
  });
  yield* requireDatabase(config);
  yield* refuseFromAgentShell(config.dbPath, TELEGRAM_REFUSAL);
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.scoped, Effect.provide(authLayer(config)));
  return { config, provide };
});

const connect = Command.make("connect", {
  ...authLocationFlags,
  tokenFile: Flag.String("token-file").pipe(
    Flag.withDescription("File holding the bot token from BotFather. Delete it afterwards."),
  ),
}).pipe(
  Command.withDescription("Connect a Telegram bot to the running server."),
  Command.withHandler(
    Effect.fn("cli.telegram.connect")(function* (flags) {
      const { config, provide } = yield* prepare(flags);
      const fs = yield* FileSystem.FileSystem;
      const token = (yield* fs.readFileString(flags.tokenFile).pipe(
        Effect.mapError(
          (cause) =>
            new ServerChangeError({
              detail: `Could not read ${flags.tokenFile}: ${cause.reason._tag}.`,
            }),
        ),
      )).trim();
      const state = yield* provide(
        RunningServer.changeState({
          scopes: SCOPES,
          viaServer: (client) =>
            client.telegram
              .connect({ headers: {}, payload: { token } })
              .pipe(Effect.mapError(serverError)),
          locally: Effect.fail(
            new ServerChangeError({
              detail: `Dum-E is not running for ${config.baseDir}. Start it, then connect.`,
            }),
          ),
        }).pipe(
          // A request error holds its body, and so the token. Only its message goes on.
          Effect.mapError((error) => new ServerChangeError({ detail: error.message })),
        ),
      );
      yield* Console.log(
        `Connected @${state.connection?.botUsername}. Pair your account in Settings → Telegram.`,
      );
    }),
  ),
);

const disconnect = Command.make("disconnect", authLocationFlags).pipe(
  Command.withDescription("Disconnect the bot and delete its token. Works without Telegram."),
  Command.withHandler(
    Effect.fn("cli.telegram.disconnect")(function* (flags) {
      const { config, provide } = yield* prepare(flags);
      yield* provide(
        RunningServer.changeState({
          scopes: SCOPES,
          viaServer: (client) =>
            client.telegram
              .disconnect({ headers: {} })
              .pipe(Effect.asVoid, Effect.mapError(serverError)),
          locally: TelegramStore.forgetConnection.pipe(
            Effect.provide(
              Layer.merge(ServerSecretStore.layer, SqlitePersistence.layerConfig).pipe(
                Layer.provide(ServerConfig.layer(config)),
                Layer.provide(Layer.succeed(References.MinimumLogLevel, config.logLevel)),
              ),
            ),
            Effect.mapError(serverError),
          ),
        }),
      );
      yield* Console.log("Disconnected. If the token may have leaked, replace it in BotFather.");
    }),
  ),
);

export const telegramCommand = Command.make("telegram").pipe(
  Command.withDescription("Connect or disconnect Telegram remote control."),
  Command.withSubcommands([connect, disconnect]),
);
