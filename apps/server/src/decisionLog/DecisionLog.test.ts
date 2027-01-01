import { assert, it } from "@effect/vitest";
import { AuthSessionId, ProjectId, ThreadId } from "@dume/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { DecisionActor, sessionActor } from "./DecisionActor.ts";
import * as DecisionLog from "./DecisionLog.ts";

const layer = DecisionLog.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

// Built at run time, so that push protection never sees a key in this file.
const token = `ghp_${"a1B2c3D4e5F6".repeat(3)}`;
const privateKeyLine = (edge: string) => `-----${edge} PRIVATE KEY-----`;

const record = (input: Partial<DecisionLog.DecisionInput> & { readonly action: string }) =>
  Effect.gen(function* () {
    const log = yield* DecisionLog.DecisionLog;
    yield* log.record({ kind: "approval", outcome: "denied", ...input });
    yield* log.drain;
  });

const entries = Effect.gen(function* () {
  const log = yield* DecisionLog.DecisionLog;
  return (yield* log.list({})).entries;
});

it.layer(layer)("removes keys before saving", (it) => {
  it.effect("from every text field, and before it cuts", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // A key that starts just before the cut would otherwise leave its first half behind.
      yield* record({
        action: `${"x".repeat(1_990)} ${token}`,
        answer: `${privateKeyLine("BEGIN")}\nbodybody\n${privateKeyLine("END")}\nafter`,
        rule: `rule ${token}`,
        saidToBe: `agent ${token}`,
        actor: { kind: "rule", name: `name ${token}` },
      });
      const saved = JSON.stringify(yield* sql`SELECT * FROM decision_log`);
      assert.notInclude(saved, "ghp_");
      assert.notInclude(saved, "bodybody");
      const [entry] = yield* entries;
      assert.isTrue(entry!.shortened);
      assert.include(entry!.answer, "after");
    }),
  );
});

it.layer(layer)("who decided", (it) => {
  it.effect("comes from the entry point and is otherwise not known", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO auth_sessions (session_id, subject, scopes, method, client_label, client_device_type, issued_at, expires_at)
        VALUES ('phone', 'device', '[]', 'bearer-access-token', 'Phone', 'mobile', '2027-01-01', '2028-01-01')
      `;
      yield* record({ action: "nobody said" });
      yield* TestClock.adjust("1 second");
      yield* record({ action: "a client" }).pipe(
        Effect.provideService(
          DecisionActor,
          sessionActor({ subject: "device", sessionId: AuthSessionId.make("phone") }),
        ),
      );
      yield* TestClock.adjust("1 second");
      yield* record({ action: "an agent" }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          thread: { threadId: ThreadId.make("agent-thread") },
          client: undefined,
        } as McpInvocationContext.McpInvocationScope),
      );
      assert.deepEqual(
        (yield* entries).map((entry) => [entry.action, entry.actor.kind, entry.actor.name]),
        [
          ["an agent", "agent", null],
          ["a client", "client", "Phone"],
          ["nobody said", "unknown", null],
        ],
      );
    }),
  );
});

it.layer(layer)("limits", (it) => {
  it.effect("counts a block repeated within a minute", () =>
    Effect.gen(function* () {
      const block = record({
        kind: "deny_list",
        outcome: "blocked",
        action: "git push --force",
        rule: "Deny list: Force push",
        threadId: ThreadId.make("blocked"),
      });
      yield* block;
      yield* TestClock.adjust("30 seconds");
      yield* block;
      yield* TestClock.adjust("2 minutes");
      yield* block;
      assert.deepEqual(
        (yield* entries).map((entry) => entry.count),
        [1, 2],
      );
    }),
  );

  it.effect("keeps a year and 20,000 entries, a page of 100 at a time", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const log = yield* DecisionLog.DecisionLog;
      yield* sql`DELETE FROM decision_log`;
      yield* TestClock.setTime(Date.parse("2027-01-01T00:00:00.000Z"));
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20001)
        INSERT INTO decision_log (at, last_at, kind, outcome, action, shortened, actor_kind, count, project_id)
        SELECT '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', 'stop', 'stopped', i, 0, 'unknown', 1, 'p' FROM n
      `;
      yield* record({ action: "too old", projectId: ProjectId.make("p") });
      yield* sql`UPDATE decision_log SET at = '2025-12-31T00:00:00.000Z' WHERE action = 'too old'`;
      yield* log.prune;
      const [left] = yield* sql<{ total: number; old: number }>`
        SELECT COUNT(*) AS "total", SUM(action = 'too old') AS "old" FROM decision_log
      `;
      assert.deepEqual(left, { total: 20_000, old: 0 });
      const first = yield* log.list({ kind: "stop" });
      assert.lengthOf(first.entries, 100);
      const second = yield* log.list({ kind: "stop", cursor: first.nextCursor! });
      assert.equal(second.entries[0]!.id, first.entries.at(-1)!.id - 1);
    }),
  );

  it.effect("a save that fails does not fail the decision", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TABLE decision_log`;
      yield* record({ action: "still decided" });
    }),
  );
});
