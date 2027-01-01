import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { findFolder, saveNote } from "./TelegramNotes.ts";
import * as ServerConfig from "../config.ts";

const layer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "dume-telegram-notes-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const places = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const home = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "dume-telegram-notes-" }),
  );
  const at = (...parts: ReadonlyArray<string>) => path.join(home, ...parts);
  for (const name of ["shop", "other", "ideas"]) yield* fs.makeDirectory(at(name));
  for (const name of ["shop", "other"]) {
    yield* git.execute({ operation: "test", cwd: at(name), args: ["init", "-b", "main"] });
  }
  return { fs, at, settings: at("settings.json") };
});

it.live("finds the notes folder the night's settings name for a project, and no other", () =>
  Effect.gen(function* () {
    const { fs, at, settings } = yield* places;
    const write = (value: unknown) => fs.writeFileString(settings, JSON.stringify(value));
    assert.isUndefined(yield* findFolder(settings, at("shop")));
    yield* write({ projects: { [at("shop")]: { sources: { folder: at("ideas") } } } });
    assert.equal(yield* findFolder(settings, at("shop")), at("ideas"));
    assert.isUndefined(yield* findFolder(settings, at("other")));
    yield* write({ projects: { [at("shop")]: { sources: { label: "overnight" } } } });
    assert.isUndefined(yield* findFolder(settings, at("shop")));
    yield* fs.writeFileString(settings, "not json");
    assert.isUndefined(yield* findFolder(settings, at("shop")));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("saves one note, replaces no file, and follows no link", () =>
  Effect.gen(function* () {
    const { fs, at } = yield* places;
    const ideas = at("ideas");
    const save = (text: string, folder = ideas) => saveNote({ folder, text, day: "2027-01-02" });
    yield* save("Fix the empty cart!\nIt fails at checkout.");
    // The same again, as after a crash, is the note that is there.
    yield* save("Fix the empty cart!\nIt fails at checkout.");
    yield* save("Fix the empty cart!\nAnother one.");
    yield* save("../../etc/passwd");
    yield* save("🙂");
    assert.sameMembers(yield* fs.readDirectory(ideas), [
      "2027-01-02-fix-the-empty-cart.md",
      "2027-01-02-fix-the-empty-cart-2.md",
      "2027-01-02-etc-passwd.md",
      "2027-01-02-task.md",
    ]);
    assert.equal(
      yield* fs.readFileString(`${ideas}/2027-01-02-fix-the-empty-cart.md`),
      "Fix the empty cart!\nIt fails at checkout.\n",
    );

    yield* fs.symlink(at("other"), at("linked"));
    yield* fs.symlink(at("other", "made.md"), `${ideas}/2027-01-02-linked.md`);
    assert.include((yield* Effect.flip(save("hello", at("linked")))).message, "is a link");
    assert.include((yield* Effect.flip(save("hello", at("linked", "")))).message, "is a link");
    yield* save("linked");
    assert.isFalse(yield* fs.exists(at("other", "made.md")));
    assert.isTrue(yield* fs.exists(`${ideas}/2027-01-02-linked-2.md`));
    assert.include((yield* Effect.flip(save("hello", at("gone")))).message, "could not be saved");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
