import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NetService from "@dume/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as WorktreePorts from "./WorktreePorts.ts";
import { makeCheckouts } from "./WorktreePorts.testkit.ts";

/** The service over a real database, with only the ports the predicate allows being free. */
const layerWith = (
  isFree: (port: number) => boolean = () => true,
  database: typeof SqlitePersistence.layerMemory = SqlitePersistence.layerMemory,
) =>
  Layer.effect(WorktreePorts.WorktreePorts, WorktreePorts.make).pipe(
    Layer.provide(
      Layer.succeed(NetService.NetService, {
        ...NetService.make(),
        isPortAvailableOnLoopback: (port) => Effect.sync(() => isFree(port)),
      }),
    ),
    Layer.provideMerge(database),
    Layer.provideMerge(NodeServices.layer),
  );

const portFor = (directory: string) =>
  Effect.flatMap(WorktreePorts.WorktreePorts, (ports) => ports.portFor(directory));

it.effect("gives a worktree one port block, however its folder is spelled", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const checkouts = yield* makeCheckouts();
    const worktree = yield* checkouts.addWorktree("feature");
    const link = path.join(checkouts.root, "link");
    yield* fileSystem.symlink(worktree, link);
    const nested = path.join(worktree, "packages", "web");
    yield* fileSystem.makeDirectory(nested, { recursive: true });

    const port = yield* portFor(worktree);
    assert.isDefined(port);
    assert.isTrue(port! >= 20_000 && port! <= 23_990 && port! % 10 === 0);
    for (const spelling of [`${worktree}/`, link, nested]) {
      assert.equal(yield* portFor(spelling), port, spelling);
    }
    // macOS and Windows open a folder under any letter case.
    const upper = path.join(checkouts.root, "FEATURE");
    if (yield* fileSystem.exists(upper)) assert.equal(yield* portFor(upper), port);
  }).pipe(Effect.scoped, Effect.provide(layerWith())),
);

it.effect("gives no port to the main folder, a plain folder, or a submodule", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const checkouts = yield* makeCheckouts();
    const plain = path.join(checkouts.root, "plain");
    yield* fileSystem.makeDirectory(plain);
    const source = path.join(checkouts.root, "source");
    yield* checkouts.git(checkouts.root, "clone", "--quiet", checkouts.main, source);
    yield* checkouts.git(
      checkouts.main,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "--quiet",
      source,
      "vendored",
    );

    for (const directory of [
      checkouts.main,
      plain,
      path.join(checkouts.main, "vendored"),
      path.join(checkouts.root, "missing"),
    ]) {
      assert.isUndefined(yield* portFor(directory), directory);
    }
  }).pipe(Effect.scoped, Effect.provide(layerWith())),
);

it.effect("hands out one answer to requests made at the same moment", () =>
  Effect.gen(function* () {
    const checkouts = yield* makeCheckouts();
    const first = yield* checkouts.addWorktree("first");
    const second = yield* checkouts.addWorktree("second");

    const ports = yield* Effect.forEach([first, second, first, second], portFor, {
      concurrency: "unbounded",
    });
    assert.equal(ports[0], ports[2]);
    assert.equal(ports[1], ports[3]);
    assert.notEqual(ports[0], ports[1]);
  }).pipe(
    Effect.scoped,
    // Only two blocks are free, so both worktrees compete for the same ones.
    Effect.provide(layerWith((port) => port < 20_020)),
  ),
);

it.effect("skips busy and owned blocks, and reuses the block of a folder that is gone", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const checkouts = yield* makeCheckouts();
    const first = yield* checkouts.addWorktree("first");
    const second = yield* checkouts.addWorktree("second");
    const third = yield* checkouts.addWorktree("third");

    // One busy port spoils the block at 20000, leaving 20010 and 20020.
    const firstPort = yield* portFor(first);
    const secondPort = yield* portFor(second);
    assert.sameMembers([firstPort, secondPort], [20_010, 20_020]);
    assert.isUndefined(yield* portFor(third));

    yield* fileSystem.remove(first, { recursive: true });
    assert.equal(yield* portFor(third), firstPort);
    assert.equal(yield* portFor(second), secondPort);
  }).pipe(Effect.scoped, Effect.provide(layerWith((port) => port !== 20_005 && port < 20_030))),
);

it.effect("keeps a saved port after a restart, without checking it again", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const checkouts = yield* makeCheckouts();
    const worktree = yield* checkouts.addWorktree("feature");
    const database = SqlitePersistence.layerFromPath(
      path.join(checkouts.root, "state.sqlite"),
    ).pipe(Layer.provide(NodeServices.layer), Layer.orDie);

    const before = yield* portFor(worktree).pipe(Effect.provide(layerWith(() => true, database)));
    const after = yield* portFor(worktree).pipe(
      Effect.provide(Layer.fresh(layerWith(() => false, database))),
    );
    assert.isDefined(before);
    assert.equal(after, before);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("leaves the port out when it cannot be saved", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const checkouts = yield* makeCheckouts();
    const worktree = yield* checkouts.addWorktree("feature");
    yield* sql`DROP TABLE worktree_ports`;
    assert.isUndefined(yield* portFor(worktree));
  }).pipe(Effect.scoped, Effect.provide(layerWith())),
);

it.effect("takes a block no one owns before the block of a folder that seems gone", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const checkouts = yield* makeCheckouts();
    const worktree = yield* checkouts.addWorktree("feature");
    // Every block but the last belongs to a folder that cannot be seen, as on an unmounted disk.
    yield* sql.withTransaction(
      Effect.forEach(
        Array.from({ length: 399 }, (_, block) => block),
        (block) => sql`
          INSERT INTO worktree_ports (worktree_path, base_port)
          VALUES (${`${checkouts.root}/unmounted-${block}`}, ${20_000 + block * 10})
        `,
        { discard: true },
      ),
    );

    assert.equal(yield* portFor(worktree), 23_990);
  }).pipe(Effect.scoped, Effect.provide(layerWith())),
);

it.live("goes on without a port while the database stays locked", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const checkouts = yield* makeCheckouts();
    const worktree = yield* checkouts.addWorktree("feature");
    const file = path.join(checkouts.root, "state.sqlite");
    const database = SqlitePersistence.layerFromPath(file).pipe(
      Layer.provide(NodeServices.layer),
      Layer.orDie,
    );

    yield* Effect.gen(function* () {
      const lock = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(file)),
        (connection) => Effect.sync(() => connection.close()),
      );
      lock.exec("BEGIN IMMEDIATE");
      // SQLite itself would hold the write for five seconds.
      const answer = yield* portFor(worktree).pipe(Effect.timeoutOption("3 seconds"));
      lock.exec("ROLLBACK");
      assert.deepEqual(answer, Option.some(undefined));
    }).pipe(Effect.scoped, Effect.provide(layerWith(() => true, database)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
