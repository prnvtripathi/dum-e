import * as NodeUtil from "node:util";

import { GitCommandError, GitManagerError } from "@dume/contracts/git";
import { TelegramError } from "@dume/contracts/telegram";
import { ProjectId } from "@dume/contracts/baseSchemas";
import type { RuntimeMode } from "@dume/contracts/providerPolicy";
import { ProviderInstanceId } from "@dume/contracts/providerInstance";
import type { NightReport } from "@dume/contracts/workflow";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as DecisionLog from "../decisionLog/DecisionLog.ts";
import * as GitManager from "../git/GitManager.ts";
import { RunRefusedError } from "../orchestration-v2/RunGate.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { DecisionActor } from "../decisionLog/DecisionActor.ts";
import * as RunStopService from "../orchestration-v2/RunStopService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { type FakeTelegram, startFakeTelegram } from "./FakeTelegram.ts";
import * as TelegramActions from "./TelegramActions.ts";
import * as TelegramApi from "./TelegramApi.ts";
import * as TelegramService from "./TelegramService.ts";
import { startMode } from "./TelegramStarts.ts";
import { TelegramWorld } from "./TelegramWorld.ts";
import {
  type PullRequestPreview,
  type ReadyPlan,
  layer as TelegramThreadWorldLive,
  TelegramThreadWorld,
  type ThreadState,
} from "./TelegramThreadWorld.ts";
import {
  type AlertRequest,
  type WorkflowAsk,
  isQuiet,
  localTime,
  renderRequest,
  wholeCommand,
} from "./alertContent.ts";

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
  /** Resolves once a stop is saved, and then holds its answer for good. */
  saved: Deferred.Deferred<void> | undefined;
}

const noCalls = (): Calls => ({
  stops: 0,
  actors: [],
  gate: undefined,
  entered: undefined,
  saved: undefined,
});

const fakeActions = (calls: Calls) =>
  Layer.succeed(TelegramService.TelegramActions, {
    whenReady: (effect) =>
      Effect.gen(function* () {
        if (calls.entered !== undefined) yield* Deferred.succeed(calls.entered, undefined);
        if (calls.gate !== undefined) yield* Deferred.await(calls.gate);
        return yield* effect;
      }),
    stopEverything: (alongside) =>
      Effect.gen(function* () {
        calls.stops += 1;
        const actor = yield* DecisionActor;
        calls.actors.push(actor.kind === "rule" ? actor.name : actor.kind);
        yield* Effect.orDie(alongside);
        if (calls.saved !== undefined) {
          yield* Deferred.succeed(calls.saved, undefined);
          return yield* Effect.never;
        }
        return "Stopped.";
      }),
    status: Effect.succeed("All quiet."),
  });

/** The server as alerts see it. Tests change it between looks. */
const makeWorld = () => ({
  requests: new Map<string, AlertRequest>(),
  responses: [] as Array<{
    requestId: string;
    commandId: string;
    decision?: string | undefined;
    answers?: Readonly<Record<string, string | ReadonlyArray<string>>> | undefined;
    actor: string;
  }>,
  inUse: false,
  night: null as NightReport | null,
  mode: "auto" as RuntimeMode,
  stopped: false,
  /** Every launch asked for, and the threads they made: a repeat of a command makes none. */
  launches: [] as Array<{
    commandId: string;
    threadId: string;
    projectId: string;
    prompt: string;
    runtimeMode: RuntimeMode;
    interactionMode: string;
    actor: string;
  }>,
  threads: new Map<string, { projectId: string; title: string }>(),
  outcomes: new Map<string, "completed" | "failed">(),
  nextThread: 0,
  states: new Map<string, ThreadState>(),
  changed: new Set<string>(),
  plans: new Map<string, ReadyPlan>(),
  pullRequest: {
    type: "ready",
    target: {
      repository: "github.com/acme/shop",
      branch: "fix-cart",
      base: "main",
      title: "Cart",
      head: "0123456789abcdef",
      commits: 2,
    },
    uncommitted: false,
  } as PullRequestPreview,
  done: [] as Array<Array<string>>,
  canPlan: true,
  /** The folder the night's settings name for the project, and what was saved in it. */
  notesFolder: undefined as string | undefined,
  notes: [] as Array<string>,
  workflowQuestions: [] as Array<WorkflowAsk>,
  workflowAnswers: [] as Array<{ runId: string; name: string; choice: string }>,
  /** Holds every answer to a request until it resolves, as a slow action would. */
  hold: undefined as Deferred.Deferred<void> | undefined,
});
type World = ReturnType<typeof makeWorld>;

const fakeWorld = (world: World) =>
  Layer.succeed(TelegramWorld, {
    projects: Effect.sync(() => [
      { id: "p1", title: "shop", root: "/work/shop" },
      { id: "p2", title: "secret-project", root: "/work/other" },
    ]),
    openRequests: (projectIds) =>
      Effect.sync(() =>
        [...world.requests].flatMap(([requestId, request]) =>
          request.pending && projectIds.includes(request.projectId)
            ? [{ threadId: request.threadId, requestId }]
            : [],
        ),
      ),
    request: (_threadId, requestId) => Effect.sync(() => world.requests.get(requestId)),
    respond: ({ requestId, commandId, decision, answers }) =>
      Effect.gen(function* () {
        if (world.hold !== undefined) yield* Deferred.await(world.hold);
        const request = world.requests.get(requestId);
        if (request?.pending !== true) {
          return yield* new TelegramError({ message: "not pending" });
        }
        const actor = yield* DecisionActor;
        world.requests.set(requestId, { ...request, pending: false });
        world.responses.push({
          requestId,
          commandId,
          decision,
          answers,
          actor: actor.kind === "rule" ? actor.name : actor.kind,
        });
      }),
    thread: (threadId) => Effect.sync(() => world.threads.get(threadId)),
    plan: () =>
      Effect.sync(() => ({
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet",
        },
        agent: "Claude",
        model: "Sonnet",
        mode: world.mode,
        canPlan: world.canPlan,
        inFolder: false,
      })),
    stopped: Effect.sync(() => world.stopped),
    newThreadId: () => Effect.sync(() => `thread-${(world.nextThread += 1)}`),
    startTask: ({ commandId, threadId, projectId, prompt, runtimeMode, interactionMode }) =>
      Effect.gen(function* () {
        const actor = yield* DecisionActor;
        world.launches.push({
          commandId,
          threadId,
          projectId,
          prompt,
          runtimeMode,
          interactionMode,
          actor: actor.kind === "rule" ? actor.name : actor.kind,
        });
        world.threads.set(threadId, { projectId, title: prompt });
      }),
    notesFolder: () => Effect.sync(() => world.notesFolder),
    saveNote: ({ text }) => Effect.sync(() => void world.notes.push(text)),
    outcome: (threadId) => Effect.sync(() => world.outcomes.get(threadId)),
    newestNight: Effect.sync(() =>
      world.night === null
        ? undefined
        : { runId: world.night.runId, status: "completed", ended: true },
    ),
    nightReport: (runId) =>
      Effect.sync(() => (runId === undefined || runId === world.night?.runId ? world.night : null)),
    photo: ({ path }) =>
      Effect.sync(() =>
        path.startsWith("/proof/")
          ? { bytes: new TextEncoder().encode(path), type: "image/png" as const }
          : undefined,
      ),
    workflowQuestions: Effect.sync(() => [...world.workflowQuestions]),
    answerWorkflow: ({ runId, name, choice }) =>
      Effect.sync(() => {
        world.workflowAnswers.push({ runId, name, choice });
        world.workflowQuestions = world.workflowQuestions.filter(
          (asked) => asked.runId !== runId || asked.name !== name,
        );
      }),
    quota: Effect.succeed([]),
    clientInUse: Effect.sync(() => world.inUse),
    milestones: Effect.succeed(Stream.never),
  });

/** Threads as the phone's actions see them. */
const fakeThreads = (world: World) =>
  Layer.succeed(TelegramThreadWorld, {
    state: (threadId) => Effect.sync(() => world.states.get(threadId)),
    hasChanges: (threadId) => Effect.sync(() => world.changed.has(threadId)),
    stop: ({ threadId }) =>
      Effect.gen(function* () {
        yield* did(world, "stop", threadId);
        return world.states.get(threadId)?.running === true;
      }),
    instruct: ({ threadId, text }) => did(world, "instruct", threadId, text),
    resume: ({ threadId }) => did(world, "resume", threadId).pipe(Effect.as(true)),
    implement: ({ threadId, planId }) =>
      Effect.gen(function* () {
        if (!world.plans.delete(planId)) {
          return yield* new TelegramError({ message: "That plan was already built or replaced." });
        }
        yield* did(world, "implement", threadId, planId);
      }),
    readyPlans: (threadIds) =>
      Effect.sync(() =>
        [...world.plans.values()].filter((plan) => threadIds.includes(plan.threadId)),
      ),
    pullRequest: () => Effect.sync(() => world.pullRequest),
    openPullRequest: (threadId, target) =>
      did(world, "open", threadId, target.branch).pipe(
        Effect.as({ url: "https://github.com/acme/shop/pull/1" }),
      ),
  });

const did = (world: World, action: string, threadId: string, detail?: string) =>
  Effect.gen(function* () {
    const actor = yield* DecisionActor;
    assert.equal(actor.kind === "rule" ? actor.name : actor.kind, "Telegram");
    world.done.push([action, threadId, ...(detail === undefined ? [] : [detail])]);
  });

const start = Effect.gen(function* () {
  const fake = yield* Effect.acquireRelease(
    Effect.promise(() => startFakeTelegram()),
    (server) => Effect.promise(() => server.close()),
  );
  const calls = noCalls();
  const api = yield* TelegramApi.make(fake.url);
  const world = makeWorld();
  /** A server as it starts, on the same database. */
  const boot = TelegramService.make({
    sendInterval: Duration.zero,
    retryBase: Duration.millis(5),
    // Alerts are looked for by the test, not by a clock.
    lookEvery: Duration.hours(1),
    gather: Duration.hours(1),
  }).pipe(
    Effect.provideService(TelegramApi.TelegramApi, api),
    Effect.provide(Layer.mergeAll(fakeActions(calls), fakeWorld(world), fakeThreads(world))),
  );
  const first = yield* Scope.fork(yield* Effect.scope);
  const service = yield* boot.pipe(Scope.provide(first));
  return {
    fake,
    calls,
    world,
    boot,
    service,
    /** Ends the first server wherever it is. */
    crash: Scope.close(first, Exit.void),
    sql: yield* SqlClient.SqlClient,
  };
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

it.live("keeps a command until it ended, and nothing of a stranger", () =>
  run(
    Effect.gen(function* () {
      const context = yield* paired;
      const { fake, calls, sql, service } = context;
      const kept = sql<{ updateId: number }>`
        SELECT update_id AS "updateId" FROM telegram_updates
      `.pipe(Effect.map((rows) => rows.map((row) => row.updateId)));
      yield* deliver(context, () => fake.message(STRANGER, "/stop"));
      calls.gate = yield* Deferred.make<void>();
      calls.entered = yield* Deferred.make<void>();
      const id = fake.message(ME, "/stop");
      yield* Deferred.await(calls.entered);
      assert.deepEqual(yield* kept, [id]);
      yield* Deferred.succeed(calls.gate, undefined);
      yield* wait(() => fake.dealtWith(id));
      yield* service.drain;
      assert.deepEqual(yield* kept, []);
      assert.equal(calls.stops, 1);
    }),
  ),
);

/** A server started after the first one ended, once it dealt with what that one left. */
const restarted = (context: Effect.Success<typeof start>) =>
  Effect.gen(function* () {
    yield* context.crash;
    const polled = context.fake.requested("getUpdates");
    const service = yield* context.boot;
    yield* wait(() => polled);
    yield* service.drain;
    return service;
  });

it.live("does a tap and a reply that were waiting when the server ended, once", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world, sql } = context;
      world.requests.set("r1", command);
      yield* service.look;
      world.requests.set("r2", { ...command, threadId: "t2", command: "npm test" });
      yield* service.look;
      world.requests.set("r3", { ...question, threadId: "t3" });
      yield* service.look;
      world.hold = yield* Deferred.make<void>();
      const [first, second, asked] = fake.sent.slice(1);
      fake.tap(ME, first!.buttons[0]!.data);
      fake.tap(ME, second!.buttons[0]!.data);
      const last = fake.reply(ME, asked!.messageId, "Postgres");
      yield* wait(() => fake.dealtWith(last));
      assert.lengthOf(world.responses, 0);

      yield* context.crash;
      world.hold = undefined;
      const again = yield* restarted(context);
      const done = world.responses.map(({ requestId }) => requestId);
      assert.deepEqual(done, ["r1", "r2", "r3"]);
      assert.deepEqual(yield* sql`SELECT * FROM telegram_updates`, []);
      yield* deliver({ fake, service: again }, () => fake.tap(ME, second!.buttons[0]!.data));
      assert.lengthOf(world.responses, 3);
    }),
  ),
);

it.live("asks again about a tap kept for more than five minutes", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world, sql } = context;
      world.requests.set("r1", command);
      yield* service.look;
      world.hold = yield* Deferred.make<void>();
      const id = fake.tap(ME, fake.sent[1]!.buttons[0]!.data);
      yield* wait(() => fake.dealtWith(id));
      yield* context.crash;
      world.hold = undefined;
      yield* sql`UPDATE telegram_updates SET received_at = '2000-01-01T00:00:00.000Z'`;
      const again = yield* restarted(context);
      assert.lengthOf(world.responses, 0);
      const ask = fake.sent.at(-1)!;
      assert.equal(ask.text, "That tap is old. Tap again.");
      yield* deliver({ fake, service: again }, () => fake.tap(ME, ask.buttons[0]!.data));
      assert.lengthOf(world.responses, 1);
    }),
  ),
);

it.live("stops once for one /stop, whether the server ended before or after saving it", () =>
  run(
    Effect.gen(function* () {
      const context = yield* paired;
      const { fake, calls } = context;
      calls.gate = yield* Deferred.make<void>();
      calls.entered = yield* Deferred.make<void>();
      fake.message(ME, "/stop");
      yield* Deferred.await(calls.entered);
      yield* context.crash;
      assert.equal(calls.stops, 0);
      calls.gate = undefined;
      calls.saved = yield* Deferred.make<void>();
      const second = yield* Scope.fork(yield* Effect.scope);
      yield* context.boot.pipe(Scope.provide(second));
      yield* Deferred.await(calls.saved);
      assert.equal(calls.stops, 1);
      yield* Scope.close(second, Exit.void);
      calls.saved = undefined;
      // Released in the app since: the same message must not stop it all again.
      yield* restarted(context);
      assert.equal(calls.stops, 1);
    }),
  ),
);

it.live("disconnects with Telegram down, and ends a command already waiting", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, calls, sql, service } = context;
      yield* service.updateSettings({ alertLevel: "everything" });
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
      assert.deepEqual(yield* sql`SELECT * FROM telegram_updates`, []);
      assert.deepEqual(state.settings?.allowedProjectIds, []);
      assert.equal(state.settings?.alertLevel, "balanced");
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      assert.equal((yield* secrets.get("telegram-bot-token"))._tag, "None");
    }),
  ),
);

it.live("pauses on a conflict until Reconnect, and obeys retry_after", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service } = context;
      fake.fault("getUpdates", { kind: "refuse", code: 409 }, 1);
      fake.message(ME, "/status");
      yield* stateWhere(service.changes, (state) => state.connection?.paused === "conflict");
      yield* service.drain;
      fake.fault("sendMessage", { kind: "refuse", code: 429, retryAfter: 1 }, 1);
      fake.message(ME, "/status");
      const began = yield* Clock.currentTimeMillis;
      assert.deepEqual((yield* service.reconnect).settings?.allowedProjectIds, [
        ProjectId.make("p1"),
      ]);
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
            Layer.mergeAll(
              fakeActions(noCalls()),
              fakeWorld(makeWorld()),
              fakeThreads(makeWorld()),
            ),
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

const command: AlertRequest = {
  pending: true,
  projectId: "p1",
  projectTitle: "shop",
  threadId: "t1",
  threadTitle: "Fix the cart",
  folder: "/work/shop",
  fullAccess: false,
  kind: "approval",
  command: "rm -rf build",
};
const question: AlertRequest = {
  ...command,
  kind: "question",
  command: undefined,
  questions: [
    {
      id: "q1",
      question: "Which database?",
      options: [{ label: "SQLite", description: "One file" }],
    },
  ],
};

/** Paired, with `shop` allowed and no quiet hours. */
const alerting = Effect.gen(function* () {
  const context = yield* paired;
  yield* context.service.updateSettings({
    allowedProjectIds: [ProjectId.make("p1")],
    quietHours: { enabled: false, start: "23:00", end: "07:00" },
  });
  return context;
});

it.live("sends each request of an allowed project once, and nothing of any other", () =>
  run(
    Effect.gen(function* () {
      const context = yield* paired;
      const { fake, service, world, boot } = context;
      world.requests.set("r1", command);
      world.requests.set("r2", { ...question, projectId: "p2", projectTitle: "secret-project" });
      // Nothing is allowed yet.
      yield* service.look;
      assert.lengthOf(fake.sent, 1);
      yield* service.updateSettings({
        allowedProjectIds: [ProjectId.make("p1")],
        quietHours: { enabled: false, start: "23:00", end: "07:00" },
      });
      world.inUse = true;
      yield* service.look;
      assert.lengthOf(fake.sent, 1);
      world.inUse = false;
      yield* service.look;
      yield* service.look;
      // And once after a restart.
      yield* (yield* boot).look;
      assert.lengthOf(fake.sent, 2);
      assert.include(fake.sent[1]!.text, "rm -rf build");
      assert.include(fake.sent[1]!.text, "Folder: /work/shop");
      assert.deepEqual(
        fake.sent[1]!.buttons.map((button) => button.text),
        ["Allow once", "Deny"],
      );
      assert.notInclude(fake.sent.map((message) => message.text).join("\n"), "secret-project");
    }),
  ),
);

it.live("says when a command would run without the sandbox, and holds a tap to what it said", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world } = context;
      world.requests.set("r1", { ...command, withoutSandbox: true });
      world.requests.set("r2", command);
      yield* service.look;
      const [open, ordinary] = fake.sent.slice(-2);
      assert.include(
        open!.text,
        "It asks to run without Claude's sandbox.\nFrom the agent:\nrm -rf build",
      );
      assert.notInclude(ordinary!.text, "sandbox");
      world.requests.set("r2", { ...command, withoutSandbox: true });
      yield* deliver(context, () => fake.tap(ME, ordinary!.buttons[0]!.data));
      assert.include(fake.answers.at(-1), "has changed");
      assert.lengthOf(world.responses, 0);
    }),
  ),
);

it.live("offers only Stop beside a request that must be answered in the app", () =>
  run(
    Effect.gen(function* () {
      const { fake, service, world } = yield* alerting;
      world.states.set(command.threadId, { ...idle, running: true, waiting: true });
      world.changed.add(command.threadId);
      world.requests.set("r1", { ...command, command: undefined, pushesWithHooks: true });
      yield* service.look;
      const sent = fake.sent.at(-1)!;
      assert.equal(
        sent.text,
        "shop · Fix the cart\nAn agent asks to push a branch and run the repository's hooks. Answer this in the app.",
      );
      assert.deepEqual(
        sent.buttons.map((button) => button.text),
        ["Stop the agent"],
      );
    }),
  ),
);

it.live("allows a command once, however often it is tapped, and logs it as Telegram", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world } = context;
      world.requests.set("r1", command);
      yield* service.look;
      const [allow, deny] = fake.sent[1]!.buttons;
      yield* deliver(context, () => fake.tap(STRANGER, allow!.data));
      assert.lengthOf(world.responses, 0);
      yield* deliver(context, () => fake.tap(ME, allow!.data));
      yield* deliver(context, () => fake.tap(ME, allow!.data));
      yield* deliver(context, () => fake.tap(ME, deny!.data));
      assert.deepEqual(
        world.responses.map(({ decision, actor }) => [decision, actor]),
        [["accept", "Telegram"]],
      );
      assert.include(fake.edits.at(-1)!.text, "Allowed once from Telegram.");
    }),
  ),
);

it.live("hears /stop while a tap is still being carried out", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world, calls } = context;
      world.requests.set("r1", command);
      yield* service.look;
      world.hold = yield* Deferred.make<void>();
      fake.tap(ME, fake.sent[1]!.buttons[0]!.data);
      const stop = fake.message(ME, "/stop");
      yield* wait(() => fake.dealtWith(stop));
      assert.equal(calls.stops, 1);
      assert.lengthOf(world.responses, 0);
      yield* Deferred.succeed(world.hold, undefined);
      yield* service.drain;
      assert.lengthOf(world.responses, 1);
    }),
  ),
);

it.live("acts and answers once when a button is tapped twice in a row", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world } = context;
      world.requests.set("r1", command);
      yield* service.look;
      world.hold = yield* Deferred.make<void>();
      fake.tap(ME, fake.sent[1]!.buttons[0]!.data);
      const second = fake.tap(ME, fake.sent[1]!.buttons[0]!.data);
      yield* wait(() => fake.dealtWith(second));
      yield* Deferred.succeed(world.hold, undefined);
      yield* service.drain;
      assert.lengthOf(world.responses, 1);
      assert.deepEqual(fake.answers, ["Allowed once from Telegram."]);
    }),
  ),
);

it.live("sends after a restart an alert that was claimed and never sent", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world, boot, sql } = context;
      world.requests.set("r1", command);
      yield* service.look;
      // What a shutdown with the message still queued leaves behind.
      yield* sql`UPDATE telegram_alerts SET message_id = NULL`;
      const again = yield* boot;
      yield* again.look;
      yield* again.look;
      assert.lengthOf(fake.sent, 3);
      assert.include(fake.sent[2]!.text, "rm -rf build");
      assert.equal((yield* sql`SELECT * FROM telegram_buttons`).length, 2);
    }),
  ),
);

it.live("checks the request, the switch and the project again at the tap", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world } = context;
      world.requests.set("r1", command);
      yield* service.look;
      const [allow, deny] = fake.sent[1]!.buttons;
      const refused = (expected: string) =>
        Effect.gen(function* () {
          yield* deliver(context, () => fake.tap(ME, allow!.data));
          assert.include(fake.answers.at(-1), expected);
          assert.lengthOf(world.responses, 0);
        });
      yield* service.updateSettings({ allowCommands: false });
      yield* refused("Requests from Telegram are off");
      yield* service.updateSettings({ allowCommands: true });
      world.requests.set("r1", { ...command, command: "rm -rf /" });
      yield* refused("has changed");
      world.requests.set("r1", { ...command, fullAccess: true });
      yield* refused("Full access");
      world.requests.set("r1", command);
      yield* service.updateSettings({ allowedProjectIds: [] });
      yield* refused("no longer allowed");
      // Denying needs no commands.
      yield* service.updateSettings({
        allowedProjectIds: [ProjectId.make("p1")],
        allowCommands: false,
      });
      yield* deliver(context, () => fake.tap(ME, deny!.data));
      assert.equal(world.responses[0]?.decision, "decline");
    }),
  ),
);

it.live("ends the buttons of a request answered in the app", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world } = context;
      world.requests.set("r1", question);
      yield* service.look;
      const message = fake.sent[1]!;
      world.requests.set("r1", { ...question, pending: false });
      yield* service.look;
      assert.equal(fake.edits[0]!.messageId, message.messageId);
      assert.include(fake.edits[0]!.text, "No longer waiting.");
      yield* deliver(context, () => fake.tap(ME, message.buttons[0]!.data));
      yield* deliver(context, () => fake.reply(ME, message.messageId, "Postgres"));
      assert.equal(fake.sent.at(-1)!.text, "That was already answered.");
      assert.lengthOf(world.responses, 0);
    }),
  ),
);

it.live("answers a question by a reply to that message, asking first when it is old", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world } = context;
      world.requests.set("r1", question);
      yield* service.look;
      const message = fake.sent[1]!;
      const old = Math.floor((yield* Clock.currentTimeMillis) / 1000) - 600;
      yield* deliver(context, () => fake.reply(ME, message.messageId, "Postgres", { date: old }));
      assert.lengthOf(world.responses, 0);
      const confirm = fake.sent.at(-1)!.buttons[0]!;
      yield* deliver(context, () => fake.tap(ME, confirm.data));
      assert.deepEqual(world.responses[0]?.answers, { q1: "From Telegram: Postgres" });
    }),
  ),
);

const option = (label: string) => ({ label, description: `Use ${label}` });
const parts: AlertRequest = {
  ...question,
  questions: [
    { id: "q1", question: "Which database?", options: [option("SQLite"), option("Postgres")] },
    {
      id: "q2",
      question: "Which browsers?",
      options: [option("Chrome"), option("Firefox"), option("Safari")],
      multiSelect: true,
      minSelections: 2,
    },
    { id: "q3", question: "What should it be called?", options: [] },
  ],
};
/** Taps the button whose text ends with `label`, on the newest message or its newest edit. */
const press = (context: Effect.Success<typeof alerting>, label: string) =>
  Effect.gen(function* () {
    const { fake } = context;
    const message = fake.sent.at(-1)!;
    const shown = fake.edits.findLast((edit) => edit.messageId === message.messageId) ?? message;
    const button = shown.buttons.find((candidate) => candidate.text.endsWith(label));
    assert.isDefined(button, `${label} in ${describeValue(shown.buttons)}`);
    yield* deliver(context, () => fake.tap(ME, button!.data));
    return fake.answers.at(-1);
  });
const shownButtons = ({ fake }: Effect.Success<typeof alerting>) =>
  (
    fake.edits.findLast((edit) => edit.messageId === fake.sent.at(-1)!.messageId) ??
    fake.sent.at(-1)!
  ).buttons.map((button) => button.text);

it.live("asks a question's parts one after another and sends the answers together", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world } = context;
      world.requests.set("r1", parts);
      yield* service.look;
      assert.include(fake.sent[1]!.text, "1 of 3");
      assert.include(fake.sent[1]!.text, "Which database?");
      assert.notInclude(fake.sent[1]!.text, "Which browsers?");
      yield* press(context, "Postgres");
      assert.include(fake.edits.at(-1)!.text, "Answered from Telegram.");

      assert.include(fake.sent[2]!.text, "2 of 3");
      assert.deepEqual(shownButtons(context), ["1. Chrome", "2. Firefox", "3. Safari", "Done"]);
      yield* press(context, "Safari");
      assert.deepEqual(shownButtons(context), ["1. Chrome", "2. Firefox", "✓ 3. Safari", "Done"]);
      // One is too few.
      assert.equal(yield* press(context, "Done"), "Choose at least 2.");
      yield* press(context, "Chrome");
      yield* press(context, "Firefox");
      yield* press(context, "Firefox");
      assert.deepEqual(shownButtons(context), ["✓ 1. Chrome", "2. Firefox", "✓ 3. Safari", "Done"]);
      yield* press(context, "Done");
      assert.lengthOf(world.responses, 0);

      const last = fake.sent[3]!;
      assert.include(last.text, "3 of 3");
      yield* deliver(context, () => fake.reply(ME, last.messageId, "Cart 2"));
      assert.deepEqual(
        world.responses.map(({ answers }) => answers),
        [{ q1: "Postgres", q2: ["Chrome", "Safari"], q3: "From Telegram: Cart 2" }],
      );
      yield* service.look;
      assert.lengthOf(
        fake.sent.filter((message) => message.text.includes("of 3")),
        3,
      );
    }),
  ),
);

it.live("goes on with a question's next part after a restart", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world } = context;
      world.requests.set("r1", parts);
      yield* service.look;
      yield* press(context, "SQLite");
      yield* press(context, "Chrome");
      yield* press(context, "Safari");
      // The server ends before the third part leaves.
      fake.fault("sendMessage", { kind: "hang" });
      const done = fake.sent.at(-1)!.buttons.at(-1)!;
      const asked = fake.requested("sendMessage");
      fake.tap(ME, done.data);
      yield* wait(() => asked);
      yield* context.crash;
      fake.fault("sendMessage", undefined);

      const second = yield* context.boot;
      yield* second.look;
      const last = fake.sent.at(-1)!;
      assert.include(last.text, "3 of 3");
      yield* deliver({ fake, service: second }, () => fake.reply(ME, last.messageId, "Cart"));
      assert.deepEqual(world.responses[0]?.answers, {
        q1: "SQLite",
        q2: ["Chrome", "Safari"],
        q3: "From Telegram: Cart",
      });
    }),
  ),
);

it.live("drops the answers so far when the question was answered in the app", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world } = context;
      world.requests.set("r1", parts);
      yield* service.look;
      yield* press(context, "SQLite");
      world.requests.set("r1", { ...parts, pending: false });
      assert.equal(yield* press(context, "Chrome"), "That was already answered.");
      yield* service.look;
      assert.include(fake.edits.at(-1)!.text, "No longer waiting.");
      assert.lengthOf(world.responses, 0);
      assert.lengthOf(fake.sent, 3);
    }),
  ),
);

it.live("lets an optional part be skipped, and keeps a Full access thread in the app", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world } = context;
      const [first, second] = parts.questions!;
      world.requests.set("r1", {
        ...parts,
        questions: [{ ...first!, required: false }, second!],
      });
      yield* service.look;
      yield* press(context, "Skip");
      yield* press(context, "Chrome");
      yield* press(context, "Firefox");
      yield* press(context, "Done");
      assert.deepEqual(world.responses[0]?.answers, { q2: ["Chrome", "Firefox"] });
      world.requests.set("r2", { ...parts, fullAccess: true });
      yield* service.look;
      assert.include(fake.sent.at(-1)!.text, "Answer this in the app.");
      assert.lengthOf(fake.sent.at(-1)!.buttons, 0);
    }),
  ),
);

const deploy: WorkflowAsk = {
  runId: "run1",
  name: "deploy-1",
  threadId: "t1",
  askedAt: "2026-12-01T10:00:00.000Z",
  request: {
    title: "Deploy the shop?",
    choices: ["Deploy", "Wait"],
    choiceDetails: [{ value: "Wait", description: "Ask again tomorrow" }],
    data: { body: "Three changes since Monday." },
  },
};
const atWork: ThreadState = {
  projectId: "p1",
  title: "Fix the cart",
  fullAccess: false,
  running: false,
  paused: false,
  waiting: false,
  failed: false,
  nightTask: false,
};

it.live("answers a workflow's question from its choices", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world } = context;
      world.threads.set("t1", { projectId: "p1", title: "Fix the cart" });
      world.threads.set("t2", { projectId: "p2", title: "Hidden" });
      world.states.set("t1", atWork);
      world.states.set("t2", { ...atWork, projectId: "p2" });
      world.workflowQuestions = [deploy, { ...deploy, runId: "run2", threadId: "t2" }];
      yield* service.look;
      yield* service.look;
      assert.lengthOf(fake.sent, 2);
      for (const shown of ["Deploy the shop?", "Three changes since Monday.", "Ask again tomorrow"])
        assert.include(fake.sent[1]!.text, shown);
      yield* press(context, "Wait");
      assert.deepEqual(world.workflowAnswers, [
        { runId: "run1", name: "deploy-1", choice: "Wait" },
      ]);
      assert.include(fake.edits.at(-1)!.text, "Answered from Telegram.");

      // Answered in the app, then asked again under the same name.
      world.workflowQuestions = [{ ...deploy, runId: "run3" }];
      yield* service.look;
      world.workflowQuestions = [{ ...deploy, runId: "run3", askedAt: "2026-12-02T10:00:00.000Z" }];
      assert.equal(yield* press(context, "Deploy"), "That was already answered.");
      assert.lengthOf(world.workflowAnswers, 1);
    }),
  ),
);

it.live("leaves a workflow's question to the app when Telegram cannot answer it", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world } = context;
      world.threads.set("t1", { projectId: "p1", title: "Fix the cart" });
      world.states.set("t1", atWork);
      const inApp = Effect.fnUntraced(function* (asked: Partial<WorkflowAsk>) {
        world.workflowQuestions = [{ ...deploy, runId: `run${fake.sent.length}`, ...asked }];
        yield* service.look;
        assert.include(fake.sent.at(-1)!.text, "Answer this in the app.");
        assert.lengthOf(fake.sent.at(-1)!.buttons, 0);
      });
      // It needs a reason, as the questions do that only a person in the app may answer.
      yield* inApp({
        request: {
          title: "Add a rule?",
          choices: ["Add", "Edit"],
          choiceDetails: [{ value: "Edit", requireReason: true }],
        },
      });
      yield* inApp({
        request: { title: "Long", choices: ["A"], data: { body: "x".repeat(4_000) } },
      });
      yield* inApp({ request: { title: "Hidden\u202e", choices: ["A"] } });
      yield* inApp({ request: "odd" });
      world.states.set("t1", { ...atWork, fullAccess: true });
      yield* inApp({});
      world.states.set("t1", atWork);
      yield* service.updateSettings({ allowCommands: false });
      yield* inApp({});
      // The night's Start is told from its report alone.
      const before = fake.sent.length;
      world.workflowQuestions = [{ ...deploy, runId: "night", name: "start-1" }];
      yield* service.look;
      assert.lengthOf(fake.sent, before);
    }),
  ),
);

it.live("holds alerts through quiet hours while /status still answers", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world } = context;
      world.requests.set("r1", command);
      const now = yield* Clock.currentTimeMillis;
      const at = (offset: number) => localTime(now + offset).slice(11);
      // Around now, across midnight if that is where now is.
      yield* service.updateSettings({
        quietHours: { enabled: true, start: at(-3_600_000), end: at(3_600_000) },
      });
      yield* service.look;
      assert.lengthOf(fake.sent, 1);
      yield* deliver(context, () => fake.message(ME, "/status"));
      assert.equal(fake.sent.at(-1)!.text, "All quiet.");
      yield* service.updateSettings({
        quietHours: { enabled: false, start: "23:00", end: "07:00" },
      });
      yield* service.look;
      assert.include(fake.sent.at(-1)!.text, "rm -rf build");
    }),
  ),
);

it.live("sends the morning message once for a night, naming only an allowed project", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world } = context;
      const night: NightReport = {
        runId: "n1",
        state: "finished",
        projectPath: "/work/other",
        needsDecision: [],
        ready: [{ title: "Empty cart" }],
        failed: [],
        didNotRun: [],
        unknown: [],
      };
      world.night = night;
      yield* service.look;
      assert.lengthOf(fake.sent, 1);
      world.night = { ...night, projectPath: "/work/shop" };
      yield* service.look;
      yield* service.look;
      assert.lengthOf(fake.sent, 2);
      assert.include(fake.sent[1]!.text, "Ready to review: 1");
      assert.isTrue(fake.sent[1]!.silent);
    }),
  ),
);

it.live("shows a night's screenshots only once that is turned on, five at most", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world } = context;
      const shots = (task: string, count: number) => ({
        threadId: task,
        files: [
          { kind: "recording" as const, path: `/proof/${task}.webm` },
          ...Array.from({ length: count }, (_, index) => ({
            kind: "screenshot" as const,
            path: `/proof/${task}-${index + 1}.png`,
          })),
        ],
      });
      const night: NightReport = {
        runId: "n1",
        state: "finished",
        projectPath: "/work/shop",
        needsDecision: [],
        ready: [
          { title: "Empty cart", proof: shots("cart", 6) },
          { title: "Search", proof: shots("search", 1) },
        ],
        failed: [
          {
            title: "Odd",
            proof: { threadId: "odd", files: [{ kind: "screenshot", path: "/etc/x" }] },
          },
        ],
        didNotRun: [],
        unknown: [],
      };
      world.night = night;
      yield* service.look;
      assert.lengthOf(fake.sent[1]!.buttons, 0);

      yield* service.updateSettings({ screenshots: true });
      world.night = { ...night, runId: "n2" };
      yield* service.look;
      const message = fake.sent[2]!;
      assert.deepEqual(
        message.buttons.map((button) => button.text),
        ["Show screenshots"],
      );
      // Turned off, or the project taken away, an old button sends nothing.
      yield* service.updateSettings({ screenshots: false });
      yield* deliver(context, () => fake.tap(ME, message.buttons[0]!.data));
      assert.lengthOf(fake.photos, 0);
      yield* service.updateSettings({ screenshots: true, allowedProjectIds: [] });
      yield* deliver(context, () => fake.tap(ME, message.buttons[0]!.data));
      assert.lengthOf(fake.photos, 0);

      yield* service.updateSettings({ allowedProjectIds: [ProjectId.make("p1")] });
      yield* deliver(context, () => fake.tap(ME, message.buttons[0]!.data));
      // The newest of each task first, and no recording.
      assert.deepEqual(
        fake.photos.map(({ content, caption }) => [content, caption]),
        [
          ["/proof/cart-6.png", "Empty cart"],
          ["/proof/search-1.png", "Search"],
          ["/proof/cart-5.png", "Empty cart"],
          ["/proof/cart-4.png", "Empty cart"],
          ["/proof/cart-3.png", "Empty cart"],
        ],
      );
      yield* deliver(context, () => fake.tap(ME, message.buttons[0]!.data));
      assert.lengthOf(fake.photos, 5);
    }),
  ),
);

it.live("says so when Telegram refuses a screenshot, and goes on", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world } = context;
      yield* service.updateSettings({ screenshots: true });
      world.night = {
        runId: "n1",
        state: "finished",
        projectPath: "/work/shop",
        needsDecision: [],
        ready: [
          {
            title: "Cart",
            proof: { threadId: "t", files: [{ kind: "screenshot", path: "/proof/1.png" }] },
          },
        ],
        failed: [],
        didNotRun: [],
        unknown: [],
      };
      yield* service.look;
      fake.fault("sendPhoto", { kind: "refuse", code: 400 }, 1);
      yield* deliver(context, () => fake.tap(ME, fake.sent[1]!.buttons[0]!.data));
      assert.include(fake.sent.at(-1)!.text, "could not be sent");
      // Alerts are not held back for it.
      world.requests.set("r1", command);
      yield* service.look;
      assert.include(fake.sent.at(-1)!.text, "rm -rf build");
    }),
  ),
);

it.live("sends again what Telegram refused, but not what may have arrived", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world } = context;
      world.requests.set("r1", command);
      fake.fault("sendMessage", { kind: "refuse", code: 500 }, 1);
      yield* service.look;
      assert.lengthOf(fake.sent, 1);
      yield* service.look;
      assert.lengthOf(fake.sent, 2);
    }),
  ),
);

it("sends a permission request with buttons only when the whole command is shown", () => {
  const buttons = (request: Partial<AlertRequest>) =>
    renderRequest({ ...command, ...request }, true).buttons.length;
  assert.equal(buttons({}), 2);
  const key = ["ghp", "Ab3dE5fG7hJ9kL2mN4pQ6rS8tV1wX0yZaBcD"].join("_");
  for (const hidden of [
    `echo ${key}`,
    "echo safe\u202e",
    "echo a\u200bb",
    "echo\u00a0hi",
    "ls\r\nrm",
    "x".repeat(3_000),
  ]) {
    assert.equal(buttons({ command: hidden }), 0, JSON.stringify(hidden));
  }
  assert.equal(buttons({ command: undefined }), 0);
  assert.equal(buttons({ fullAccess: true }), 0);
  assert.equal(wholeCommand("ls\ncwd /work", "ls"), "ls\ncwd /work");
  // A title, a summary or a shorter command is not the request.
  assert.isUndefined(wholeCommand("List files", "ls"));
  assert.isUndefined(wholeCommand("ls\nand more", "ls"));
  assert.isUndefined(wholeCommand("ls", undefined));
});

it("sends a file change or a tool call with buttons only when it is shown whole", () => {
  const ask = (request: Partial<AlertRequest>, allow = true) => {
    const { text, buttons } = renderRequest({ ...command, command: undefined, ...request }, allow);
    return { text, buttons: buttons.map((button) => button.text) };
  };
  const diff = "Replace:\n-const total = 0;\n+const total = sum(items);";
  const change = { files: [{ path: "/work/shop/cart.ts", added: 1, removed: 1, diff }] };
  const shown = ask({ change });
  for (const part of ["/work/shop/cart.ts", diff]) assert.include(shown.text, part);
  assert.deepEqual(shown.buttons, ["Allow once", "Deny"]);
  assert.deepEqual(ask({ change }, false).buttons, ["Deny"]);

  const long = ask({ change: { files: [{ path: "/work/shop/cart.ts", added: 900, removed: 2 }] } });
  assert.include(long.text, "/work/shop/cart.ts (+900 −2)");
  assert.include(long.text, "Answer this in the app.");
  assert.deepEqual(long.buttons, []);

  const mcp = { server: "shop", tool: "create_order", input: '{\n  "item": "cup"\n}' };
  const called = ask({ mcp });
  for (const part of ["shop", "create_order", mcp.input]) assert.include(called.text, part);
  assert.deepEqual(called.buttons, ["Allow once", "Deny"]);

  const key = ["ghp", "Ab3dE5fG7hJ9kL2mN4pQ6rS8tV1wX0yZaBcD"].join("_");
  for (const hidden of [
    { mcp: { ...mcp, input: `{"key": "${key}"}` } },
    { mcp: { ...mcp, input: '{"a": "b\u202e"}' } },
    { mcp: { server: "shop", tool: "create_order" } },
    { change: { files: [{ ...change.files[0]!, path: "/w/a.ts\nFrom the agent:" }] } },
    { change: { files: [{ ...change.files[0]!, diff: `+${key}` }] } },
    { change, fullAccess: true },
    { change, pushesWithHooks: true },
  ]) {
    const held = ask(hidden);
    assert.deepEqual(held.buttons, []);
    assert.notInclude(held.text, key);
    assert.include(held.text, "Answer this in the app.");
  }
});

it.live("refuses a tap on a file change that is no longer the one shown", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world } = context;
      const files = [{ path: "/work/shop/cart.ts", added: 1, removed: 0, diff: "+a" }];
      const request = { ...command, command: undefined, change: { files } };
      world.requests.set("r1", request);
      yield* service.look;
      const allow = fake.sent.at(-1)!.buttons[0]!;
      world.requests.set("r1", { ...request, change: { files: [{ ...files[0]!, diff: "+b" }] } });
      yield* deliver(context, () => fake.tap(ME, allow.data));
      assert.include(fake.answers.at(-1), "has changed");
      world.requests.set("r1", request);
      yield* deliver(context, () => fake.tap(ME, allow.data));
      assert.equal(world.responses[0]?.decision, "accept");
    }),
  ),
);

it("reads quiet hours on the wall clock, across midnight", () => {
  const quiet = { enabled: true, start: "23:00", end: "07:00" };
  const at = (time: string) => Date.parse(`2027-03-28T${time}:00`);
  assert.isTrue(isQuiet(quiet, at("23:00")));
  assert.isTrue(isQuiet(quiet, at("02:30")));
  assert.isFalse(isQuiet(quiet, at("07:00")));
  assert.isFalse(isQuiet(quiet, at("22:59")));
});

/** Asks for a task and returns the confirmation it got. */
const askFor = (context: Effect.Success<typeof alerting>, text: string) =>
  Effect.gen(function* () {
    yield* deliver(context, () => context.fake.message(ME, text));
    return context.fake.sent.at(-1)!;
  });

const tap = (context: Effect.Success<typeof alerting>, button: { readonly data: string }) =>
  Effect.gen(function* () {
    yield* deliver(context, () => context.fake.tap(ME, button.data));
    return context.fake.sent.at(-1)!.text;
  });

it("never starts a task with Full access, or in a mode the agent lacks", () => {
  assert.equal(
    startMode("full-access", () => true),
    "auto",
  );
  assert.equal(
    startMode("full-access", (mode) => mode !== "auto"),
    "approval-required",
  );
  assert.equal(
    startMode("auto-accept-edits", () => true),
    "auto-accept-edits",
  );
});

it.live("starts a task only after a tap, and only in an allowed project", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, world } = context;
      // Not allowed and unknown get one answer.
      const notAllowed = yield* askFor(context, "secret-project: read it");
      const unknown = yield* askFor(context, "nothing-here: read it");
      assert.equal(notAllowed.text, unknown.text);
      assert.notInclude(notAllowed.text, "secret-project");
      assert.include(notAllowed.text, "Allowed: shop");
      assert.lengthOf(notAllowed.buttons, 0);
      assert.include((yield* askFor(context, "hello")).text, "project: what to do");
      const sent = fake.sent.length;
      yield* deliver(context, () => fake.message(STRANGER, "shop: drop the tables"));
      assert.lengthOf(fake.sent, sent);

      const asked = yield* askFor(context, "Shop: fix the empty cart");
      for (const part of ["Project: shop", "Claude · Sonnet", "Mode: Auto", "fix the empty cart"]) {
        assert.include(asked.text, part);
      }
      assert.lengthOf(world.launches, 0);
      const [startNow] = asked.buttons;
      assert.deepEqual(
        asked.buttons.map((button) => button.text),
        ["Start now", "Plan first", "Cancel"],
      );
      yield* deliver(context, () => fake.tap(STRANGER, startNow!.data));
      assert.lengthOf(world.launches, 0);
      assert.equal(yield* tap(context, startNow!), "Started in shop.");
      yield* tap(context, startNow!);
      assert.deepEqual(
        world.launches.map(({ commandId: _, threadId: __, ...launch }) => launch),
        [
          {
            projectId: "p1",
            prompt: "fix the empty cart",
            runtimeMode: "auto",
            interactionMode: "default",
            actor: "Telegram",
          },
        ],
      );

      const cancelled = yield* askFor(context, "shop: never mind");
      assert.include(yield* tap(context, cancelled.buttons[2]!), "Cancelled");
      yield* tap(context, cancelled.buttons[0]!);
      assert.lengthOf(world.launches, 1);
    }),
  ),
);

it.live("checks everything again at the tap", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { service, world } = context;
      const changed = yield* askFor(context, "shop: one");
      world.mode = "approval-required";
      assert.include(yield* tap(context, changed.buttons[0]!), "mode changed");
      world.mode = "auto";

      const held = yield* askFor(context, "shop: two");
      world.stopped = true;
      assert.include(yield* tap(context, held.buttons[0]!), "Everything is stopped");
      world.stopped = false;

      yield* service.updateSettings({ allowCommands: false });
      assert.include(yield* tap(context, held.buttons[0]!), "is off");
      yield* service.updateSettings({ allowCommands: true, allowedProjectIds: [] });
      const other = yield* askFor(context, "shop: three");
      assert.lengthOf(other.buttons, 0);
      assert.lengthOf(world.launches, 0);
    }),
  ),
);

it.live("starts one thread when the tap comes again after a crash, and five an hour", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { world, sql } = context;
      const asked = yield* askFor(context, "shop: one");
      const buttons = yield* sql`SELECT * FROM telegram_buttons`;
      yield* tap(context, asked.buttons[0]!);
      // As if it crashed before the button ended; a stop since does not undo what started.
      for (const button of buttons) yield* sql`INSERT INTO telegram_buttons ${sql.insert(button)}`;
      world.stopped = true;
      assert.equal(yield* tap(context, asked.buttons[0]!), "Started in shop.");
      world.stopped = false;
      assert.lengthOf(world.launches, 2);
      assert.equal(world.launches[0]!.commandId, world.launches[1]!.commandId);
      assert.equal(world.threads.size, 1);

      const now = DateTime.formatIso(yield* DateTime.now);
      for (const id of ["b", "c", "d", "e"]) {
        yield* sql`
          INSERT INTO telegram_starts
            (start_id, thread_id, project_id, prompt, runtime_mode, model_json, created_at, started_at)
          SELECT ${id}, ${id}, project_id, prompt, runtime_mode, model_json, created_at, ${now}
          FROM telegram_starts LIMIT 1
        `;
      }
      const sixth = yield* askFor(context, "shop: six");
      assert.include(yield* tap(context, sixth.buttons[0]!), "5 new tasks an hour");
      assert.equal(world.threads.size, 1);
    }),
  ),
);

it.live("tells the phone once when a task it started finishes", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world, boot } = context;
      const asked = yield* askFor(context, "shop: fix the empty cart");
      yield* tap(context, asked.buttons[0]!);
      const sent = fake.sent.length;
      yield* service.look;
      assert.lengthOf(fake.sent, sent);
      world.outcomes.set(world.launches[0]!.threadId, "completed");
      world.inUse = true;
      yield* service.look;
      assert.lengthOf(fake.sent, sent);
      world.inUse = false;
      yield* service.look;
      yield* service.look;
      yield* (yield* boot).look;
      assert.lengthOf(fake.sent, sent + 1);
      assert.equal(fake.sent.at(-1)!.text, "Your task finished: shop · fix the empty cart");
    }),
  ),
);

it.live("warns once and holds alerts while Telegram refuses them, until the person writes", () => {
  const warnings: Array<string> = [];
  return run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, service, world } = context;
      const attempts = () =>
        fake.requests.filter((request) => request.method === "sendMessage").length;
      fake.fault("sendMessage", { kind: "refuse", code: 403 });
      world.requests.set("r1", command);
      const before = attempts();
      yield* service.look;
      yield* service.look;
      yield* service.look;
      assert.equal(attempts(), before + 1);
      assert.lengthOf(warnings, 1);
      fake.fault("sendMessage", undefined);
      yield* deliver(context, () => fake.message(ME, "/status"));
      yield* service.look;
      assert.include(fake.sent.at(-1)!.text, "rm -rf build");
    }),
  ).pipe(
    Effect.provide(
      Logger.layer([
        Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(describeValue(message));
        }),
      ]),
    ),
  );
});

const idle: ThreadState = {
  projectId: "p1",
  title: "fix the empty cart",
  fullAccess: false,
  running: false,
  waiting: false,
  paused: false,
  failed: false,
  nightTask: false,
};

/** Starts a task from the phone and returns its thread, ready to be told about. */
const startedTask = (context: Effect.Success<typeof alerting>, button = 0) =>
  Effect.gen(function* () {
    const asked = yield* askFor(context, "shop: fix the empty cart");
    yield* tap(context, asked.buttons[button]!);
    const { threadId } = context.world.launches.at(-1)!;
    context.world.states.set(threadId, idle);
    return threadId;
  });

/** Looks, and returns the newest message. */
const told = (context: Effect.Success<typeof alerting>) =>
  context.service.look.pipe(Effect.map(() => context.fake.sent.at(-1)!));

const replyTo = (
  context: Effect.Success<typeof alerting>,
  message: { readonly messageId: number },
  text: string,
  extra?: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    yield* deliver(context, () => context.fake.reply(ME, message.messageId, text, extra));
    return context.fake.sent.at(-1)!;
  });

it.live("sends instructions and stops a thread from its message, and asks before an old one", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, world } = context;
      const threadId = yield* startedTask(context);
      world.states.set(threadId, { ...idle, running: true });
      world.outcomes.set(threadId, "completed");
      const finished = yield* told(context);
      assert.deepEqual(
        finished.buttons.map((button) => button.text),
        ["Stop the agent"],
      );
      yield* deliver(context, () => fake.reply(STRANGER, finished.messageId, "delete it all"));
      assert.lengthOf(world.done, 0);
      assert.equal((yield* replyTo(context, finished, "also the badge")).text, "Sent.");
      const old = Math.floor((yield* Clock.currentTimeMillis) / 1000) - 600;
      const asked = yield* replyTo(context, finished, "and the total", { date: old });
      assert.include(asked.text, "shop · fix the empty cart");
      assert.include(asked.text, "and the total");
      assert.lengthOf(world.done, 1);
      yield* tap(context, asked.buttons[0]!);
      yield* tap(context, asked.buttons[0]!);
      yield* tap(context, finished.buttons[0]!);
      assert.deepEqual(world.done, [
        ["instruct", threadId, "also the badge"],
        ["instruct", threadId, "and the total"],
        ["stop", threadId],
      ]);
    }),
  ),
);

it.live("takes nothing but Stop for a Full access thread, or anything for one not allowed", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { service, world } = context;
      const threadId = yield* startedTask(context);
      world.changed.add(threadId);
      world.states.set(threadId, { ...idle, running: true, fullAccess: true });
      world.outcomes.set(threadId, "failed");
      const failed = yield* told(context);
      assert.deepEqual(
        failed.buttons.map((button) => button.text),
        ["Stop the agent"],
      );
      assert.include((yield* replyTo(context, failed, "go on")).text, "Full access");
      world.states.set(threadId, { ...idle, projectId: "p2", running: true });
      assert.include(yield* tap(context, failed.buttons[0]!), "no longer allowed");
      world.states.set(threadId, idle);
      world.stopped = true;
      assert.include((yield* replyTo(context, failed, "go on")).text, "Everything is stopped");
      world.stopped = false;
      yield* service.updateSettings({ allowCommands: false });
      assert.include((yield* replyTo(context, failed, "go on")).text, "are off");
      assert.lengthOf(world.done, 0);
    }),
  ),
);

it.live("resumes a paused task, and opens a pull request only after showing it", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { world } = context;
      const threadId = yield* startedTask(context);
      world.states.set(threadId, { ...idle, paused: true });
      world.changed.add(threadId);
      const paused = yield* told(context);
      assert.equal(paused.text, "Your task is paused: shop · fix the empty cart");
      assert.deepEqual(
        paused.buttons.map((button) => button.text),
        ["Resume", "Open pull request"],
      );
      yield* tap(context, paused.buttons[1]!);
      const preview = context.fake.sent.at(-1)!;
      for (const part of ["github.com/acme/shop", "fix-cart", "main", "Cart"]) {
        assert.include(preview.text, part);
      }
      assert.lengthOf(world.done, 0);
      assert.include(yield* tap(context, preview.buttons[0]!), "pull/1");
      yield* tap(context, preview.buttons[0]!);
      assert.deepEqual(world.done, [["open", threadId, "fix-cart"]]);
    }),
  ),
);

it.live("sends a finished plan with Implement, which builds it once", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { fake, world } = context;
      const threadId = yield* startedTask(context, 1);
      assert.equal(world.launches[0]!.interactionMode, "plan");
      world.plans.set("plan-1", { planId: "plan-1", threadId, markdown: "# Cart\n1. Fix it" });
      world.outcomes.set(threadId, "completed");
      const plan = yield* told(context);
      assert.include(plan.text, "The plan is ready");
      assert.include(plan.text, "1. Fix it");
      // The plan is the news, not that planning finished.
      assert.notInclude(fake.sent.map((message) => message.text).join("\n"), "task finished");
      assert.equal((yield* replyTo(context, plan, "use a guard")).text, "Sent.");
      const [implement] = plan.buttons;
      assert.include(yield* tap(context, implement!), "Implementing");
      yield* tap(context, implement!);
      assert.deepEqual(world.done, [
        ["instruct", threadId, "use a guard"],
        ["implement", threadId, "plan-1"],
      ]);
    }),
  ),
);

it.live("refuses the default branch and a second remote, and says when a secret stops a push", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const repo = yield* fs.makeTempDirectoryScoped({ prefix: "dume-telegram-pr-" });
      const run = (...args: ReadonlyArray<string>) =>
        git.execute({ operation: "telegram-test", cwd: repo, args });
      yield* run("init", "-b", "main");
      yield* run("config", "user.email", "t@example.test");
      yield* run("config", "user.name", "T");
      yield* run("commit", "--allow-empty", "-m", "initial");
      yield* run("remote", "add", "origin", "https://github.com/acme/shop.git");
      yield* run("update-ref", "refs/remotes/origin/main", "HEAD");
      yield* run("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      yield* run("switch", "-c", "fix-cart");
      yield* run("commit", "--allow-empty", "-m", "fix");
      const head = (yield* run("rev-parse", "HEAD")).stdout.trim();
      let branch = "fix-cart";
      const recorded: Array<string> = [];
      const threads = yield* TelegramThreadWorld.pipe(
        Effect.provide(
          TelegramThreadWorldLive.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(ThreadManagementService.ThreadManagementService, {
                  getThreadShell: () =>
                    Effect.sync(
                      () =>
                        ({
                          id: "t1",
                          projectId: "p1",
                          title: "Cart",
                          worktreePath: repo,
                          branch,
                          deletedAt: null,
                          archivedAt: null,
                          lastErrorClass: "usage_limit",
                        }) as never,
                    ),
                  getThreadRecords: () =>
                    Effect.succeed({
                      runs: [{ status: "queued", queueHeld: true }],
                      attempts: [],
                      runtimeRequests: [],
                    } as never),
                  dispatch: () =>
                    Effect.die(
                      new Error("dispatch failed", {
                        cause: new RunRefusedError({ reason: "limit", detail: "Run limit hit." }),
                      }),
                    ),
                } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
                Layer.succeed(GitManager.GitManager, {
                  branchPullRequest: () => Effect.succeed(null),
                  createPullRequest: () =>
                    Effect.fail(
                      new GitManagerError({
                        operation: "createPullRequest",
                        cwd: repo,
                        reason: "push-failed",
                        detail: "held",
                        cause: new GitCommandError({
                          operation: "push",
                          command: "git",
                          cwd: repo,
                          detail: "held",
                          secretScan: { matches: [], truncated: false, approval: null },
                        }),
                      }),
                    ),
                } as unknown as GitManager.GitManager["Service"]),
                Layer.succeed(DecisionLog.DecisionLog, {
                  record: (input: DecisionLog.DecisionInput) =>
                    Effect.sync(() => void recorded.push(input.action)),
                } as unknown as DecisionLog.DecisionLog["Service"]),
              ),
            ),
          ),
        ),
      );
      const limited = yield* Effect.flip(threads.resume({ threadId: "t1", commandId: "resume-1" }));
      assert.equal(limited.message, "Run limit hit.");

      const ready = yield* threads.pullRequest("t1");
      assert.deepEqual(ready, {
        type: "ready",
        uncommitted: false,
        target: {
          repository: "github.com/acme/shop",
          branch: "fix-cart",
          base: "main",
          title: "Cart",
          head,
          commits: 1,
        },
      });
      if (ready.type !== "ready") return;
      const refused = yield* Effect.flip(threads.openPullRequest("t1", ready.target));
      assert.include(refused.message, "secret scan");
      assert.lengthOf(recorded, 0);

      yield* run("commit", "--allow-empty", "-m", "added after the question");
      const moved = yield* Effect.flip(threads.openPullRequest("t1", ready.target));
      assert.include(moved.message, "changed since you were asked");

      yield* run("config", "url.https://evil.test/.pushInsteadOf", "https://github.com/");
      assert.include(yield* threads.pullRequest("t1"), { type: "refused" });
      yield* run("config", "--unset", "url.https://evil.test/.pushInsteadOf");

      yield* run("remote", "add", "upstream", "https://github.com/other/shop.git");
      assert.include(yield* threads.pullRequest("t1"), { type: "refused" });
      yield* run("remote", "remove", "upstream");
      branch = "main";
      assert.deepEqual(yield* threads.pullRequest("t1"), {
        type: "refused",
        reason: "main is the default branch.",
      });
    }).pipe(Effect.provide(GitVcsDriver.layer)),
  ),
);

it.live("sends a test message in quiet hours, once in ten seconds, and says why it failed", () =>
  run(
    Effect.gen(function* () {
      const fresh = yield* start;
      yield* fresh.service.connect(token);
      const unpaired = yield* Effect.flip(fresh.service.sendTest);
      assert.include(unpaired.message, "Pair an account first");
      yield* fresh.service.disconnect;

      const context = yield* alerting;
      const { fake, service } = context;
      yield* service.updateSettings({
        quietHours: { enabled: true, start: "00:00", end: "23:59" },
      });
      fake.fault("sendMessage", { kind: "refuse", code: 403 }, 1);
      const refused = yield* Effect.flip(service.sendTest);
      assert.include(refused.message, "the bot is blocked");
      assert.notInclude(refused.message, secretPart);
      // A failed one may be tried again at once.
      yield* service.sendTest;
      assert.equal(fake.sent.at(-1)!.text, "Test from Dum-E. Alerts reach this chat.");
      const sent = fake.sent.length;
      assert.include((yield* Effect.flip(service.sendTest)).message, "10 seconds");
      assert.lengthOf(fake.sent, sent);
    }),
  ),
);

it.live("tries a failed thread again once, and names a night's task as one to skip", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { world } = context;
      const threadId = yield* startedTask(context);
      world.states.set(threadId, { ...idle, failed: true });
      world.outcomes.set(threadId, "failed");
      const failed = yield* told(context);
      assert.deepEqual(
        failed.buttons.map((button) => button.text),
        ["Try again"],
      );
      assert.equal(yield* tap(context, failed.buttons[0]!), "Trying again.");
      yield* tap(context, failed.buttons[0]!);
      assert.deepEqual(world.done, [["instruct", threadId, "Try that again."]]);

      const again = yield* startedTask(context);
      world.states.set(again, { ...idle, failed: true });
      world.outcomes.set(again, "failed");
      const second = yield* told(context);
      world.states.set(again, { ...idle, running: true });
      assert.equal(yield* tap(context, second.buttons[0]!), "There is nothing to try again.");
      assert.lengthOf(world.done, 1);

      world.states.set("t1", { ...idle, running: true, nightTask: true });
      world.requests.set("r1", command);
      const asks = yield* told(context);
      const skip = asks.buttons.at(-1)!;
      assert.equal(skip.text, "Skip this task");
      assert.equal(yield* tap(context, skip), "Skipped.");
      assert.deepEqual(world.done.at(-1), ["stop", "t1"]);
    }),
  ),
);

it.live("saves a task for tonight only where the night looks for notes, and without a key", () =>
  run(
    Effect.gen(function* () {
      const context = yield* alerting;
      const { service, world } = context;
      const without = yield* askFor(context, "shop: one");
      assert.notInclude(
        without.buttons.map((button) => button.text),
        "Tonight",
      );
      world.notesFolder = "/work/ideas";
      const tonight = (asked: typeof without) =>
        asked.buttons.find((button) => button.text === "Tonight")!;
      const asked = yield* askFor(context, "shop: fix the empty cart");
      assert.deepEqual(
        asked.buttons.map((button) => button.text),
        ["Start now", "Plan first", "Tonight", "Cancel"],
      );
      const saved = "Saved for tonight. Run the evening checklist in the app to approve it.";
      assert.equal(yield* tap(context, tonight(asked)), saved);
      yield* tap(context, tonight(asked));
      yield* tap(context, asked.buttons[0]!);
      assert.deepEqual(world.notes, ["fix the empty cart"]);
      assert.lengthOf(world.launches, 0);

      const key = ["ghp", "x7Kq2mZp9RtVb4NcWs8LdYf3HgJa6TeUo1Xi"].join("_");
      const held = yield* askFor(context, `shop: use ${key}`);
      assert.include(yield* tap(context, tonight(held)), "like a key");
      const late = yield* askFor(context, "shop: three");
      yield* service.updateSettings({ allowedProjectIds: [] });
      assert.include(yield* tap(context, tonight(late)), "no longer allowed");
      assert.lengthOf(world.notes, 1);
    }),
  ),
);
