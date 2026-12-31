/**
 * Gives each linked worktree ten ports of its own, so two of them can run dev servers at once.
 * A block is chosen once and saved by the worktree's real path, so it survives restarts.
 *
 * @module WorktreePorts
 */
// oxlint-disable effecttsgo/node-builtin-import -- Only the native realpath restores on-disk letter case.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NetService from "@dume/shared/Net";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { linkedAdminDir } from "../vcs/worktreeRemoval.ts";

/** Holds the first port of the worktree's block in its terminals and agents. */
export const WORKTREE_PORT_ENV = "DUME_WORKTREE_PORT";

// Below the ranges macOS and Linux hand out themselves, and clear of Dum-E's own ports.
const FIRST_PORT = 20_000;
const BLOCK_SIZE = 10;
const BLOCK_COUNT = 400;
// A terminal or agent waits no longer than this, such as on a locked database.
const LOOKUP_TIMEOUT = "1500 millis";

export class WorktreePorts extends Context.Service<
  WorktreePorts,
  {
    /**
     * The first port of the linked worktree holding `directory`. Undefined for a main folder or a
     * folder outside Git, and when no port could be chosen: it never stops the caller.
     */
    readonly portFor: (directory: string) => Effect.Effect<number | undefined>;
  }
>()("dume/workspace/WorktreePorts") {}

const realPath = (directory: string) =>
  Effect.callback<string, NodeJS.ErrnoException>((resume) => {
    NodeFS.realpath.native(directory, (error, resolved) => {
      resume(error ? Effect.fail(error) : Effect.succeed(resolved));
    });
  });

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const net = yield* NetService.NetService;
  // One search at a time: two would see each other's port probes as busy ports.
  const choosing = yield* Semaphore.make(1);
  const lookups = yield* Effect.scope;

  /** The real path of the linked worktree that holds `directory`, if one does. */
  const findWorktree = Effect.fn("WorktreePorts.findWorktree")(function* (directory: string) {
    let current = yield* realPath(directory);
    while (!(yield* fileSystem.exists(path.join(current, ".git")))) {
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
    const adminDir = yield* linkedAdminDir(current).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    // Submodules and separate Git directories also have a `.git` file, but no `commondir`.
    return Option.isSome(adminDir) &&
      (yield* fileSystem.exists(path.join(adminDir.value, "commondir")))
      ? current
      : undefined;
  });

  const savedPort = (worktree: string) =>
    sql<{ readonly port: number }>`
      SELECT base_port AS "port" FROM worktree_ports WHERE worktree_path = ${worktree}
    `.pipe(Effect.map((rows) => rows[0]?.port));

  const isBlockFree = (base: number) =>
    Effect.forEach(
      Array.from({ length: BLOCK_SIZE }, (_, offset) => base + offset),
      net.isPortAvailableOnLoopback,
      { concurrency: "unbounded" },
    ).pipe(Effect.map((free) => free.every(Boolean)));

  const choosePort = Effect.fn("WorktreePorts.choosePort")(function* (worktree: string) {
    // Another request may have saved it while this one waited.
    const saved = yield* savedPort(worktree);
    if (saved !== undefined) return saved;

    const owners = new Map(
      (yield* sql<{ readonly worktree: string; readonly port: number }>`
        SELECT worktree_path AS "worktree", base_port AS "port" FROM worktree_ports
      `).map((row) => [row.port, row.worktree]),
    );
    const start =
      NodeCrypto.createHash("sha256").update(worktree).digest().readUInt32BE(0) % BLOCK_COUNT;
    const blocks = Array.from(
      { length: BLOCK_COUNT },
      (_, step) => FIRST_PORT + ((start + step) % BLOCK_COUNT) * BLOCK_SIZE,
    );
    // Blocks no one owns come first: a folder can only seem gone, as on an unmounted disk.
    for (const base of [
      ...blocks.filter((block) => !owners.has(block)),
      ...blocks.filter((block) => owners.has(block)),
    ]) {
      const owner = owners.get(base);
      // An owner that cannot be checked keeps its block.
      if (
        owner !== undefined &&
        (yield* fileSystem.exists(owner).pipe(Effect.orElseSucceed(() => true)))
      ) {
        continue;
      }
      if (!(yield* isBlockFree(base))) continue;
      if (owner !== undefined) {
        yield* sql`
          DELETE FROM worktree_ports WHERE base_port = ${base} AND worktree_path = ${owner}
        `;
      }
      yield* sql`
        INSERT OR IGNORE INTO worktree_ports (worktree_path, base_port) VALUES (${worktree}, ${base})
      `;
      // Read back, so a server sharing this database cannot make two answers.
      const port = yield* savedPort(worktree);
      if (port !== undefined) return port;
    }
    yield* Effect.logWarning("No block of ports is free for this worktree.", { worktree });
    return undefined;
  });

  const lookUp = Effect.fn("WorktreePorts.lookUp")(function* (directory: string) {
    const worktree = yield* findWorktree(directory);
    if (worktree === undefined) return undefined;
    return (yield* savedPort(worktree)) ?? (yield* choosing.withPermit(choosePort(worktree)));
  });

  const portFor = Effect.fn("WorktreePorts.portFor")(
    function* (directory: string) {
      // In its own fiber, so giving up does not wait for a statement SQLite is still holding.
      const lookup = yield* Effect.forkIn(lookUp(directory), lookups);
      const answer = yield* Fiber.join(lookup).pipe(
        Effect.interruptible,
        Effect.timeoutOption(LOOKUP_TIMEOUT),
      );
      if (Option.isSome(answer)) return answer.value;
      yield* Effect.logWarning("Timed out choosing a worktree port.", { directory });
      return undefined;
    },
    (effect, directory) =>
      Effect.catchCause(effect, (cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning("Could not give this folder a worktree port.", {
              directory,
              cause,
            }).pipe(Effect.as(undefined)),
      ),
  );

  return WorktreePorts.of({ portFor });
});

export const layer = Layer.effect(WorktreePorts, make).pipe(Layer.provide(NetService.layer));
