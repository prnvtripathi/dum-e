import { AuthOrchestrationReadScope, AuthSettingsWriteScope } from "@dume/contracts/auth";
import { TelegramError } from "@dume/contracts/telegram";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as HttpClientError from "effect/http/HttpClientError";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TelegramStore from "../telegram/TelegramStore.ts";
import { AgentShellTelegramError, refuseFromAgentShell } from "./agentShell.ts";
import { authLocationFlags, type CliAuthLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as RunningServer from "./runningServer.ts";

export class TelegramCliError extends Schema.TaggedError<TelegramCliError>()("TelegramCliError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }

  override get [CliError.userMessage]() {
    return this.detail;
  }
}

const isTelegramError = Schema.is(TelegramError);

const serverError = <E>(cause: E): E | TelegramCliError => {
  if (isTelegramError(cause)) return new TelegramCliError({ detail: cause.message });
  if (HttpClientError.isHttpClientError(cause) && cause.response?.status === 404) {
    return new TelegramCliError({
      detail: "The running Dum-E server is too old for Telegram, so nothing was changed.",
    });
  }
  return cause;
};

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
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(config.dbPath))) {
    return yield* new TelegramCliError({
      detail: `There is no Dum-E database in ${config.baseDir}, so nothing was changed. Pass the server's folder with --base-dir.`,
    });
  }
  yield* refuseFromAgentShell(config.dbPath, new AgentShellTelegramError());
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.scoped,
      Effect.provide(
        EnvironmentAuth.layerRuntime.pipe(
          Layer.provideMerge(ServerConfig.layer(config)),
          Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
        ),
      ),
    );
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
            new TelegramCliError({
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
            new TelegramCliError({
              detail: `Dum-E is not running for ${config.baseDir}. Start it, then connect.`,
            }),
          ),
        }).pipe(
          // A request error holds its body, and so the token. Only its message goes on.
          Effect.mapError((error) => new TelegramCliError({ detail: error.message })),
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
