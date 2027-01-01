import { assert, it } from "@effect/vitest";
import { ThreadId } from "@dume/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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
      // Its sweep finds nothing left to stop, which must not clear what the first one ended.
      yield* gate.record({ stoppedThreadIds: [], heldMessages: 0, failures: [] });
      assert.equal((yield* gate.current)?.report?.heldMessages, 1);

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

  it.effect("saves what came with a stop together with it, or with one already in force", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const gate = yield* restarted;
      yield* sql`CREATE TABLE asked (id INTEGER)`;
      const saved = sql`SELECT stopped_by FROM run_stop`;
      const broken = yield* gate
        .stop("Telegram", sql`INSERT INTO nowhere VALUES (1)`)
        .pipe(Effect.flip);
      assert.include(broken.message, "could not be saved");
      assert.lengthOf(yield* saved, 0);
      yield* gate.release;
      yield* gate.stop("Telegram", sql`INSERT INTO asked VALUES (1)`);
      yield* gate.stop("Telegram", sql`INSERT INTO asked VALUES (2)`);
      assert.lengthOf(yield* saved, 1);
      assert.lengthOf(yield* sql`SELECT * FROM asked`, 2);
      yield* gate.release;
    }),
  );

  it.effect("runs stop hooks before the stop returns, and counts the stops", () =>
    Effect.gen(function* () {
      const gate = yield* restarted;
      yield* gate.release;
      const seen: Array<boolean> = [];
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* gate.onStop(Effect.die("a broken hook does not stop the others"));
          yield* gate.onStop(
            Effect.map(gate.current, (stop) => {
              seen.push(stop !== null);
            }),
          );
          yield* gate.stop("test");
          assert.deepEqual(seen, [true]);
          yield* gate.release;
        }),
      );
      yield* gate.stop("test");
      assert.deepEqual(seen, [true]);
      assert.equal(yield* gate.stops, 2);
      yield* gate.release;
    }),
  );

  it.effect("does not wait for a hook that hangs", () =>
    Effect.gen(function* () {
      const gate = yield* restarted;
      yield* gate.release;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* gate.onStop(Effect.never);
          const stopping = yield* Effect.forkChild(gate.stop("test"));
          yield* TestClock.adjust("11 seconds");
          assert.equal((yield* Fiber.join(stopping)).stoppedBy, "test");
        }),
      );
      yield* gate.release;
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
