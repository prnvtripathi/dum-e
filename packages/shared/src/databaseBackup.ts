// oxlint-disable effecttsgo/node-builtin-import -- the service launcher uses this without Effect, and must survive unloadable server versions
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export const DB_FILE_SUFFIXES = ["", "-wal", "-shm"] as const;
const COPY_CHUNK_BYTES = 4 * 1024 ** 2;

export const databaseBackupFile = (backupDir: string, suffix: (typeof DB_FILE_SUFFIXES)[number]) =>
  NodePath.join(backupDir, suffix === "" ? "database" : `database${suffix}`);

export async function pathExists(target: string): Promise<boolean> {
  try {
    await NodeFSP.access(target);
    return true;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return false;
    throw cause;
  }
}

// Opened read-write: Windows refuses to flush a handle without write access.
export async function syncFile(filePath: string): Promise<void> {
  const handle = await NodeFSP.open(filePath, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// Fsync makes renames durable; Windows returns EPERM and NTFS journals them itself.
export async function syncDirectory(directory: string): Promise<void> {
  const handle = await NodeFSP.open(directory, "r");
  try {
    await handle.sync();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  } finally {
    await handle.close();
  }
}

export function runCp(args: ReadonlyArray<string>, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile("cp", args, { signal }, (error) => resolve(error === null));
  });
}

// macOS fs.copyFile clone flags fall back to full copies.
export async function copyDatabaseFile(
  source: string,
  destination: string,
  signal?: AbortSignal,
  fallback: (source: string, destination: string, signal?: AbortSignal) => Promise<void> = (
    source,
    destination,
  ) => NodeFSP.copyFile(source, destination),
): Promise<void> {
  // oxlint-disable-next-line dume/no-global-process-runtime -- The service launcher has no Effect runtime.
  const platform = process.platform;
  // cp -c replaces files and breaks hard links; copy into hard-linked destinations instead.
  const hardLinked =
    platform === "darwin" &&
    ((await NodeFSP.stat(destination).catch(() => undefined))?.nlink ?? 1) > 1;
  const args =
    platform === "darwin" && !hardLinked
      ? ["-c", source, destination]
      : platform === "linux"
        ? ["--reflink=auto", source, destination]
        : undefined;
  if (args !== undefined && (await runCp(args, signal))) return;
  signal?.throwIfAborted();
  await fallback(source, destination, signal);
}

// fs.copyFile cannot be cancelled. Both files are closed before this rejects, as Windows cannot
// remove a directory while a file in it is open.
async function copyInChunks(
  source: string,
  destination: string,
  signal?: AbortSignal,
): Promise<void> {
  await using input = await NodeFSP.open(source, "r");
  await using output = await NodeFSP.open(destination, "w");
  const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  while (true) {
    signal?.throwIfAborted();
    const { bytesRead } = await input.read(buffer, 0, buffer.length);
    if (bytesRead === 0) return;
    await output.writeFile(buffer.subarray(0, bytesRead));
  }
}

// A child-process copy: closing any descriptor this process opens on the database drops the snapshot's POSIX locks.
export async function copyWithoutOpening(
  source: string,
  destination: string,
  signal?: AbortSignal,
  cpFlags: ReadonlyArray<string> = [],
): Promise<void> {
  // oxlint-disable-next-line dume/no-global-process-runtime -- The service launcher has no Effect runtime.
  if (process.platform === "win32") return copyInChunks(source, destination, signal);
  if (!(await runCp([...cpFlags, source, destination], signal))) {
    throw new Error(`cp ${[...cpFlags, source].join(" ")} failed.`);
  }
}

// A read transaction stops another process (a `dume` CLI command) closing the database from
// checkpointing past the snapshot and deleting the WAL mid-copy. Leave out `-shm`, as the online
// backup does: its backfill count could make SQLite trust pages the copy caught mid-checkpoint.
async function openDatabaseSnapshot(
  dbPath: string,
): Promise<{ readonly close: () => void } | undefined> {
  const { DatabaseSync } = await import("node:sqlite");
  // Another process opening or closing the database holds its locks briefly; wait as servers do.
  const snapshot = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
  try {
    snapshot.exec("BEGIN");
    snapshot.prepare("SELECT count(*) FROM sqlite_schema").get();
    return snapshot;
  } catch (cause) {
    snapshot.close();
    // SQLITE_NOTADB: nothing SQLite can lock, so copy the files as they are.
    if (cause instanceof Error && "errcode" in cause && cause.errcode === 26) return undefined;
    throw cause;
  }
}

/**
 * Copies a SQLite database, and any WAL beside it, to `database` and `database-wal` in `backupDir`.
 * A completed backup is kept: a restarted update may already have changed the live database.
 */
export async function backupDatabaseFiles({
  dbPath: requestedPath,
  backupDir,
  signal,
}: {
  readonly dbPath: string;
  readonly backupDir: string;
  readonly signal?: AbortSignal;
}): Promise<void> {
  if (await pathExists(backupDir)) return;

  const stagingDir = `${backupDir}.staging`;
  await NodeFSP.rm(stagingDir, { recursive: true, force: true });
  await NodeFSP.mkdir(stagingDir, { recursive: true, mode: 0o700 });
  try {
    // SQLite keeps -wal and -shm beside the resolved file, not beside a symlink to it.
    const dbPath = await NodeFSP.realpath(requestedPath);
    const snapshot = await openDatabaseSnapshot(dbPath);
    try {
      for (const suffix of DB_FILE_SUFFIXES) {
        signal?.throwIfAborted();
        if (suffix === "-shm" && snapshot !== undefined) continue;
        const source = `${dbPath}${suffix}`;
        if (suffix !== "" && !(await pathExists(source))) continue;
        const destination = databaseBackupFile(stagingDir, suffix);
        await copyDatabaseFile(
          source,
          destination,
          signal,
          snapshot === undefined ? undefined : copyWithoutOpening,
        );
        await syncFile(destination);
      }
    } finally {
      snapshot?.close();
    }
    await syncDirectory(stagingDir);
    await NodeFSP.rename(stagingDir, backupDir);
    await syncDirectory(NodePath.dirname(backupDir));
  } catch (cause) {
    await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw cause;
  }
}
