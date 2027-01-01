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
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as CodexSchema from "effect-codex-app-server/schema";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { codexHookCommand, findCodexDenyListHook } from "./codexLaunch.ts";
import { CODEX_PLANNING_FILE, type CodexPlanning } from "./codexPlanning.ts";
import { DENIAL_PREFIX } from "./matcher.ts";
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

const WORDING =
  "Dum-E can only match the wording of a command here, so other ways of writing it get through.";
const SHELL = "Shell commands that read or change files also get through.";
const NEXT_TURN = "Switch changes apply from its next turn.";
const partly = (...reason: ReadonlyArray<string>) =>
  ({ state: "partly", reason: [...reason, NEXT_TURN].join(" ") }) as const;
const TEXT_RULES: DenyListStatus = {
  "force-push": partly(WORDING),
  "protected-branches": partly(
    "A plain git push while on a protected branch is not caught. Only main and master are recognised.",
    WORDING,
  ),
  "destroy-infrastructure": partly(WORDING),
  "credential-files": partly(
    WORDING,
    SHELL,
    "OpenCode also leaves .aws/credentials, .netrc and other credential files readable to a session or project in your home folder.",
  ),
  "agent-rules": partly(WORDING, SHELL),
};

export const CLAUDE_IN_BARE_MODE =
  "Claude was started in bare mode, which turns off Dum-E's checks. Remove --bare or CLAUDE_CODE_SIMPLE.";
const STALE_SWITCHES = "Dum-E could not save your switches, so Codex may still use old ones.";

/** One running agent process, which can be unprotected while others of its instance are not. */
export interface DenyListSession {
  readonly instanceId: ProviderInstanceId;
  /** Records why this session, or one folder of it, runs unchecked; undefined once it does not. */
  readonly unprotected: (key: string, reason: string | undefined) => Effect.Effect<void>;
}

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
    child.on("close", (code) => resolve(code === 2 && stderr.includes(DENIAL_PREFIX)));
    child.stdin.on("error", () => resolve(false));
    child.stdin.end(forbidden);
  });
}

export class DenyList extends Context.Service<
  DenyList,
  {
    /** The hook Codex is started with. Undefined on Windows, where there is none. */
    readonly codexHookCommand: string | undefined;
    /** The absolute path `DUME_WORKFLOWS` names, if it is set. */
    readonly workflows: string | undefined;
    /** Brings the switches file up to date. */
    readonly writeSwitches: Effect.Effect<void>;
    /**
     * Checks that Codex runs the hook for this folder and records the answer. Returns why it does
     * not, when some group is on.
     */
    readonly confirmCodex: <E, R>(input: {
      readonly session: DenyListSession;
      readonly cwd: string;
      readonly hooks: Effect.Effect<CodexSchema.V2HooksListResponse, E, R>;
      /** The session was started with no hook, because Codex did not give its hash. */
      readonly withoutHook?: boolean;
    }) => Effect.Effect<string | undefined, never, R>;
    /**
     * Tells the hook that a Codex thread plans from now on, or no longer does. Fails only when it
     * cannot be told that one plans.
     */
    readonly setCodexPlanning: (
      nativeThreadId: string,
      planning: boolean,
    ) => Effect.Effect<void, PlatformError.PlatformError>;
    readonly textRules: (opencode: OpenCodeLine) => Effect.Effect<ReadonlyArray<DenyTextRule>>;
    /** OpenCode took the rules, so the instance is partly covered. */
    readonly accepted: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
    /** Lasts as long as the scope. Its instance is not enforced while it is unprotected. */
    readonly openSession: (
      instanceId: ProviderInstanceId,
      driver: ProviderDriverKind,
    ) => Effect.Effect<DenyListSession, never, Scope.Scope>;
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
  const workflows = Option.getOrUndefined(
    Option.map(yield* ServerConfig.workflowsOverride, (given) => path.resolve(given)),
  );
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
    platform === "win32" ? undefined : codexHookCommand(invocation, file, workflows);
  const hookCommand = hookFor(switchesFile);

  // The defaults block everything, so a settings read failure does not open anything.
  const groups = serverSettings.getSettings.pipe(
    Effect.map((settings) => settings.denyList),
    Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS.denyList),
  );

  interface Unprotected {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly reasons: ReadonlyMap<string, string>;
  }
  interface State {
    readonly reported: ReadonlyMap<
      ProviderInstanceId,
      { readonly driver: ProviderDriverKind; readonly status: DenyListStatus }
    >;
    readonly sessions: ReadonlyMap<DenyListSession, Unprotected>;
    /** The switches file may still turn off a group that is on. */
    readonly staleSwitches: boolean;
  }
  const state = yield* SubscriptionRef.make<State>({
    reported: new Map(),
    sessions: new Map(),
    staleSwitches: false,
  });
  const report = (
    instanceId: ProviderInstanceId,
    driver: ProviderDriverKind,
    status: DenyListStatus,
  ) =>
    SubscriptionRef.update(state, (current) => ({
      ...current,
      reported: new Map(current.reported).set(instanceId, { driver, status }),
    }));
  const statusIn = (
    current: State,
    instanceId: ProviderInstanceId,
    driver: ProviderDriverKind,
  ): DenyListStatus | null => {
    if (!ENFORCING.has(driver)) return UNSUPPORTED;
    if (driver === CODEX_DRIVER && current.staleSwitches) return notEnforced(STALE_SWITCHES);
    for (const session of current.sessions.values()) {
      if (session.instanceId !== instanceId || session.driver !== driver) continue;
      const [first] = session.reasons.values();
      if (first !== undefined) return notEnforced(first);
    }
    // An instance ID can move to another agent, whose report is not the old one's.
    const reported = current.reported.get(instanceId);
    return reported?.driver === driver ? reported.status : null;
  };
  const setStaleSwitches = (staleSwitches: boolean) =>
    SubscriptionRef.update(state, (current) => ({ ...current, staleSwitches }));

  // The hook reads a missing file as every group on, so a file that cannot be written is removed.
  const writeSwitches = groups.pipe(
    Effect.flatMap((current) =>
      writeFileStringAtomically({ filePath: switchesFile, contents: encodeSwitches(current) }),
    ),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
    Effect.provideService(HostProcess.Platform, platform),
    Effect.andThen(setStaleSwitches(false)),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not write the deny list.", { cause }).pipe(
        Effect.andThen(fileSystem.remove(switchesFile, { force: true })),
        Effect.andThen(setStaleSwitches(false)),
        Effect.catchCause((removeCause) =>
          Effect.logWarning("Could not remove the old deny list.", { cause: removeCause }).pipe(
            Effect.andThen(setStaleSwitches(true)),
          ),
        ),
      ),
    ),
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

  const planningFile = path.join(stateDir, CODEX_PLANNING_FILE);
  // No Codex process outlives the server, so neither does its planning.
  yield* fileSystem.remove(planningFile, { force: true }).pipe(Effect.ignoreCause({ log: true }));
  const planningPermit = yield* Semaphore.make(1);
  let planningSince: CodexPlanning = {};
  const setCodexPlanning = Effect.fn("DenyList.setCodexPlanning")(
    function* (nativeThreadId: string, planning: boolean) {
      if (nativeThreadId in planningSince === planning) return;
      const { [nativeThreadId]: _ended, ...others } = planningSince;
      const next = planning
        ? { ...others, [nativeThreadId]: yield* Clock.currentTimeMillis }
        : others;
      yield* writeFileStringAtomically({
        filePath: planningFile,
        contents: encodeJson(next),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.catch((error) =>
          planning
            ? Effect.fail(error)
            : Effect.logWarning("Could not end Codex's planning hold.", { cause: error }),
        ),
      );
      planningSince = next;
    },
    (effect) => planningPermit.withPermits(1)(effect),
  );

  const openSession = (instanceId: ProviderInstanceId, driver: ProviderDriverKind) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const session: DenyListSession = {
          instanceId,
          unprotected: (key, reason) =>
            SubscriptionRef.update(state, (current) => {
              const reasons = new Map(current.sessions.get(session)?.reasons);
              if (reason === undefined) reasons.delete(key);
              else reasons.set(key, reason);
              const sessions = new Map(current.sessions);
              if (reasons.size === 0) sessions.delete(session);
              else sessions.set(session, { instanceId, driver, reasons });
              return { ...current, sessions };
            }),
        };
        return session;
      }),
      (session) =>
        SubscriptionRef.update(state, (current) => {
          const sessions = new Map(current.sessions);
          sessions.delete(session);
          return { ...current, sessions };
        }),
    );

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
    workflows,
    writeSwitches,
    setCodexPlanning,
    confirmCodex: Effect.fn("DenyList.confirmCodex")(function* (input) {
      const { session, cwd } = input;
      const warning = (reason: string) =>
        groups.pipe(
          Effect.map((current) => (Object.values(current).some(Boolean) ? reason : undefined)),
        );
      if (selfTestCommand === undefined) {
        yield* report(session.instanceId, CODEX_DRIVER, notEnforced(CODEX_ON_WINDOWS));
        return yield* warning(CODEX_ON_WINDOWS);
      }
      const unprotected = (key: string, reason: string) =>
        session.unprotected(key, `In ${cwd}: ${reason}`).pipe(Effect.andThen(warning(reason)));
      // Nothing clears this one: the process runs without the hook until it ends.
      if (input.withoutHook === true) {
        return yield* unprotected(
          "",
          "Dum-E could not add its check when this Codex session started. Start a new session to try again.",
        );
      }
      // No answer stays until this session gets one, about any folder.
      const listed = yield* input.hooks.pipe(Effect.option);
      if (listed._tag === "None") {
        return yield* unprotected("unanswered", "Codex did not list its hooks.");
      }
      const hook = findCodexDenyListHook(listed.value, hookCommand!);
      let reason: string | undefined;
      if (hook === undefined) {
        reason =
          "Codex is not running Dum-E's check. Its settings or launch arguments turn hooks off.";
      } else if (hook.trustStatus !== "trusted" && hook.trustStatus !== "managed") {
        reason = "Codex refused to run Dum-E's check.";
      } else if (!hook.enabled) {
        reason =
          "Codex is not running Dum-E's check. Its settings or launch arguments turn hooks off.";
      } else if (!hookAnswers) {
        hookAnswers = yield* Effect.promise(() => selfTest(selfTestCommand, forbidden));
        if (!hookAnswers) {
          return yield* unprotected("unanswered", "Dum-E's check did not respond.");
        }
      }
      // Recorded before the old entry goes, so the row never looks covered in between.
      yield* session.unprotected(cwd, reason === undefined ? undefined : `In ${cwd}: ${reason}`);
      if (reason === undefined) yield* report(session.instanceId, CODEX_DRIVER, CODEX);
      yield* session.unprotected("unanswered", undefined);
      if (reason !== undefined) return yield* warning(reason);
      const { staleSwitches } = yield* SubscriptionRef.get(state);
      return staleSwitches ? yield* warning(STALE_SWITCHES) : undefined;
    }),
    textRules: Effect.fn("DenyList.textRules")(function* (opencode) {
      // OpenCode names a file by its real path or by the link it was given.
      const real =
        workflows === undefined
          ? []
          : [
              workflows,
              yield* fileSystem.realPath(workflows).pipe(Effect.orElseSucceed(() => workflows)),
            ];
      return denyTextRules(
        yield* groups,
        { homeDir, stateDir, workflows: [...new Set(real)] },
        opencode,
      );
    }),
    accepted: Effect.fn("DenyList.accepted")((instanceId) =>
      report(instanceId, OPENCODE_DRIVER, TEXT_RULES),
    ),
    openSession,
    report,
    forget: Effect.fn("DenyList.forget")(function* (instanceId) {
      yield* SubscriptionRef.update(state, (current) => {
        const reported = new Map(current.reported);
        reported.delete(instanceId);
        return { ...current, reported };
      });
    }),
    status: Effect.fn("DenyList.status")(function* (instanceId, driver) {
      return statusIn(yield* SubscriptionRef.get(state), instanceId, driver);
    }),
    statusStream: (instances) =>
      Stream.zipLatestWith(instances, SubscriptionRef.changes(state), (list, current) => ({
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
