// oxlint-disable effecttsgo/node-builtin-import -- CLI integration uses temporary Node paths.
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { AuthEnvironmentScope } from "@dume/contracts/auth";
import { AuthSessionId, ThreadId } from "@dume/contracts/baseSchemas";
import {
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
} from "@dume/contracts/environmentHttp";
import type { RunStop } from "@dume/contracts/runStop";
import * as HostProcess from "@dume/shared/HostProcess";
import * as NetService from "@dume/shared/Net";
import * as NodeSqliteClient from "@dume/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Etag from "effect/http/Etag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestConsole from "effect/testing/TestConsole";

import { runCliWith } from "../binCli.ts";
import * as RunStopHttp from "../orchestration-v2/RunStopHttp.ts";
import * as RunStopService from "../orchestration-v2/RunStopService.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { AGENT_THREAD_ENV } from "../preview/PortScanner.ts";

const layerCliRuntime = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);
const runCli = (args: ReadonlyArray<string>) =>
  runCliWith(args, { version: "0.0.0" }).pipe(Effect.provide(layerCliRuntime));

const printed = TestConsole.logLines.pipe(Effect.map((lines) => lines.join("\n")));

const makeHome = FileSystem.FileSystem.pipe(
  Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "dume-stop-all-" })),
);

/** Any command that opens the database leaves a real Dum-E home behind. */
const makeDumeHome = Effect.gen(function* () {
  const baseDir = yield* makeHome;
  yield* runCli(["auth", "session", "list", "--base-dir", baseDir, "--json"]);
  return baseDir;
});

const savedStops = (baseDir: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql`SELECT stopped_by FROM run_stop`).pipe(
    Effect.provide(
      NodeSqliteClient.layer({
        filename: NodePath.join(baseDir, "userdata", "statev2.sqlite"),
        readonly: true,
      }),
    ),
  );

class RunStopTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.runStop) {}

const stop: RunStop = { stoppedAt: "2026-12-31T10:00:00.000Z", stoppedBy: "test" };

/** The real endpoints over a fake stop service, signed in with `scopes()`. */
const makeServer = Effect.fn(function* (
  scopes: () => ReadonlyArray<AuthEnvironmentScope>,
  service: Partial<RunStopService.RunStopService["Service"]>,
) {
  const routes = HttpApiBuilder.layer(RunStopTestApi).pipe(
    Layer.provide(RunStopHttp.layer),
    Layer.provide(
      Layer.succeed(RunStopService.RunStopService, {
        state: Effect.succeed({ stop: null }),
        changes: Stream.empty,
        stop: () => Effect.die("unexpected stop"),
        release: Effect.die("unexpected release"),
        finishStop: Effect.void,
        ...service,
      }),
    ),
    Layer.provide(
      Layer.succeed(ServerRuntimeStartup.ServerRuntimeStartup, {
        enqueueCommand: (effect) => effect,
      } as ServerRuntimeStartup.ServerRuntimeStartup["Service"]),
    ),
    Layer.provide(
      Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
        Effect.suspend(() =>
          effect.pipe(
            Effect.provideService(EnvironmentAuthenticatedPrincipal, {
              sessionId: AuthSessionId.make("cli-session"),
              subject: "cli",
              method: "bearer-access-token",
              scopes: new Set(scopes()),
            }),
          ),
        ),
      ),
    ),
    Layer.provide(HttpPlatform.layer),
    Layer.provide(Etag.layerWeak),
    Layer.provide(NodeServices.layer),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  return handler;
});

it.effect("stops for orchestration:operate, and releases only for settings:write", () =>
  Effect.gen(function* () {
    let scopes: ReadonlyArray<AuthEnvironmentScope> = ["orchestration:operate"];
    let released = 0;
    const handler = yield* makeServer(() => scopes, {
      stop: () =>
        Effect.succeed({
          stop,
          report: { stoppedThreadIds: [], heldMessages: 0, failures: [] },
        }),
      release: Effect.sync(() => {
        released++;
        return { stop: null };
      }),
    });
    const status = (path: string) =>
      Effect.promise(() =>
        handler(
          new Request(`http://localhost/api/run-stop/${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          }),
        ),
      ).pipe(Effect.map((response) => response.status));

    assert.equal(yield* status("stop"), 200);
    assert.equal(yield* status("release"), 403);
    assert.equal(released, 0);
    scopes = ["settings:write"];
    assert.equal(yield* status("stop"), 403);
    assert.equal(yield* status("release"), 200);
    assert.equal(released, 1);
  }).pipe(Effect.scoped),
);

it.effect("saves and releases the stop itself when no server is running", () =>
  Effect.gen(function* () {
    const baseDir = yield* makeDumeHome;
    yield* runCli(["stop-all", "--base-dir", baseDir]).pipe(
      Effect.provideService(HostProcess.Hostname, "laptop"),
    );
    assert.include(yield* printed, `Dum-E is not running for ${baseDir}`);
    assert.deepEqual(yield* savedStops(baseDir), [{ stopped_by: "dume stop-all on laptop" }]);

    // An agent's own shell may not release.
    const exit = yield* runCli(["stop-all", "--release", "--base-dir", baseDir]).pipe(
      Effect.provideService(HostProcess.Environment, { [AGENT_THREAD_ENV]: "agent-thread" }),
      Effect.exit,
    );
    assert.isTrue(Exit.isSuccess(exit), "a thread this server never ran is a person's shell");
    assert.deepEqual(yield* savedStops(baseDir), []);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses to release from a shell of one of the server's own threads", () =>
  Effect.gen(function* () {
    const baseDir = yield* makeDumeHome;
    yield* runCli(["stop-all", "--base-dir", baseDir]);
    yield* Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`
        INSERT INTO orchestration_command_receipts
          (command_id, command_type, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
        VALUES ('c1', 'thread.create', 'thread', ${ThreadId.make("agent-thread")},
          '2026-12-31T00:00:00.000Z', 1, 'accepted')
      `,
    ).pipe(
      Effect.provide(
        NodeSqliteClient.layer({
          filename: NodePath.join(baseDir, "userdata", "statev2.sqlite"),
        }),
      ),
    );
    const exit = yield* runCli(["stop-all", "--release", "--base-dir", baseDir]).pipe(
      Effect.provideService(HostProcess.Environment, { [AGENT_THREAD_ENV]: "agent-thread" }),
      Effect.exit,
    );
    assert.include(Cause.pretty(Exit.isFailure(exit) ? exit.cause : Cause.empty), "AgentShell");
    assert.lengthOf(yield* savedStops(baseDir), 1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps `dume telegram` out of an agent's shell, and disconnects with no server", () =>
  Effect.gen(function* () {
    const baseDir = yield* makeDumeHome;
    yield* Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`
        INSERT INTO orchestration_command_receipts
          (command_id, command_type, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
        VALUES ('c1', 'thread.create', 'thread', ${ThreadId.make("agent-thread")},
          '2026-12-31T00:00:00.000Z', 1, 'accepted')
      `,
    ).pipe(
      Effect.provide(
        NodeSqliteClient.layer({
          filename: NodePath.join(baseDir, "userdata", "statev2.sqlite"),
        }),
      ),
    );
    for (const args of [["connect", "--token-file", "/nonexistent"], ["disconnect"]]) {
      const exit = yield* runCli(["telegram", ...args, "--base-dir", baseDir]).pipe(
        Effect.provideService(HostProcess.Environment, { [AGENT_THREAD_ENV]: "agent-thread" }),
        Effect.exit,
      );
      assert.include(
        Cause.pretty(Exit.isFailure(exit) ? exit.cause : Cause.empty),
        "Telegram was not changed",
      );
    }
    yield* runCli(["telegram", "disconnect", "--base-dir", baseDir]);
    assert.include(yield* printed, "Disconnected.");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reports what a running server stopped, and fails when something did not stop", () =>
  Effect.gen(function* () {
    const baseDir = yield* makeDumeHome;
    yield* persistServerRuntimeState({
      path: NodePath.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const handler = yield* makeServer(() => ["orchestration:operate"], {
      stop: () =>
        Effect.succeed({
          stop,
          report: {
            stoppedThreadIds: [ThreadId.make("one"), ThreadId.make("two")],
            heldMessages: 1,
            failures: [{ kind: "thread", id: "three", message: "did not answer" }],
          },
        }),
    });
    const error = yield* runCli(["stop-all", "--base-dir", baseDir]).pipe(
      Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
        handler(new Request(input, init)),
      ),
      Effect.flip,
    );
    const output = yield* printed;
    assert.include(output, "2 threads stopped, 1 message held, 0 workflows paused");
    assert.include(output, "thread three: did not answer");
    assert.include(error.message, "not everything stopped");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("changes nothing in a folder with no Dum-E database", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* makeHome;
    const error = yield* runCli(["stop-all", "--base-dir", baseDir]).pipe(Effect.flip);
    assert.include(error.message, baseDir);
    assert.deepEqual(yield* fs.readDirectory(baseDir), []);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
