import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { type RunStop, RunStopError } from "@dume/contracts/runStop";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RunGate from "./RunGate.ts";
import * as RunStopService from "./RunStopService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const stop: RunStop = { stoppedAt: "2026-12-31T10:00:00.000Z", stoppedBy: "test" };

/** The service over a fake gate, with no thread to stop. `sweeps()` counts session closes. */
const makeService = (gate: Partial<RunGate.RunGate["Service"]>) => {
  let sweeps = 0;
  return RunStopService.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(RunGate.RunGate, {
          check: Effect.void,
          current: Effect.succeed(stop),
          changes: Stream.empty,
          stop: () => Effect.succeed(stop),
          record: () => Effect.void,
          release: Effect.void,
          ...gate,
        }),
        Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          getRecoveryThreadIds: () => Effect.succeed([]),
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
          {} as ThreadManagementService.ThreadManagementService["Service"],
        ),
        NodeCrypto.layerSecureRandom,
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
