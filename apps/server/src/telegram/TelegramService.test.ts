import * as NodeUtil from "node:util";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { DecisionActor } from "../decisionLog/DecisionActor.ts";
import * as RunStopService from "../orchestration-v2/RunStopService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { type FakeTelegram, startFakeTelegram } from "./FakeTelegram.ts";
import * as TelegramActions from "./TelegramActions.ts";
import * as TelegramApi from "./TelegramApi.ts";
import * as TelegramService from "./TelegramService.ts";

// Built at run time, so that push protection never sees a token in this file.
const secretPart = `MARKED${"qZ7".repeat(10)}`;
const token = `987654:${secretPart}`;
const ME = 1001;
const describeValue = (value: unknown) => NodeUtil.inspect(value, { depth: 12 });
const STRANGER = 2002;

const layerBase = Layer.mergeAll(
  ServerSecretStore.layer,
  SqlitePersistence.layerMemory,
  FetchHttpClient.layer,
).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "dume-telegram-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

interface Calls {
  stops: number;
  actors: Array<string>;
  /** Holds every command until it resolves. */
  gate: Deferred.Deferred<void> | undefined;
  entered: Deferred.Deferred<void> | undefined;
}

const fakeActions = (calls: Calls) =>
  Layer.succeed(TelegramService.TelegramActions, {
    whenReady: (effect) =>
      Effect.gen(function* () {
        if (calls.entered !== undefined) yield* Deferred.succeed(calls.entered, undefined);
        if (calls.gate !== undefined) yield* Deferred.await(calls.gate);
        return yield* effect;
      }),
    stopEverything: Effect.gen(function* () {
      calls.stops += 1;
      const actor = yield* DecisionActor;
      calls.actors.push(actor.kind === "rule" ? actor.name : actor.kind);
      return "Stopped.";
    }),
    status: Effect.succeed("All quiet."),
  });

const start = Effect.gen(function* () {
  const fake = yield* Effect.acquireRelease(
    Effect.promise(() => startFakeTelegram()),
    (server) => Effect.promise(() => server.close()),
  );
  const calls: Calls = { stops: 0, actors: [], gate: undefined, entered: undefined };
  const api = yield* TelegramApi.make(fake.url);
  const service = yield* TelegramService.make({
    sendInterval: Duration.zero,
    retryBase: Duration.millis(5),
  }).pipe(Effect.provideService(TelegramApi.TelegramApi, api), Effect.provide(fakeActions(calls)));
  return { fake, calls, service, sql: yield* SqlClient.SqlClient };
});

const wait = <A>(run: () => Promise<A>) => Effect.promise(run);

/** Waits for the state the app would be sent. */
const stateWhere = <S>(changes: Stream.Stream<S>, matches: (state: S) => boolean) =>
  changes.pipe(Stream.filter(matches), Stream.take(1), Stream.runCollect);

const pairCode = (link: string) => new URL(link).searchParams.get("start")!;

const paired = Effect.gen(function* () {
  const context = yield* start;
  const { fake, service } = context;
  yield* service.connect(token);
  const { link } = yield* service.pair;
  fake.message(ME, `/start ${pairCode(link)}`);
  yield* stateWhere(
    service.changes,
    (state) => state.pairing?.candidate !== null && state.pairing !== null,
  );
  yield* service.confirm(ME);
  yield* wait(() => fake.nextSent(1));
  return context;
});

/** Sends one update and waits until it was dealt with and every reply went out. */
const deliver = (
  { fake, service }: { fake: FakeTelegram; service: TelegramService.TelegramService["Service"] },
  send: () => number,
) =>
  Effect.gen(function* () {
    const id = send();
    yield* wait(() => fake.dealtWith(id));
    yield* service.drain;
  });

const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof layerBase> | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(layerBase));

it.live("pairs only the account confirmed in the app, and ignores everyone else", () =>
  run(
    Effect.gen(function* () {
      const context = yield* start;
      const { fake, service } = context;
      yield* service.connect(token);
      const { link } = yield* service.pair;
      const code = pairCode(link);
      assert.lengthOf(code, 22);
      // A group, a forward, a bot and a bad code do nothing.
      yield* deliver(context, () =>
        fake.message(ME, `/start ${code}`, { chat: { id: -5, type: "group" } }),
      );
      yield* deliver(context, () => fake.message(ME, `/start ${code}`, { forward_date: 1 }));
      yield* deliver(context, () =>
        fake.message(ME, `/start ${code}`, { from: { id: ME, is_bot: true } }),
      );
      yield* deliver(context, () => fake.message(STRANGER, "/start wrong"));
      yield* deliver(context, () => fake.message(ME, `/start ${code}`));
      // The link alone gives nothing, and the code worked once.
      yield* deliver(context, () => fake.message(ME, "/stop"));
      yield* deliver(context, () => fake.message(STRANGER, `/start ${code}`));
      assert.lengthOf(fake.sent, 0);
      assert.equal(context.calls.stops, 0);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(service.confirm(STRANGER))));
      const state = yield* service.confirm(ME);
      assert.equal(state.connection?.account?.userId, ME);
      yield* wait(() => fake.nextSent(1));
      yield* deliver(context, () => fake.message(STRANGER, "/stop"));
      yield* deliver(context, () => fake.message(ME, "/stop", { forward_origin: {} }));
      yield* deliver(context, () => fake.message(ME, "/stop", { chat: { id: -5, type: "group" } }));
      assert.equal(context.calls.stops, 0);
      assert.lengthOf(fake.sent, 1);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(service.pair)));
      yield* deliver(context, () => fake.message(ME, "/stop"));
      assert.equal(context.calls.stops, 1);
      assert.deepEqual(context.calls.actors, ["Telegram"]);
      assert.deepEqual(
        fake.requests.find((request) => request.method === "getUpdates")?.body.allowed_updates,
        ["message", "callback_query"],
      );
    }),
  ),
);

it.live("ends a pairing after five wrong codes", () =>
  run(
    Effect.gen(function* () {
      const context = yield* start;
      const { fake, service } = context;
      yield* service.connect(token);
      const { link } = yield* service.pair;
      for (let index = 0; index < 5; index += 1) {
        yield* deliver(context, () => fake.message(STRANGER, `/start guess${index}`));
      }
      yield* deliver(context, () => fake.message(ME, `/start ${pairCode(link)}`));
      assert.isTrue(Exit.isFailure(yield* Effect.exit(service.confirm(ME))));
    }),
  ),
);

it.live("asks before an old /stop, uses a button once, and stops past the rate limit", () =>
  run(
    Effect.gen(function* () {
      const context = yield* paired;
      const { fake, calls, sql } = context;
      const old = Math.floor((yield* Clock.currentTimeMillis) / 1000) - 600;
      yield* deliver(context, () => fake.message(ME, "/stop", { date: old }));
      assert.equal(calls.stops, 0);
      const ask = yield* wait(() => fake.nextSent(2));
      const button = ask.buttons[0]!.data;
      assert.lengthOf(button, 22);
      yield* deliver(context, () => fake.tap(STRANGER, button));
      yield* deliver(context, () =>
        fake.tap(ME, button, { message: { chat: { id: -5, type: "group" } } }),
      );
      assert.equal(calls.stops, 0);
      yield* deliver(context, () => fake.tap(ME, button));
      yield* deliver(context, () => fake.tap(ME, button));
      assert.equal(calls.stops, 1);
      assert.deepEqual(fake.answers.slice(-2), ["Done", "This button no longer works."]);

      // Ten actions a minute, then silence; /stop still works.
      for (let index = 0; index < 12; index += 1) {
        yield* deliver(context, () => fake.message(ME, "/status"));
      }
      const replies = fake.sent.filter((message) => message.text === "All quiet.").length;
      assert.isBelow(replies, 11);
      yield* deliver(context, () => fake.message(ME, "/stop"));
      assert.equal(calls.stops, 2);

      // After a gap in polling, a waiting tap has no time of its own, so it counts as old.
      yield* deliver(context, () => fake.message(ME, "/stop", { date: old }));
      const again = fake.sent.at(-1)!.buttons[0]!.data;
      yield* sql`UPDATE telegram_connection SET last_poll_at = '2000-01-01T00:00:00.000Z'`;
      // The poll in flight read the old value; one more update makes the next one read this.
      yield* deliver(context, () => fake.message(STRANGER, "hello"));
      yield* sql`UPDATE telegram_connection SET last_poll_at = '2000-01-01T00:00:00.000Z'`;
      yield* context.service.reconnect;
      const before = fake.sent.length;
      yield* deliver(context, () => fake.tap(ME, again));
      assert.equal(calls.stops, 2);
      const fresh = (yield* wait(() => fake.nextSent(before + 1))).buttons[0]!.data;
      assert.notEqual(fresh, again);
    }),
  ),
);

it.live("moves the offset on only after the command ended", () =>
  run(
    Effect.gen(function* () {
      const context = yield* paired;
      const { fake, calls, sql, service } = context;
      calls.gate = yield* Deferred.make<void>();
      calls.entered = yield* Deferred.make<void>();
      const id = fake.message(ME, "/stop");
      yield* Deferred.await(calls.entered);
      const offset = sql<{ offset: number }>`
        SELECT update_offset AS "offset" FROM telegram_connection
      `.pipe(Effect.map(([row]) => row!.offset));
      assert.isAtMost(yield* offset, id);
      yield* Deferred.succeed(calls.gate, undefined);
      yield* wait(() => fake.dealtWith(id));
      assert.equal(yield* offset, id + 1);
      yield* service.drain;
    }),
  ),
);

it.live("disconnects with Telegram down, and ends a command already waiting", () =>
  run(
    Effect.gen(function* () {
      const context = yield* paired;
      const { fake, calls, sql, service } = context;
      calls.gate = yield* Deferred.make<void>();
      calls.entered = yield* Deferred.make<void>();
      fake.message(ME, "/stop");
      yield* Deferred.await(calls.entered);
      yield* wait(() => fake.close());
      const state = yield* service.disconnect;
      assert.isNull(state.connection);
      yield* Deferred.succeed(calls.gate, undefined);
      yield* Effect.yieldNow;
      assert.equal(calls.stops, 0);
      assert.deepEqual(yield* sql`SELECT * FROM telegram_buttons`, []);
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      assert.equal((yield* secrets.get("telegram-bot-token"))._tag, "None");
    }),
  ),
);

it.live("pauses on a conflict until Reconnect, and obeys retry_after", () =>
  run(
    Effect.gen(function* () {
      const context = yield* paired;
      const { fake, service } = context;
      fake.fault("getUpdates", { kind: "refuse", code: 409 }, 1);
      fake.message(ME, "/status");
      yield* stateWhere(service.changes, (state) => state.connection?.paused === "conflict");
      yield* service.drain;
      fake.fault("sendMessage", { kind: "refuse", code: 429, retryAfter: 1 }, 1);
      fake.message(ME, "/status");
      const began = yield* Clock.currentTimeMillis;
      yield* service.reconnect;
      yield* wait(() => fake.nextSent(3));
      assert.isAtLeast((yield* Clock.currentTimeMillis) - began, 900);
    }),
  ),
);

it.live("refuses a webhook, a second bot and a malformed token", () =>
  run(
    Effect.gen(function* () {
      const { fake, service } = yield* start;
      for (const bad of ["", "nonsense", `${token}/../x`]) {
        assert.isTrue(Exit.isFailure(yield* Effect.exit(service.connect(bad))));
      }
      assert.lengthOf(fake.requests, 0);
      fake.webhookUrl = "https://example.test/hook";
      const refused = yield* Effect.flip(service.connect(token));
      assert.include(refused.message, "webhook");
      fake.webhookUrl = "";
      yield* service.connect(token);
      assert.include((yield* Effect.flip(service.connect(token))).message, "Disconnect");
    }),
  ),
);

it.effect("names a dev address only for a source run, and only on loopback", () =>
  Effect.sync(() => {
    const env = { [TelegramApi.TELEGRAM_DEV_URL_ENV]: "http://127.0.0.1:8788" };
    const real = "https://api.telegram.org";
    assert.equal(TelegramApi.telegramBaseUrl(env, "file:///app/dist/bin.mjs"), real);
    assert.equal(
      TelegramApi.telegramBaseUrl(env, "file:///src/TelegramApi.ts"),
      env.DUME_TELEGRAM_DEV_URL,
    );
    assert.equal(TelegramApi.telegramBaseUrl({}, "file:///src/TelegramApi.ts"), real);
    for (const url of ["https://evil.test", "http://127.0.0.1.evil.test:1", "http://localhost:1"]) {
      assert.isUndefined(
        TelegramApi.telegramBaseUrl(
          { [TelegramApi.TELEGRAM_DEV_URL_ENV]: url },
          "file:///src/TelegramApi.ts",
        ),
      );
    }
  }),
);

it.live("never lets the token reach a log, a span, an error or the database", () =>
  run(
    Effect.gen(function* () {
      const seen: Array<string> = [];
      const spans: Array<Tracer.NativeSpan> = [];
      const capture = Effect.provide(
        Logger.layer([
          Logger.make(({ message, cause, fiber }) => {
            seen.push(describeValue(message), Cause.pretty(cause), describeValue(fiber.id));
          }),
        ]),
      );
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const fake = yield* Effect.acquireRelease(
        Effect.promise(() => startFakeTelegram()),
        (server) => Effect.promise(() => server.close()),
      );
      const faults = [
        { kind: "refuse", code: 401 },
        { kind: "refuse", code: 500 },
        { kind: "garbage" },
        { kind: "drop" },
        { kind: "hang" },
        { kind: "redirect", to: fake.url },
      ] as const;
      const everyCall = (api: TelegramApi.TelegramApi["Service"]) => [
        api.getMe(token),
        api.getWebhookInfo(token),
        api.getUpdates(token, { offset: 0, timeoutSeconds: 0, limit: 1 }),
        api.sendMessage(token, { chatId: ME, text: "hi" }),
        api.answerCallbackQuery(token, { id: "1", text: "ok" }),
      ];
      const failAll = (api: TelegramApi.TelegramApi["Service"]) =>
        Effect.forEach(everyCall(api), (call) =>
          Effect.gen(function* () {
            const exit = yield* Effect.exit(call);
            assert.isTrue(Exit.isFailure(exit));
            if (Exit.isFailure(exit)) {
              seen.push(Cause.pretty(exit.cause), describeValue(exit.cause));
              yield* Effect.logError("failed", exit.cause);
            }
          }),
        );
      yield* Effect.gen(function* () {
        const real = yield* TelegramApi.make(fake.url, Duration.millis(100));
        for (const fault of faults) {
          fake.fault("*", fault);
          yield* failAll(real);
        }
        // Defects and transport failures that carry the address themselves.
        const dies = HttpClient.make((request) => Effect.die(new Error(`boom ${request.url}`)));
        const breaks = HttpClient.make((request) =>
          Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                cause: new Error(request.url),
              }),
            }),
          ),
        );
        for (const client of [dies, breaks]) {
          yield* failAll(
            yield* TelegramApi.make(fake.url).pipe(
              Effect.provideService(HttpClient.HttpClient, client),
            ),
          );
        }
        // Through the whole service: connect fails and succeeds, then polling fails.
        const service = yield* TelegramService.make({ retryBase: Duration.millis(5) }).pipe(
          Effect.provideService(TelegramApi.TelegramApi, real),
          Effect.provide(
            fakeActions({ stops: 0, actors: [], gate: undefined, entered: undefined }),
          ),
        );
        for (const fault of faults) {
          fake.fault("*", fault);
          seen.push((yield* Effect.flip(service.connect(token))).message);
        }
        fake.fault("*", undefined);
        yield* service.connect(token);
        fake.fault("getUpdates", { kind: "garbage" }, 2);
        fake.message(ME, "hello");
        yield* wait(() => fake.dealtWith(1));
      }).pipe(capture, Effect.withTracer(tracer));

      const sql = yield* SqlClient.SqlClient;
      const tables = yield* sql<{ name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE '%VIRTUAL%'
      `;
      for (const { name } of tables) {
        seen.push(JSON.stringify(yield* sql.unsafe(`SELECT * FROM "${name}"`)));
      }
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      for (const entry of yield* fs.readDirectory(config.stateDir, { recursive: true })) {
        const file = path.join(config.stateDir, entry);
        if (entry.startsWith("secrets")) continue;
        if ((yield* fs.stat(file)).type !== "File") continue;
        seen.push(yield* fs.readFileString(file));
      }
      for (const span of spans) {
        seen.push(span.name, describeValue([...span.attributes]), describeValue(span.events));
        if (span.status._tag === "Ended" && Exit.isFailure(span.status.exit)) {
          seen.push(Cause.pretty(span.status.exit.cause));
        }
      }
      assert.isAbove(seen.length, 60);
      assert.isAbove(spans.length, 20);
      assert.notInclude(seen.join("\n"), secretPart);
    }),
  ),
);

it.live("answers /status with counts and quota, naming no project or thread", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES ('t1', 'p1', 'Secret plan', 'codex', 'full-access', 'default', '2027-01-01', '2027-01-01', '{}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('r1', 't1', 1, 'codex', 'running', '2027-01-01', '{}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runtime_requests (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES ('q1', 't1', 'n1', 'user_input', 'pending', '2027-01-01', '{}')
      `;
      const actions = yield* TelegramService.TelegramActions.pipe(
        Effect.provide(
          TelegramActions.layer.pipe(
            Layer.provide(
              Layer.succeed(RunStopService.RunStopService, {
                state: Effect.succeed({ stop: null }),
                stop: () => Effect.die("unexpected stop"),
              } as unknown as RunStopService.RunStopService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(
                ServerRuntimeStartup.ServerRuntimeStartup,
                {} as ServerRuntimeStartup.ServerRuntimeStartup["Service"],
              ),
            ),
            Layer.provide(
              Layer.succeed(ProviderRegistry.ProviderRegistry, {
                getProviders: Effect.succeed([
                  {
                    driver: "codex",
                    enabled: true,
                    usageLimits: { windows: [{ label: "Weekly", usedPercent: 41.6 }] },
                  },
                ] as never),
              } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
            ),
          ),
        ),
      );
      assert.equal(
        yield* actions.status,
        [
          "Not stopped.",
          "Night: none",
          "Threads running: 1",
          "Questions and approvals open: 1",
          "Quota:",
          "codex Weekly: 42% used",
        ].join("\n"),
      );
    }),
  ),
);
