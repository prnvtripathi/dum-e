import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@dume/contracts/auth";
import { EnvironmentHttpApi } from "@dume/contracts/environmentHttp";
import { RunStopError } from "@dume/contracts/runStop";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { annotateEnvironmentRequest, requireEnvironmentScope } from "../auth/http.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as RunStopService from "./RunStopService.ts";

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "runStop",
  Effect.fnUntraced(function* (handlers) {
    const runStops = yield* RunStopService.RunStopService;
    const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
    const whenReady = <A>(change: Effect.Effect<A, RunStopError>) =>
      startup.enqueueCommand(change).pipe(
        Effect.catchTags({
          ServerRuntimeStartupError: (cause) =>
            Effect.fail(new RunStopError({ message: cause.message })),
        }),
      );

    return handlers
      .handle(
        "stop",
        Effect.fn("environment.runStop.stop")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          return yield* whenReady(runStops.stop(args.payload.from ?? "a connected device"));
        }),
      )
      .handle(
        "release",
        Effect.fn("environment.runStop.release")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthSettingsWriteScope);
          return yield* whenReady(runStops.release);
        }),
      );
  }),
);
