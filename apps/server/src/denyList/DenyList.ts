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
  type DenyListStatusSnapshot,
  DenyListSettings,
} from "@dume/contracts/denyList";
import { DEFAULT_SERVER_SETTINGS } from "@dume/contracts/settings";
import { ProviderDriverKind, type ProviderInstanceId } from "@dume/contracts/providerInstance";
import type { DenyTextRule, OpenCodeLine } from "@dume/provider-core/server/ProviderHost";
import { writeFileStringAtomically } from "@dume/shared/atomicWrite";
import * as HostProcess from "@dume/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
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

/** No group is checked, for this reason. */
export const notEnforced = (reason: string) => uniform({ state: "not-enforced", reason });

/** Every group blocked, except that credential reads slip past in the way `reads` says. */
export const blockedExceptReads = (reads: string): DenyListStatus => ({
  ...uniform({ state: "blocked" }),
  "credential-files": { state: "partly", reason: reads },
});

// Codex runs no hook for `write_stdin`.
const CODEX_STDIN = "Text typed into a program that is already running is not checked.";
const CODEX: DenyListStatus = {
  ...uniform({ state: "partly", reason: CODEX_STDIN }),
  "credential-files": {
    state: "partly",
    // Review guides run Codex with hooks off, in a sandbox that can read any file.
    reason: `Only reads a command makes are checked. ${CODEX_STDIN} Review guides skip the check, so they can read .env and other credential files.`,
  },
};
export const CODEX_ON_WINDOWS = "Dum-E cannot check Codex's calls on Windows yet.";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const OPENCODE_DRIVER = ProviderDriverKind.make("opencode");
/** The agents whose adapters report here. No other agent is checked at all. */
const ENFORCING = new Set([CLAUDE_DRIVER, CODEX_DRIVER, OPENCODE_DRIVER]);
const UNSUPPORTED = notEnforced("Dum-E cannot check this agent's calls yet.");

const TEXT_MISSES =
  "Text rules miss variants of a command, and shell commands that read or write files.";
const partly = (reason: string) => ({ state: "partly", reason }) as const;
const TEXT_RULES: DenyListStatus = {
  ...uniform(partly(TEXT_MISSES)),
  "protected-branches": partly(
    `A plain \`git push\` while on a protected branch is not caught. ${TEXT_MISSES}`,
  ),
  "credential-files": partly(
    `${TEXT_MISSES} OpenCode also leaves \`.aws/credentials\`, \`.netrc\` and other credential files readable to a session or project in your home folder.`,
  ),
};

/** What the hook writes first when it denies, and no shell or wrapper does. */
const DENIAL = "Blocked by Dum-E's deny list";

/** Whether the command denies a call it must deny whatever the switches say. */
function selfTest(command: string, forbidden: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(command, {
      shell: true,
      stdio: ["pipe", "ignore", "pipe"],
      timeout: 20_000,
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 2 && stderr.includes(DENIAL)));
    child.stdin.on("error", () => resolve(false));
    child.stdin.end(forbidden);
  });
}

export class DenyList extends Context.Service<
  DenyList,
  {
    /** The hook Codex is started with. Undefined on Windows, where there is none. */
    readonly codexHookCommand: string | undefined;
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
      /** The session was started with no hook, because Codex did not give its hash. */
      readonly withoutHook?: boolean;
    }) => Effect.Effect<string | undefined, never, R>;
    readonly textRules: (
      instanceId: ProviderInstanceId,
      opencode: OpenCodeLine,
    ) => Effect.Effect<ReadonlyArray<DenyTextRule>>;
    readonly report: (
      instanceId: ProviderInstanceId,
      driver: ProviderDriverKind,
      status: DenyListStatus,
    ) => Effect.Effect<void>;
    /** Drops what an earlier adapter for this instance confirmed. */
    readonly forget: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
    /** Null until something confirms it, for an agent the deny list can cover. */
    readonly status: (
      instanceId: ProviderInstanceId,
      driver: ProviderDriverKind,
    ) => Effect.Effect<DenyListStatus | null>;
    /** The rows for these instances, now and after each change to them or to their statuses. */
    readonly statusStream: <E, R>(
      instances: Stream.Stream<
        ReadonlyArray<{
          readonly instanceId: ProviderInstanceId;
          readonly driverKind: ProviderDriverKind;
        }>,
        E,
        R
      >,
    ) => Stream.Stream<DenyListStatusSnapshot, E, R>;
  }
>()("dume/denyList/DenyList") {}

const make = Effect.gen(function* () {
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
  const hookFor = (file: string) =>
    platform === "win32" ? undefined : codexHookCommand(invocation, file);
  const hookCommand = hookFor(switchesFile);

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

  type Reported = ReadonlyMap<
    ProviderInstanceId,
    { readonly driver: ProviderDriverKind; readonly status: DenyListStatus }
  >;
  const statuses = yield* SubscriptionRef.make<Reported>(new Map());
  const report = (
    instanceId: ProviderInstanceId,
    driver: ProviderDriverKind,
    status: DenyListStatus,
  ) =>
    SubscriptionRef.update(statuses, (current) =>
      new Map(current).set(instanceId, { driver, status }),
    );
  // An instance ID can move to another agent, whose report is not the old one's.
  const statusIn = (
    current: Reported,
    instanceId: ProviderInstanceId,
    driver: ProviderDriverKind,
  ): DenyListStatus | null => {
    if (!ENFORCING.has(driver)) return UNSUPPORTED;
    const reported = current.get(instanceId);
    return reported?.driver === driver ? reported.status : null;
  };

  // Folders where Codex answered that it does not run the hook, such as a project that turns hooks
  // off. A check that got no answer is not kept: nothing might ever ask about that folder again.
  const uncovered = new Map<ProviderInstanceId, Map<string, string>>();
  let hookAnswers = false;
  const forbidden = encodeJson({
    tool_name: "apply_patch",
    tool_input: { command: `*** Delete File: ${switchesFile}` },
    cwd: stateDir,
  });
  // A switches file that does not exist puts every group on.
  const selfTestCommand = hookFor(path.join(stateDir, "deny-list.self-test"));

  return DenyList.of({
    codexHookCommand: hookCommand,
    writeSwitches,
    confirmCodex: Effect.fn("DenyList.confirmCodex")(function* (input) {
      const warning = (reason: string) =>
        groups.pipe(
          Effect.map((current) => (Object.values(current).some(Boolean) ? reason : undefined)),
        );
      if (selfTestCommand === undefined) {
        yield* report(input.instanceId, CODEX_DRIVER, notEnforced(CODEX_ON_WINDOWS));
        return yield* warning(CODEX_ON_WINDOWS);
      }
      const unanswered = (reason: string) =>
        report(input.instanceId, CODEX_DRIVER, notEnforced(`${reason} (${input.cwd})`)).pipe(
          Effect.andThen(warning(reason)),
        );
      if (input.withoutHook === true) {
        return yield* unanswered(
          "Codex did not give the hash of Dum-E's hook, so this session started without it.",
        );
      }
      const listed = yield* input.hooks.pipe(Effect.option);
      if (listed._tag === "None") return yield* unanswered("Codex did not list its hooks.");
      const hook = findCodexDenyListHook(listed.value, hookCommand!);
      let reason: string | undefined;
      if (hook === undefined) {
        reason =
          "Codex did not load Dum-E's hook. Hooks are turned off, or launch arguments replace it.";
      } else if (hook.trustStatus !== "trusted" && hook.trustStatus !== "managed") {
        reason = "Codex does not trust Dum-E's hook.";
      } else if (!hook.enabled) {
        reason = "Dum-E's hook is turned off in Codex.";
      } else if (!hookAnswers) {
        hookAnswers = yield* Effect.promise(() => selfTest(selfTestCommand, forbidden));
        if (!hookAnswers) return yield* unanswered("Dum-E's hook program does not answer.");
      }
      const folders = uncovered.get(input.instanceId) ?? new Map<string, string>();
      uncovered.set(input.instanceId, folders);
      if (reason === undefined) folders.delete(input.cwd);
      else folders.set(input.cwd, `${reason} (${input.cwd})`);
      const [first] = folders.values();
      yield* report(
        input.instanceId,
        CODEX_DRIVER,
        first === undefined ? CODEX : notEnforced(first),
      );
      return reason === undefined ? undefined : yield* warning(reason);
    }),
    textRules: Effect.fn("DenyList.textRules")(function* (instanceId, opencode) {
      yield* report(instanceId, OPENCODE_DRIVER, TEXT_RULES);
      return denyTextRules(yield* groups, { homeDir, stateDir }, opencode);
    }),
    report,
    forget: Effect.fn("DenyList.forget")(function* (instanceId) {
      uncovered.delete(instanceId);
      yield* SubscriptionRef.update(statuses, (current) => {
        const next = new Map(current);
        next.delete(instanceId);
        return next;
      });
    }),
    status: Effect.fn("DenyList.status")(function* (instanceId, driver) {
      return statusIn(yield* SubscriptionRef.get(statuses), instanceId, driver);
    }),
    statusStream: (instances) =>
      Stream.zipLatestWith(instances, SubscriptionRef.changes(statuses), (list, current) => ({
        providers: list.map(({ instanceId, driverKind }) => ({
          instanceId,
          status: statusIn(current, instanceId, driverKind),
        })),
      })).pipe(
        // Every Codex turn reports again, mostly the same thing.
        Stream.changes,
      ),
  });
});

export const layer = Layer.effect(DenyList, make);
