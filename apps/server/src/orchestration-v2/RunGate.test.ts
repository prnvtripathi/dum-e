import { assert, it } from "@effect/vitest";
import { ThreadId } from "@dume/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as RunGate from "./RunGate.ts";

const restarted = RunGate.make;

it.layer(SqlitePersistence.layerMemory)("RunGate", (it) => {
  it.effect("keeps the stop, its first time and its counts until released", () =>
    Effect.gen(function* () {
      const gate = yield* restarted;
      yield* gate.check;
      yield* gate.release;

      const first = yield* gate.stop("MacBook");
      yield* gate.record({
        stoppedThreadIds: [ThreadId.make("thread:one")],
        heldMessages: 1,
        failures: [],
      });
      const second = yield* gate.stop("the command line");
      assert.equal(second.stoppedAt, first.stoppedAt);
      assert.equal(second.stoppedBy, "MacBook");

      // A second server start reads the saved stop before it does anything.
      const reopened = yield* restarted;
      const refusal = yield* reopened.check.pipe(Effect.flip);
      assert.include(refusal.message, "MacBook");
      assert.deepEqual((yield* reopened.current)?.report?.stoppedThreadIds, [
        ThreadId.make("thread:one"),
      ]);

      yield* reopened.release;
      yield* reopened.release;
      yield* reopened.check;
      yield* (yield* restarted).check;
    }),
  );

  it.effect("reads the stop again when one read fails", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      let reads = 0;
      const flaky = new Proxy(sql, {
        apply: (target, self, args) =>
          reads++ === 0 ? Effect.fail("busy") : Reflect.apply(target, self, args),
      });
      const gate = yield* TestClock.withLive(
        restarted.pipe(Effect.provideService(SqlClient.SqlClient, flaky)),
      );
      yield* gate.check;
    }),
  );

  it.effect("counts a stop it cannot read as stopped, and says so", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO run_stop (id, stopped_at, stopped_by, report_json)
        VALUES (1, '2026-12-31T23:41:00.000Z', 'MacBook', 'not json')
      `;
      const gate = yield* TestClock.withLive(restarted);
      const refusal = yield* gate.check.pipe(Effect.flip);
      assert.include(refusal.message, "could not be read");
      assert.isTrue((yield* gate.current)?.unreadable);
      yield* gate.release;
      yield* (yield* restarted).check;
    }),
  );
});
