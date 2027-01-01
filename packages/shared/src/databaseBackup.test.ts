// oxlint-disable effecttsgo/node-builtin-import -- The module under test runs without an Effect runtime.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { expect, it } from "vite-plus/test";

import { backupDatabaseFiles } from "./databaseBackup.ts";

it("backs up committed rows that are still in the WAL, once", async () => {
  await using directory = await NodeFSP.mkdtempDisposable(
    NodePath.join(NodeOS.tmpdir(), "dume-database-backup-"),
  );
  const dbPath = NodePath.join(directory.path, "statev2.sqlite");
  const backupDir = NodePath.join(directory.path, "backups", "one");
  using db = new NodeSqlite.DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
  db.exec("CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('kept')");

  await backupDatabaseFiles({ dbPath, backupDir });
  db.exec("INSERT INTO notes VALUES ('later')");
  await backupDatabaseFiles({ dbPath, backupDir });

  using backup = new NodeSqlite.DatabaseSync(NodePath.join(backupDir, "database"));
  expect(backup.prepare("SELECT text FROM notes").all()).toEqual([{ text: "kept" }]);
  expect(await NodeFSP.readdir(NodePath.dirname(backupDir))).toEqual(["one"]);
});
