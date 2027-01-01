import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@dume/contracts/baseSchemas";
import { type RunStop, RunStopError } from "@dume/contracts/runStop";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RunGate from "./RunGate.ts";
import * as RunStopService from "./RunStopService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const stop: RunStop = { stoppedAt: "2026-12-31T10:00:00.000Z", stoppedBy: "test" };

/** The service over a fake gate, with no thread to stop. `sweeps()` counts session closes. */
const makeService = (
  gate: Partial<RunGate.RunGate["Service"]>,
  threads?: {
    readonly ids: ReadonlyArray<ThreadId>;
    readonly service: unknown;
  },
) => {
  let sweeps = 0;
  return RunStopService.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(RunGate.RunGate, {
          check: Effect.void,
          current: Effect.succeed(stop),
          changes: Stream.empty,
          stops: Effect.succeed(0),
          onStop: () => Effect.void,
          stop: () => Effect.succeed(stop),
          record: () => Effect.void,
          release: Effect.void,
          ...gate,
        }),
        Layer.succeed(EffectOutbox.EffectOutboxV2, {
          hasPendingRestartContinuation: () => Effect.succeed(false),
        } as unknown as EffectOutbox.EffectOutboxV2["Service"]),
        Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          getRecoveryThreadIds: (kind: string) =>
            Effect.succeed(kind === "runtime" ? (threads?.ids ?? []) : []),
          getLimitRecoveryCandidates: () => Effect.succeed([]),
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
        Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, {
          closeAll: Effect.sync(() => {
            sweeps++;
            return [];
          }),
        } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
        Layer.succeed(
          ThreadManagementService.ThreadManagementService,
          (threads?.service ?? {}) as ThreadManagementService.ThreadManagementService["Service"],
        ),
        NodeCrypto.layerSecureRandom,
        ServerSettings.layerTest(),
        SqlitePersistence.layerMemory,
      ),
    ),
    Effect.map((service) => ({ service, sweeps: () => sweeps })),
  );
};

const fails = (message: string) => Effect.fail(new RunStopError({ message }));

it.effect("reports what stopped unless the stop could not be saved at all", () =>
  Effect.gen(function* () {
    const recordFails = yield* makeService({ record: () => fails("counts not saved") });
    assert.isEmpty((yield* recordFails.service.stop("test")).report.failures);

    const laterSaved = yield* makeService({ stop: () => fails("not saved") });
    assert.isEmpty((yield* laterSaved.service.stop("test")).report.failures);

    const bothFail = yield* makeService({
      stop: () => fails("not saved"),
      record: () => fails("counts not saved"),
    });
    const error = yield* bothFail.service.stop("test").pipe(Effect.flip);
    assert.equal(error.message, "not saved");
    assert.equal(bothFail.sweeps(), 1);
  }).pipe(Effect.scoped),
);

it.effect("hands what came with a stop on to be saved with it", () =>
  Effect.gen(function* () {
    let saved = 0;
    const { service } = yield* makeService({
      stop: (_from, alongside = Effect.void) => alongside.pipe(Effect.orDie, Effect.as(stop)),
    });
    yield* service.stop(
      "Telegram",
      Effect.sync(() => (saved += 1)),
    );
    assert.equal(saved, 1);
  }).pipe(Effect.scoped),
);

it.effect("sweeps nothing at startup while the saved stop cannot be read", () =>
  Effect.gen(function* () {
    const unreadable = yield* makeService({
      current: Effect.succeed({ ...stop, unreadable: true }),
      stop: () => Effect.die("nothing may be written"),
    });
    yield* unreadable.service.finishStop;
    assert.equal(unreadable.sweeps(), 0);
  }).pipe(Effect.scoped),
);

it.effect("reports a remote task whose stop is not confirmed", () =>
  Effect.gen(function* () {
    const parent = ThreadId.make("thread:parent");
    const task = (id: string, stoppedThere: boolean) => ({
      status: "interrupted",
      result: null,
      remoteChild: { threadId: ThreadId.make(id), stoppedThere },
    });
    const { service } = yield* makeService(
      {},
      {
        ids: [parent],
        service: {
          getThreadRecords: () =>
            Effect.succeed({
              thread: { deletedAt: null, activeProviderThreadId: null },
              runs: [{ status: "queued" }],
              providerThreads: [],
              turnItems: [],
              runtimeRequests: [],
              subagents: [task("remote:confirmed", true), task("remote:unreached", false)],
            }),
          dispatch: () => Effect.void,
        },
      },
    );
    // The wait for a confirmation gives up.
    const result = yield* service.stop("test").pipe(Effect.forkScoped);
    yield* TestClock.adjust("1 minute");
    assert.deepEqual(
      (yield* Fiber.join(result)).report.failures.map((failure) => failure.id),
      ["remote:unreached"],
    );
  }).pipe(Effect.scoped),
);

it.effect("does not stop an already stopped thread again at startup", () =>
  Effect.gen(function* () {
    let stops = 0;
    const { service } = yield* makeService(
      {},
      {
        ids: [ThreadId.make("thread:held")],
        service: {
          getThreadRecords: () =>
            Effect.succeed({
              thread: { deletedAt: null, activeProviderThreadId: null, pullRequests: [] },
              runs: [{ status: "queued", queueHeld: true }],
              providerThreads: [],
              turnItems: [],
              runtimeRequests: [],
              subagents: [],
            }),
          dispatch: () => Effect.sync(() => stops++),
        },
      },
    );
    yield* service.finishStop;
    assert.equal(stops, 0);
  }).pipe(Effect.scoped),
);
