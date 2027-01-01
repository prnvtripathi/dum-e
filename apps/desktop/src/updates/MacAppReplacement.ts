// oxlint-disable effecttsgo/node-builtin-import -- FileSystem has no lstat or statfs, hashing streams the download, and the swap script outlives this process.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeStreamPromises from "node:stream/promises";

import {
  MacSwapFailureSchema,
  type MacReplaceBlock,
  type MacSwapFailure,
} from "@dume/contracts/ipc";
import { backupDatabaseFiles, pathExists } from "@dume/shared/databaseBackup";
import * as HostProcess from "@dume/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { JXA_STDIN_ARGS } from "../electron/MacJxa.ts";
import { m } from "../i18n/messages.ts";
import macSwapJxa from "./macSwap.jxa.js?raw";
import macSwapScript from "./macSwap.sh?raw";

const WORK_FOLDER = ".dume-update";
const GIB = 1024 ** 3;
const APP_BACKUP_NAME = /^app-(.+)-(\d+)$/;
const APP_BACKUPS_KEPT = 2;
const QUIT_WAIT_SECONDS = "60";
const START_WAIT_SECONDS = "30";
// `open` starts the app with a fresh environment, so these would be lost.
const REOPEN_ENV = ["DUME_HOME", "DUME_PORT", "DUME_DISABLE_AUTO_UPDATE"];
const REOPEN_MOCK_ENV = [
  "HOME",
  "DUME_DESKTOP_USER_DATA_DIR",
  "DUME_DESKTOP_MOCK_UPDATES",
  "DUME_DESKTOP_MOCK_UPDATE_SERVER_PORT",
];

const MACH_O_64 = 0xfeedfacf;
const MACH_O_UNIVERSAL = 0xcafebabe;
const MACH_O_CPU = { arm64: 0x0100000c, x64: 0x01000007 } as const;

const errorMessages = {
  checksum: msg("The download is damaged, so nothing was changed. Download the update again."),
  unpack: msg("The download could not be unpacked, so nothing was changed."),
  "wrong-app": msg("The download is not this app, so nothing was changed."),
  "wrong-version": msg("The download is a different version, so nothing was changed."),
  "wrong-architecture": msg("The download does not run on this Mac's processor."),
  signature: msg("The downloaded app was changed after it was built, so nothing was changed."),
  "disk-space": msg("There is not enough free disk space to install the update."),
  backup: msg("Your data could not be backed up, so the update was not installed."),
  helper: msg("The update could not start, so nothing was changed."),
};

const MacReplaceErrorReason = Schema.Literals([
  "checksum",
  "unpack",
  "wrong-app",
  "wrong-version",
  "wrong-architecture",
  "signature",
  "disk-space",
  "backup",
  "helper",
]);

export class MacReplaceError extends Schema.TaggedError<MacReplaceError>()("MacReplaceError", {
  reason: MacReplaceErrorReason,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return m(errorMessages[this.reason]);
  }
}

export type MacReplaceSupport =
  /** Not macOS, not packaged, or properly signed: the platform updater installs it. */
  | { readonly _tag: "NotApplicable" }
  | { readonly _tag: "Blocked"; readonly reason: MacReplaceBlock }
  | { readonly _tag: "Supported" };

/**
 * Replaces an ad hoc signed Mac app in place. Squirrel.Mac can't: it requires the new build to
 * match the running one's signature, and an ad hoc signature matches only itself.
 */
export class MacAppReplacement extends Context.Service<
  MacAppReplacement,
  {
    readonly support: (input: {
      readonly officialFeed: boolean;
    }) => Effect.Effect<MacReplaceSupport>;
    /** Unpacks and checks the download beside the app. The installed app is not touched. */
    readonly prepare: (input: {
      readonly version: string;
      readonly zipPath: string;
      readonly sha512s: ReadonlyArray<string>;
    }) => Effect.Effect<void, MacReplaceError>;
    /** Checks the prepared app again, since days can pass before the install. */
    readonly recheck: (version: string) => Effect.Effect<void, MacReplaceError>;
    /** Call only while the server is stopped. */
    readonly backupDatabase: Effect.Effect<void, MacReplaceError>;
    /** Starts the script that swaps the apps once this one quits. Quit right after it succeeds. */
    readonly beginSwap: (version: string) => Effect.Effect<void, MacReplaceError>;
    /** Without this from the new version, the script puts the old app back. */
    readonly confirmStarted: Effect.Effect<void>;
    /** Why the last swap did not leave the new version installed. Reports it once. */
    readonly takeResult: Effect.Effect<Option.Option<MacSwapFailure>>;
  }
>()("@dume/desktop/updates/MacAppReplacement") {}

const decodeSwapFailure = Schema.decodeUnknownOption(MacSwapFailureSchema);

const attempt = <A>(reason: MacReplaceError["reason"], run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new MacReplaceError({ reason, cause }) });

const isRealDirectory = (path: string) =>
  NodeFSP.lstat(path).then(
    (info) => info.isDirectory(),
    () => false,
  );

async function sha512Of(file: string): Promise<string> {
  const hash = NodeCrypto.createHash("sha512");
  await NodeStreamPromises.pipeline(NodeFS.createReadStream(file), hash);
  return hash.digest("base64");
}

async function runsOn(executable: string, arch: keyof typeof MACH_O_CPU): Promise<boolean> {
  await using file = await NodeFSP.open(executable, "r");
  const header = Buffer.alloc(4096);
  await file.read(header, 0, header.length, 0);
  if (header.readUInt32LE(0) === MACH_O_64) return header.readUInt32LE(4) === MACH_O_CPU[arch];
  if (header.readUInt32BE(0) !== MACH_O_UNIVERSAL) return false;
  const slices = Math.min(header.readUInt32BE(4), 16);
  for (let slice = 0; slice < slices; slice++) {
    if (header.readUInt32BE(8 + slice * 20) === MACH_O_CPU[arch]) return true;
  }
  return false;
}

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const config = yield* DesktopConfig.DesktopConfig;
  const env = yield* HostProcess.Environment;
  const { path } = environment;

  const bundle = path.dirname(path.dirname(environment.resourcesPath));
  // The swap needs the real folder, not a link to it.
  const app = yield* fileSystem.realPath(bundle).pipe(Effect.orElseSucceed(() => bundle));
  const workFolder = path.join(path.dirname(app), WORK_FOLDER);
  const nextFolder = path.join(workFolder, "next");
  const nextApp = path.join(nextFolder, path.basename(app));
  const swapState = path.join(environment.baseDir, "runtime", "mac-update");
  const databasePath = path.join(environment.stateDir, "statev2.sqlite");

  const succeeds = (command: string, args: ReadonlyArray<string>, stdin?: string) =>
    spawner
      .exitCode(
        ChildProcess.make(command, args, {
          stdin: stdin === undefined ? "ignore" : Stream.encodeText(Stream.make(stdin)),
          stdout: "ignore",
          stderr: "ignore",
        }),
      )
      .pipe(
        Effect.map((code) => code === 0),
        Effect.orElseSucceed(() => false),
      );

  const plistValue = (bundlePath: string, key: string) =>
    spawner
      .string(
        ChildProcess.make(
          "/usr/bin/plutil",
          ["-extract", key, "raw", "-o", "-", path.join(bundlePath, "Contents/Info.plist")],
          { stdin: "ignore", stderr: "ignore" },
        ),
      )
      .pipe(
        Effect.map((value) => value.trim()),
        Effect.orElseSucceed(() => ""),
      );

  /** Tries the real swap on two empty folders beside the app. */
  const findSwapBlock = Effect.fn("desktop.macAppReplacement.findSwapBlock")(
    function* () {
      const left = path.join(workFolder, "probe-a");
      const right = path.join(workFolder, "probe-b");
      const writable = yield* fileSystem.access(app, { writable: true }).pipe(
        // The swap renames the app in this folder. An old work folder can be writable without it.
        Effect.andThen(fileSystem.access(path.dirname(app), { writable: true })),
        Effect.andThen(fileSystem.makeDirectory(left, { recursive: true })),
        Effect.andThen(fileSystem.makeDirectory(right, { recursive: true })),
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!writable) return app.startsWith("/Volumes/") ? "disk-image" : "no-write-access";
      return (yield* succeeds("/usr/bin/osascript", [...JXA_STDIN_ARGS, left, right], macSwapJxa))
        ? undefined
        : "no-atomic-swap";
    },
    Effect.ensuring(
      Effect.promise(async () => {
        for (const folder of ["probe-a", "probe-b", "."]) {
          // Not recursive: a prepared update or the kept app stays.
          await NodeFSP.rmdir(path.join(workFolder, folder)).catch(() => undefined);
        }
      }),
    ),
  );

  const support = Effect.fn("desktop.macAppReplacement.support")(function* (input: {
    readonly officialFeed: boolean;
  }): Effect.fn.Return<MacReplaceSupport> {
    if (environment.platform !== "darwin" || !environment.isPackaged || !app.endsWith(".app")) {
      return { _tag: "NotApplicable" };
    }
    const signature = yield* spawner
      .string(ChildProcess.make("/usr/bin/codesign", ["-dv", app], { stdin: "ignore" }), {
        includeStderr: true,
      })
      .pipe(Effect.orElseSucceed(() => ""));
    if (!signature.includes("Signature=adhoc")) return { _tag: "NotApplicable" };
    if (!input.officialFeed) return { _tag: "Blocked", reason: "other-feed" };
    if (app.includes("/AppTranslocation/")) return { _tag: "Blocked", reason: "translocated" };
    // The swap script opened the old app from here because it couldn't move it back.
    if (path.dirname(app).endsWith(`/${WORK_FOLDER}/next`)) {
      return { _tag: "Blocked", reason: "no-atomic-swap" };
    }
    const reason = yield* findSwapBlock();
    return reason === undefined ? { _tag: "Supported" } : { _tag: "Blocked", reason };
  });

  const recheck = Effect.fn("desktop.macAppReplacement.recheck")(function* (version: string) {
    const require = (reason: MacReplaceError["reason"], holds: boolean) =>
      holds ? Effect.void : Effect.fail(new MacReplaceError({ reason }));

    yield* require("wrong-app", yield* Effect.promise(() => isRealDirectory(nextApp)));
    const bundleId = yield* plistValue(app, "CFBundleIdentifier");
    yield* require("wrong-app", bundleId !== "" &&
      (yield* plistValue(nextApp, "CFBundleIdentifier")) === bundleId);
    yield* require("wrong-version", (yield* plistValue(nextApp, "CFBundleShortVersionString")) ===
      version);
    const executable = yield* plistValue(nextApp, "CFBundleExecutable");
    const { hostArch } = environment.runtimeInfo;
    yield* require("wrong-architecture", hostArch !== "other" &&
      (yield* attempt("wrong-architecture", () =>
        runsOn(path.join(nextApp, "Contents/MacOS", path.basename(executable)), hostArch),
      )));
    // A Developer ID build passes too, so a signed release can replace an unsigned one.
    yield* require("signature", yield* succeeds("/usr/bin/codesign", [
      "--verify",
      "--deep",
      "--strict",
      nextApp,
    ]));
  });

  const emptyNextFolder = Effect.promise(() =>
    NodeFSP.rm(nextFolder, { recursive: true, force: true }).catch(() => undefined),
  );

  const prepare = Effect.fn("desktop.macAppReplacement.prepare")(
    function* (input: {
      readonly version: string;
      readonly zipPath: string;
      readonly sha512s: ReadonlyArray<string>;
    }) {
      yield* emptyNextFolder;
      const enoughSpace = yield* attempt("unpack", async () => {
        const zip = await NodeFSP.stat(input.zipPath);
        const database = await NodeFSP.stat(databasePath).catch(() => undefined);
        const disk = await NodeFSP.statfs(path.dirname(app));
        return disk.bavail * disk.bsize > zip.size * 4 + (database?.size ?? 0) + GIB;
      });
      if (!enoughSpace) return yield* new MacReplaceError({ reason: "disk-space" });

      const sha512 = yield* attempt("checksum", () => sha512Of(input.zipPath));
      if (!input.sha512s.includes(sha512))
        return yield* new MacReplaceError({ reason: "checksum" });

      yield* attempt("unpack", () => NodeFSP.mkdir(nextFolder, { recursive: true }));
      if (!(yield* succeeds("/usr/bin/ditto", ["-x", "-k", input.zipPath, nextFolder]))) {
        return yield* new MacReplaceError({ reason: "unpack" });
      }
      const [unpacked, ...others] = yield* attempt("unpack", () => NodeFSP.readdir(nextFolder));
      if (unpacked === undefined || others.length > 0 || !unpacked.endsWith(".app")) {
        return yield* new MacReplaceError({ reason: "wrong-app" });
      }
      // Keep the name the user has in the Dock and in Applications.
      yield* attempt("unpack", () => NodeFSP.rename(path.join(nextFolder, unpacked), nextApp));
      yield* recheck(input.version);
    },
    Effect.tapError(() => emptyNextFolder),
  );

  const backupDatabase = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    yield* attempt("backup", async () => {
      if (!(await pathExists(databasePath))) return;
      const backups = path.join(environment.baseDir, "runtime", "db-backup");
      await backupDatabaseFiles({
        dbPath: databasePath,
        backupDir: path.join(backups, `app-${environment.appVersion}-${now}`),
      });
      // The background service keeps its own backups in this folder.
      const taken = (await NodeFSP.readdir(backups))
        .flatMap((name) => {
          const [, version, takenAt] = APP_BACKUP_NAME.exec(name) ?? [];
          return version === undefined ? [] : [{ name, version, takenAt: Number(takenAt) }];
        })
        .sort((left, right) => right.takenAt - left.takenAt);
      // One per version, so repeated tries keep the copy that fits the kept old app.
      const newest = taken.filter(
        ({ version }, index) => taken.findIndex((other) => other.version === version) === index,
      );
      const kept = new Set(newest.slice(0, APP_BACKUPS_KEPT));
      const old = taken.filter((backup) => !kept.has(backup));
      for (const { name } of old) {
        await NodeFSP.rm(path.join(backups, name), { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
    });
  }).pipe(Effect.withSpan("desktop.macAppReplacement.backupDatabase"));

  const beginSwap = Effect.fn("desktop.macAppReplacement.beginSwap")(function* (version: string) {
    const openArguments = [...REOPEN_ENV, ...(config.mockUpdates ? REOPEN_MOCK_ENV : [])].flatMap(
      (name) => (env[name] === undefined ? [] : ["--env", `${name}=${env[name]}`]),
    );
    yield* attempt("helper", async () => {
      await NodeFSP.rm(swapState, { recursive: true, force: true });
      await NodeFSP.mkdir(swapState, { recursive: true, mode: 0o700 });
      const script = path.join(swapState, "swap.sh");
      await NodeFSP.writeFile(script, macSwapScript);
      await NodeFSP.writeFile(path.join(swapState, "swap.js"), macSwapJxa);
      await NodeFSP.writeFile(path.join(swapState, "pending"), version);
      await new Promise<void>((resolve, reject) => {
        const child = NodeChildProcess.spawn(
          "/bin/sh",
          [
            script,
            app,
            nextApp,
            path.join(workFolder, "previous"),
            swapState,
            String(process.pid),
            QUIT_WAIT_SECONDS,
            START_WAIT_SECONDS,
            ...openArguments,
          ],
          {
            detached: true,
            stdio: "ignore",
            cwd: "/",
            env: { PATH: "/usr/bin:/bin", HOME: environment.homeDirectory },
          },
        );
        child.once("error", reject);
        child.once("spawn", () => {
          child.unref();
          resolve();
        });
      });
    });
  });

  const readSwapState = (name: string) =>
    fileSystem.readFileString(path.join(swapState, name)).pipe(
      Effect.map((value) => value.trim()),
      Effect.orElseSucceed(() => ""),
    );
  const isPendingVersion = readSwapState("pending").pipe(
    Effect.map((version) => version === environment.appVersion),
  );

  const confirmStarted = Effect.gen(function* () {
    if (!(yield* isPendingVersion) || (yield* readSwapState("started")) !== "") return;
    // Stops the start: an unconfirmed app is rolled back when it quits, by then maybe with an
    // upgraded database.
    yield* fileSystem
      .writeFileString(path.join(swapState, "started"), environment.appVersion)
      .pipe(Effect.orDie);
  }).pipe(Effect.withSpan("desktop.macAppReplacement.confirmStarted"));

  const takeResult = Effect.gen(function* () {
    const result = decodeSwapFailure(yield* readSwapState("result"));
    yield* fileSystem.remove(path.join(swapState, "result"), { force: true }).pipe(Effect.ignore);
    // The user may have installed the new version by hand since.
    return (yield* isPendingVersion) ? Option.none<MacSwapFailure>() : result;
  }).pipe(Effect.withSpan("desktop.macAppReplacement.takeResult"));

  return MacAppReplacement.of({
    support,
    prepare,
    recheck,
    backupDatabase,
    beginSwap,
    confirmStarted,
    takeResult,
  });
});

export const layer = Layer.effect(MacAppReplacement, make);
