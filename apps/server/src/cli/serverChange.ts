// What commands share that change a running server, or its database when none runs.
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";
import * as HttpClientError from "effect/http/HttpClientError";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";

export class ServerChangeError extends Schema.TaggedError<ServerChangeError>()(
  "ServerChangeError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }

  override get [CliError.userMessage]() {
    return this.detail;
  }
}

/** Says what a server's refusal or a missing endpoint means for `feature`. */
export const serverErrorFor =
  <R extends { readonly message: string }>(
    isRefusal: (cause: unknown) => cause is R,
    feature: string,
  ) =>
  <E>(cause: E): E | ServerChangeError => {
    if (isRefusal(cause)) return new ServerChangeError({ detail: cause.message });
    if (HttpClientError.isHttpClientError(cause) && cause.response?.status === 404) {
      return new ServerChangeError({
        detail: `The running Dum-E server is too old for ${feature}, so nothing was changed.`,
      });
    }
    return cause;
  };

/** A mistyped folder must not report a change that changed nothing. */
export const requireDatabase = Effect.fn("cli.requireDatabase")(function* (
  config: ServerConfig.ServerConfig["Service"],
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(config.dbPath))) {
    return yield* new ServerChangeError({
      detail: `There is no Dum-E database in ${config.baseDir}, so nothing was changed. Pass the server's folder with --base-dir.`,
    });
  }
});

export const authLayer = (config: ServerConfig.ServerConfig["Service"]) =>
  EnvironmentAuth.layerRuntime.pipe(
    Layer.provideMerge(ServerConfig.layer(config)),
    Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
  );
