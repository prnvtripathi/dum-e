// oxlint-disable effecttsgo/node-builtin-import -- Fixtures are real app bundles on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as EffectNodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as MacAppReplacement from "./MacAppReplacement.ts";

const run = NodeUtil.promisify(NodeChildProcess.execFile);
const APP_NAME = "Dum-E (Beta).app";
const MACH_O_X64 = 0x01000007;

const temporaryDirectory = Effect.acquireRelease(
  Effect.promise(async () =>
    NodeFSP.realpath(await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "dume-mac-update-"))),
  ),
  (directory) => Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true })),
);

const serviceFor = (input: {
  readonly root: string;
  readonly app: string;
  readonly version?: string;
}) =>
  MacAppReplacement.MacAppReplacement.pipe(
    Effect.provide(
      MacAppReplacement.layer.pipe(
        Layer.provideMerge(
          DesktopEnvironment.layer({
            dirname: NodePath.join(input.app, "Contents/Resources/app.asar/dist-electron"),
            homeDirectory: input.root,
            platform: "darwin",
            processArch: "arm64",
            appVersion: input.version ?? "1.1.0",
            appPath: NodePath.join(input.app, "Contents/Resources/app.asar"),
            isPackaged: true,
            resourcesPath: NodePath.join(input.app, "Contents/Resources"),
            runningUnderArm64Translation: false,
          }),
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            NodeServices.layer,
            EffectNodePath.layerPosix,
            DesktopConfig.layerTest({ DUME_HOME: NodePath.join(input.root, "home") }),
          ),
        ),
      ),
    ),
  );

/** macOS ships its tools for both CPUs; an update for the wrong one holds only the other slice. */
async function intelSlice(universal: string): Promise<Buffer> {
  const bytes = await NodeFSP.readFile(universal);
  for (let entry = 8; entry < 8 + bytes.readUInt32BE(4) * 20; entry += 20) {
    if (bytes.readUInt32BE(entry) !== MACH_O_X64) continue;
    const offset = bytes.readUInt32BE(entry + 8);
    return bytes.subarray(offset, offset + bytes.readUInt32BE(entry + 12));
  }
  throw new Error(`${universal} has no Intel slice.`);
}

async function makeApp(
  directory: string,
  input: {
    readonly version: string;
    readonly bundleId?: string;
    readonly intelOnly?: boolean;
    readonly name?: string;
  },
): Promise<string> {
  const app = NodePath.join(directory, input.name ?? APP_NAME);
  const executable = NodePath.join(app, "Contents/MacOS/Dum-E");
  await NodeFSP.mkdir(NodePath.dirname(executable), { recursive: true });
  await NodeFSP.mkdir(NodePath.join(app, "Contents/Resources"));
  await NodeFSP.writeFile(
    executable,
    input.intelOnly ? await intelSlice("/bin/echo") : await NodeFSP.readFile("/bin/echo"),
    { mode: 0o755 },
  );
  await NodeFSP.writeFile(NodePath.join(app, "Contents/Resources/version"), input.version);
  await NodeFSP.writeFile(
    NodePath.join(app, "Contents/Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
      <key>CFBundleExecutable</key><string>Dum-E</string>
      <key>CFBundlePackageType</key><string>APPL</string>
      <key>CFBundleIdentifier</key><string>${input.bundleId ?? "com.dume.app"}</string>
      <key>CFBundleShortVersionString</key><string>${input.version}</string>
    </dict></plist>`,
  );
  await run("codesign", ["--force", "--sign", "-", app]);
  return app;
}

async function zipApp(app: string) {
  const zipPath = `${NodePath.dirname(app)}.zip`;
  await run("ditto", ["-c", "-k", "--keepParent", app, zipPath]);
  const sha512 = NodeCrypto.hash("sha512", await NodeFSP.readFile(zipPath), "base64");
  return { zipPath, sha512s: ["another file's hash", sha512] };
}

const installedVersion = (app: string) =>
  NodeFSP.readFile(NodePath.join(app, "Contents/Resources/version"), "utf8");

const installApp = Effect.fn(function* (folder = "Applications") {
  const root = yield* temporaryDirectory;
  const applications = NodePath.join(root, folder);
  yield* Effect.promise(() => NodeFSP.mkdir(applications, { recursive: true }));
  const app = yield* Effect.promise(() => makeApp(applications, { version: "1.1.0" }));
  return { root, applications, app, replacement: yield* serviceFor({ root, app }) };
});

const release = (root: string, input: Parameters<typeof makeApp>[1]) =>
  Effect.promise(async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(root, "release-"));
    return zipApp(await makeApp(directory, input));
  });

// CI has no Mac, so these run on a developer's Mac only.
// oxlint-disable-next-line dume/no-global-process-runtime -- Chooses tests before any Effect runs.
describe.runIf(process.platform === "darwin")("MacAppReplacement on macOS", () => {
  it.live("prepares the newest matching app under the installed app's name", () =>
    Effect.gen(function* () {
      const { root, app, applications, replacement } = yield* installApp();
      for (const version of ["1.1.1", "1.1.2"]) {
        const zip = yield* release(root, { version, name: "Dum-E.app" });
        yield* replacement.prepare({ version, ...zip });
      }
      yield* replacement.recheck("1.1.2");

      const next = NodePath.join(applications, ".dume-update/next");
      assert.deepEqual(yield* Effect.promise(() => NodeFSP.readdir(next)), [APP_NAME]);
      assert.equal(
        yield* Effect.promise(() => installedVersion(NodePath.join(next, APP_NAME))),
        "1.1.2",
      );
      assert.equal(yield* Effect.promise(() => installedVersion(app)), "1.1.0");
    }),
  );

  it.live.each([
    { reason: "checksum", app: { version: "1.1.1" }, damage: true },
    { reason: "wrong-app", app: { version: "1.1.1", bundleId: "com.example.other" } },
    { reason: "wrong-version", app: { version: "1.1.0" } },
    { reason: "wrong-architecture", app: { version: "1.1.1", intelOnly: true } },
  ] as const)("refuses a download with $reason", (input) =>
    Effect.gen(function* () {
      const { root, app, applications, replacement } = yield* installApp();
      const zip = yield* release(root, input.app);
      if ("damage" in input) yield* Effect.promise(() => NodeFSP.appendFile(zip.zipPath, "x"));

      const error = yield* Effect.flip(replacement.prepare({ version: "1.1.1", ...zip }));

      assert.equal(error.reason, input.reason);
      assert.equal(yield* Effect.promise(() => installedVersion(app)), "1.1.0");
      assert.notInclude(
        yield* Effect.promise(() => NodeFSP.readdir(applications, { recursive: true })),
        `.dume-update/next/${APP_NAME}`,
      );
    }),
  );

  it.live("refuses a prepared app that was changed or removed before the install", () =>
    Effect.gen(function* () {
      const { root, applications, replacement } = yield* installApp();
      const zip = yield* release(root, { version: "1.1.1" });
      yield* replacement.prepare({ version: "1.1.1", ...zip });
      const prepared = NodePath.join(applications, ".dume-update/next", APP_NAME);

      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(prepared, "Contents/Resources/version"), "changed"),
      );
      assert.equal((yield* Effect.flip(replacement.recheck("1.1.1"))).reason, "signature");
      yield* Effect.promise(() => NodeFSP.rm(prepared, { recursive: true }));
      assert.equal((yield* Effect.flip(replacement.recheck("1.1.1"))).reason, "wrong-app");
    }),
  );

  it.live("says where an app can be replaced, and leaves nothing behind", () =>
    Effect.gen(function* () {
      const writable = yield* installApp();
      assert.deepEqual(yield* writable.replacement.support({ officialFeed: true }), {
        _tag: "Supported",
      });
      assert.deepEqual(yield* writable.replacement.support({ officialFeed: false }), {
        _tag: "Blocked",
        reason: "other-feed",
      });
      assert.deepEqual(yield* Effect.promise(() => NodeFSP.readdir(writable.applications)), [
        APP_NAME,
      ]);

      const moved = yield* installApp("AppTranslocation/1F/d");
      assert.deepEqual(yield* moved.replacement.support({ officialFeed: true }), {
        _tag: "Blocked",
        reason: "translocated",
      });

      // What the swap script opens when it can't move the old app back.
      const stranded = yield* installApp(".dume-update/next");
      assert.deepEqual(yield* stranded.replacement.support({ officialFeed: true }), {
        _tag: "Blocked",
        reason: "no-atomic-swap",
      });

      const locked = yield* installApp();
      // An earlier update leaves the old app in here, and this folder stays writable.
      yield* Effect.promise(() =>
        NodeFSP.mkdir(NodePath.join(locked.applications, ".dume-update/previous"), {
          recursive: true,
        }),
      );
      yield* Effect.acquireRelease(
        Effect.promise(() => NodeFSP.chmod(locked.applications, 0o555)),
        () => Effect.promise(() => NodeFSP.chmod(locked.applications, 0o755)),
      );
      assert.deepEqual(yield* locked.replacement.support({ officialFeed: true }), {
        _tag: "Blocked",
        reason: "no-write-access",
      });
    }),
  );
});

describe("MacAppReplacement", () => {
  it.live("confirms only the new version's start, and reports a failure once", () =>
    Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const app = NodePath.join(root, APP_NAME);
      const state = NodePath.join(root, "home/runtime/mac-update");
      const swapEndedWith = (result: string) =>
        Effect.promise(async () => {
          await NodeFSP.rm(state, { recursive: true, force: true });
          await NodeFSP.mkdir(state, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(state, "pending"), "1.1.1");
          await NodeFSP.writeFile(NodePath.join(state, "result"), `${result}\n`);
        });
      const files = Effect.promise(() => NodeFSP.readdir(state));
      const oldApp = yield* serviceFor({ root, app, version: "1.1.0" });
      const newApp = yield* serviceFor({ root, app, version: "1.1.1" });

      yield* swapEndedWith("did-not-start");
      yield* oldApp.confirmStarted;
      assert.notInclude(yield* files, "started");
      assert.deepEqual(yield* oldApp.takeResult, Option.some("did-not-start"));
      assert.deepEqual(yield* oldApp.takeResult, Option.none());

      // Installed by hand after the failure.
      yield* swapEndedWith("swap-refused");
      yield* newApp.confirmStarted;
      assert.include(yield* files, "started");
      assert.deepEqual(yield* newApp.takeResult, Option.none());

      // Going on unconfirmed would upgrade the database and roll the app back later.
      const lock = (mode: number) => Effect.promise(() => NodeFSP.chmod(state, mode));
      yield* lock(0o555);
      yield* newApp.confirmStarted;
      yield* lock(0o755);
      yield* swapEndedWith("");
      yield* lock(0o555);
      const unconfirmed = yield* Effect.exit(newApp.confirmStarted);
      yield* lock(0o755);
      assert.isTrue(Exit.isFailure(unconfirmed));
    }),
  );

  it.live("keeps the two newest app backups and leaves the service's alone", () =>
    Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const home = NodePath.join(root, "home");
      const backups = NodePath.join(home, "runtime/db-backup");
      const replacement = yield* serviceFor({ root, app: NodePath.join(root, APP_NAME) });
      yield* replacement.backupDatabase;

      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(NodePath.join(home, "userdata"), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(home, "userdata/statev2.sqlite"), "my threads");
        for (const name of ["app-1.0.0-1000", "app-1.0.9-2000", "app-1.1.0-3000", "update-1"]) {
          await NodeFSP.mkdir(NodePath.join(backups, name), { recursive: true });
        }
      });
      yield* replacement.backupDatabase;

      const kept = yield* Effect.promise(() => NodeFSP.readdir(backups));
      // An earlier try from this version must not push out the copy the kept old app needs.
      const newest = kept.find((name) => name.startsWith("app-1.1.0-") && !name.endsWith("-3000"));
      assert.sameMembers(kept, ["app-1.0.9-2000", "update-1", newest]);
      assert.equal(
        yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(backups, newest!, "database"), "utf8"),
        ),
        "my threads",
      );
    }),
  );
});
