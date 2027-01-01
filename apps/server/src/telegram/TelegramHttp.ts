import { AuthSettingsWriteScope } from "@dume/contracts/auth";
import { EnvironmentHttpApi } from "@dume/contracts/environmentHttp";
import { TelegramError } from "@dume/contracts/telegram";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { annotateEnvironmentRequest, requireEnvironmentScope } from "../auth/http.ts";
import * as TelegramService from "./TelegramService.ts";

/** Connect and disconnect, for `dume telegram`. */
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "telegram",
  Effect.fnUntraced(function* (handlers) {
    // Optional, as the decision log is: a server built without it says so.
    const service = yield* Effect.serviceOption(TelegramService.TelegramService);
    const telegram = Effect.gen(function* () {
      if (Option.isSome(service)) return service.value;
      return yield* new TelegramError({ message: "This server has no Telegram." });
    });

    return handlers
      .handle(
        "connect",
        Effect.fn("environment.telegram.connect")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthSettingsWriteScope);
          return yield* (yield* telegram).connect(args.payload.token);
        }),
      )
      .handle(
        "disconnect",
        Effect.fn("environment.telegram.disconnect")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthSettingsWriteScope);
          return yield* (yield* telegram).disconnect;
        }),
      );
  }),
);
