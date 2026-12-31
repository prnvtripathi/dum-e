import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
} from "@dume/contracts/auth";
import { RunStopError, type RunStopReport } from "@dume/contracts/runStop";
import * as HostProcess from "@dume/shared/HostProcess";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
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
import * as ServerConfig from "../config.ts";
import * as DecisionLog from "../decisionLog/DecisionLog.ts";
import * as RunGate from "../orchestration-v2/RunGate.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { AgentShellReleaseError, refuseFromAgentShell } from "./agentShell.ts";
import { authLocationFlags, type CliAuthLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as RunningServer from "./runningServer.ts";

/** A stop waits for every thread and session, so it takes longer than other changes. */
const REQUEST_TIMEOUT = Duration.seconds(100);

export class StopAllError extends Schema.TaggedError<StopAllError>()("StopAllError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }

  override get [CliError.userMessage]() {
    return this.detail;
  }
}

const isRunStopError = Schema.is(RunStopError);

const serverError = <E>(cause: E): E | StopAllError => {
  if (isRunStopError(cause)) return new StopAllError({ detail: cause.message });
  if (HttpClientError.isHttpClientError(cause) && cause.response?.status === 404) {
    return new StopAllError({
      detail: "The running Dum-E server is too old for stop-all, so nothing was changed.",
    });
  }
  return cause;
};

const count = (value: number, noun: string) => `${value} ${noun}${value === 1 ? "" : "s"}`;

const RELEASE_HINT = "Release the stop with `dume stop-all --release`.";
const notRunningStopped = (baseDir: string) =>
  `Dum-E is not running for ${baseDir}, so nothing was running. The stop is saved: it will start stopped. ${RELEASE_HINT}`;
const notRunningReleased = (baseDir: string) =>
  `Released the stop. Dum-E is not running for ${baseDir}. When it starts: ${RESUMES}`;
const RESUMES =
  "Workflows and pull request watches go on, except a workflow that was waiting on an agent, which pauses until you resume it. Schedules continue from their next slot.";
const RELEASED = `Released the stop. No thread was started. ${RESUMES}`;

const stopSummary = (report: RunStopReport) =>
  [
    `Stopped everything: ${count(report.stoppedThreadIds.length, "thread")} stopped, ${count(report.heldMessages, "message")} held, ${count(report.pausedWorkflows ?? 0, "workflow")} paused.`,
    ...(report.failures.length === 0
      ? []
      : [
          "These did not stop:",
          ...report.failures.map(({ kind, id, message }) => `  ${kind} ${id}: ${message}`),
        ]),
    `Nothing new can start. ${RELEASE_HINT}`,
  ].join("\n");

const offlineGate = (config: ServerConfig.ServerConfig["Service"]) =>
  Layer.merge(RunGate.layer, DecisionLog.layer).pipe(
    Layer.provide(SqlitePersistence.layerConfig),
    Layer.provide(ServerConfig.layer(config)),
    Layer.provide(Layer.succeed(References.MinimumLogLevel, config.logLevel)),
  );

const run = Effect.fn("cli.stopAll")(function* (
  flags: Required<CliAuthLocationFlags> & { readonly release: boolean },
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, {
    quietLogs: true,
    prepareDirectories: false,
  });
  // A mistyped folder must not report a stop that stops nothing.
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(config.dbPath))) {
    return yield* new StopAllError({
      detail: `There is no Dum-E database in ${config.baseDir}, so nothing was changed. Pass the server's folder with --base-dir.`,
    });
  }
  // Before anything opens the database for writing.
  if (flags.release) yield* refuseFromAgentShell(config.dbPath, new AgentShellReleaseError());
  const from = `dume stop-all on ${yield* HostProcess.Hostname}`;

  const release = RunningServer.changeState({
    scopes: [AuthSettingsWriteScope, AuthOrchestrationReadScope],
    viaServer: (client) =>
      client.runStop
        .release({ headers: {} })
        .pipe(Effect.as(RELEASED), Effect.mapError(serverError)),
    locally: Effect.gen(function* () {
      const gate = yield* RunGate.RunGate;
      const stopped = (yield* gate.current) !== null;
      yield* gate.release;
      if (stopped) {
        const log = yield* DecisionLog.DecisionLog;
        yield* log.record({
          kind: "stop",
          outcome: "released",
          action: "Release the stop",
          actor: { kind: "cli" },
          saidToBe: from,
        });
      }
      return notRunningReleased(config.baseDir);
    }).pipe(Effect.provide(offlineGate(config)), Effect.mapError(serverError)),
  });
  const stop = RunningServer.changeState({
    scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
    timeout: REQUEST_TIMEOUT,
    viaServer: (client) =>
      client.runStop.stop({ headers: {}, payload: { from } }).pipe(Effect.mapError(serverError)),
    locally: Effect.gen(function* () {
      const gate = yield* RunGate.RunGate;
      const stopped = (yield* gate.current) !== null;
      yield* gate.stop(from);
      if (!stopped) {
        const log = yield* DecisionLog.DecisionLog;
        yield* log.record({
          kind: "stop",
          outcome: "stopped",
          action: "Stop everything",
          actor: { kind: "cli" },
          saidToBe: from,
        });
      }
      return null;
    }).pipe(Effect.provide(offlineGate(config)), Effect.mapError(serverError)),
  });

  yield* Effect.gen(function* () {
    if (flags.release) return yield* Console.log(yield* release);
    const result = yield* stop;
    if (result === null) return yield* Console.log(notRunningStopped(config.baseDir));
    yield* Console.log(stopSummary(result.report));
    if (result.report.failures.length > 0) {
      return yield* new StopAllError({
        detail: "Dum-E is stopped, but not everything stopped. See the list above.",
      });
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provideMerge(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
      ),
    ),
  );
});

export const stopAllCommand = Command.make("stop-all", {
  ...authLocationFlags,
  release: Flag.Boolean("release").pipe(
    Flag.withDescription("Release the stop, so work can start again. Starts nothing itself."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Stop every agent and refuse new work until a person releases it."),
  Command.withHandler(run),
);
