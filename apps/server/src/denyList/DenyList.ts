/**
 * The server's side of the deny list for agents other than Claude's callback: the switches file
 * Codex's hook reads, the text rules for OpenCode, and what each provider instance can enforce.
 */
// oxlint-disable effecttsgo/node-builtin-import -- the self test runs the hook the way Codex does.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import {
  type DenyListGroupStatus,
  type DenyListStatus,
  DenyListSettings,
} from "@dume/contracts/denyList";
import { DEFAULT_SERVER_SETTINGS } from "@dume/contracts/settings";
import type { ProviderInstanceId } from "@dume/contracts/providerInstance";
import type { DenyTextRule } from "@dume/provider-core/server/ProviderHost";
import { writeFileStringAtomically } from "@dume/shared/atomicWrite";
import * as HostProcess from "@dume/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as CodexSchema from "effect-codex-app-server/schema";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { codexHookCommand, findCodexDenyListHook } from "./codexLaunch.ts";
import { denyTextRules } from "./textRules.ts";

const encodeSwitches = Schema.encodeSync(Schema.fromJsonString(DenyListSettings));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const uniform = (status: DenyListGroupStatus): DenyListStatus => ({
  "force-push": status,
  "protected-branches": status,
  "destroy-infrastructure": status,
  "credential-files": status,
  "agent-rules": status,
});

const notEnforced = (reason: string) => uniform({ state: "not-enforced", reason });

/** Every group blocked, except that credential reads slip past in the way `reads` says. */
export const blockedExceptReads = (reads: string): DenyListStatus => ({
  ...uniform({ state: "blocked" }),
  "credential-files": { state: "partly", reason: reads },
});

const CODEX_READS = "Only reads a command makes are checked.";
const TEXT_RULES = uniform({
  state: "partly",
  reason: "Text rules miss variants of a command, and shell commands that read or write files.",
});

/** Whether the command denies a call it must deny whatever the switches say. */
function selfTest(command: string, forbidden: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(command, {
      shell: true,
      stdio: ["pipe", "ignore", "ignore"],
      timeout: 20_000,
      windowsHide: true,
    });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 2));
    child.stdin.on("error", () => resolve(false));
    child.stdin.end(forbidden);
  });
}

export class DenyList extends Context.Service<
  DenyList,
  {
    /** The hook Codex is started with. */
    readonly codexHookCommand: string;
    /** Brings the switches file up to date. */
    readonly writeSwitches: Effect.Effect<void>;
    /**
     * Checks that Codex runs the hook for this folder and records the answer. Returns why it does
     * not, when some group is on.
     */
    readonly confirmCodex: <E, R>(input: {
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string;
      readonly hooks: Effect.Effect<CodexSchema.V2HooksListResponse, E, R>;
    }) => Effect.Effect<string | undefined, never, R>;
    readonly textRules: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ReadonlyArray<DenyTextRule>>;
    readonly report: (
      instanceId: ProviderInstanceId,
      status: DenyListStatus,
    ) => Effect.Effect<void>;
    readonly status: (instanceId: ProviderInstanceId) => Effect.Effect<DenyListStatus>;
  }
>()("dume/denyList/DenyList") {}

export const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDir = yield* HostProcess.HomeDirectory;
  const switchesFile = path.join(stateDir, "deny-list.json");
  // In a bundle this module is a chunk beside bin.mjs; development and tests run the source.
  const entry = NodeURL.fileURLToPath(
    new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs", import.meta.url),
  );
  const invocation = {
    command: yield* HostProcess.ExecutablePath,
    entrypoint: (yield* HostProcess.IsExecutable) ? undefined : entry,
  };
  const platform = yield* HostProcess.Platform;
  const hookCommand = codexHookCommand(invocation, switchesFile, platform);

  // The defaults block everything, so a settings read failure does not open anything.
  const groups = serverSettings.getSettings.pipe(
    Effect.map((settings) => settings.denyList),
    Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS.denyList),
  );

  const writeSwitches = groups.pipe(
    Effect.flatMap((current) =>
      writeFileStringAtomically({ filePath: switchesFile, contents: encodeSwitches(current) }),
    ),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
    Effect.provideService(HostProcess.Platform, platform),
    Effect.catchCause((cause) => Effect.logWarning("Could not write the deny list.", { cause })),
  );

  yield* Effect.gen(function* () {
    const changes = yield* serverSettings.subscribeChanges;
    yield* serverSettings.ready;
    yield* writeSwitches;
    yield* changes.pipe(Stream.runForEach(() => writeSwitches));
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Stopped following the deny list.", { cause })),
    Effect.forkScoped,
  );

  const statuses = yield* Ref.make(new Map<ProviderInstanceId, DenyListStatus>());
  const report = (instanceId: ProviderInstanceId, status: DenyListStatus) =>
    Ref.update(statuses, (current) => new Map(current).set(instanceId, status));

  // Folders where Codex last did not run the hook, such as a project that turns hooks off.
  const uncovered = new Map<ProviderInstanceId, Map<string, string>>();
  let hookAnswers = false;
  const forbidden = encodeJson({
    tool_name: "apply_patch",
    tool_input: { command: `*** Delete File: ${switchesFile}` },
    cwd: stateDir,
  });
  // A switches file that does not exist puts every group on.
  const selfTestCommand = codexHookCommand(
    invocation,
    path.join(stateDir, "deny-list.self-test"),
    platform,
  );

  return DenyList.of({
    codexHookCommand: hookCommand,
    writeSwitches,
    confirmCodex: Effect.fn("DenyList.confirmCodex")(function* (input) {
      const listed = yield* input.hooks.pipe(Effect.option);
      let reason: string | undefined;
      if (listed._tag === "None") {
        reason = "Codex did not list its hooks.";
      } else {
        const hook = findCodexDenyListHook(listed.value, hookCommand);
        if (hook === undefined) {
          reason =
            "Codex did not load Dum-E's hook. Hooks are turned off, or launch arguments replace it.";
        } else if (hook.trustStatus !== "trusted" && hook.trustStatus !== "managed") {
          reason = "Codex does not trust Dum-E's hook.";
        } else if (!hook.enabled) {
          reason = "Dum-E's hook is turned off in Codex.";
        }
      }
      if (reason === undefined && !hookAnswers) {
        hookAnswers = yield* Effect.promise(() => selfTest(selfTestCommand, forbidden));
        if (!hookAnswers) reason = "Dum-E's hook program does not answer.";
      }
      const folders = uncovered.get(input.instanceId) ?? new Map<string, string>();
      uncovered.set(input.instanceId, folders);
      if (reason === undefined) folders.delete(input.cwd);
      else folders.set(input.cwd, `${reason} (${input.cwd})`);
      const [first] = folders.values();
      yield* report(
        input.instanceId,
        first === undefined ? blockedExceptReads(CODEX_READS) : notEnforced(first),
      );
      if (reason === undefined) return undefined;
      return Object.values(yield* groups).some(Boolean) ? reason : undefined;
    }),
    textRules: Effect.fn("DenyList.textRules")(function* (instanceId) {
      yield* report(instanceId, TEXT_RULES);
      return denyTextRules(yield* groups, { homeDir, stateDir });
    }),
    report,
    status: Effect.fn("DenyList.status")(function* (instanceId) {
      return (
        (yield* Ref.get(statuses)).get(instanceId) ??
        notEnforced("Dum-E does not enforce the deny list for this agent.")
      );
    }),
  });
});

export const layer = Layer.effect(DenyList, make);
