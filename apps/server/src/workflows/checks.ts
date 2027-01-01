// What a workflow asks before it leaves agents alone with a repository: may this agent work
// unattended, and does a commit hold something that looks like a key. When in doubt the answer
// is no, and a secret's text is in no answer, error or log.
// oxlint-disable effecttsgo/node-builtin-import -- only to tell an absolute path.
import * as NodePath from "node:path";

import { DenyListGroup } from "@dume/contracts/denyList";
import { ProviderInstanceId } from "@dume/contracts/providerInstance";
import { isProviderAvailable } from "@dume/contracts/server";
import * as HostProcess from "@dume/shared/HostProcess";
import { findSecrets } from "@dume/shared/secretPatterns";
import { runsGitWithoutConsole } from "@dume/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DenyList from "../denyList/DenyList.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { scanPush } from "../vcs/pushSecretScan.ts";
import { unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";
import { checkOptions } from "./options.ts";

export interface AgentCheckOptions {
  /** A provider instance, as in Settings: `claudeAgent`, `codex`, or one you added. */
  readonly instanceId: string;
  /** The model the turn will use. */
  readonly model: string;
  /** The folder the agent will work in, whose settings can turn Auto mode off. */
  readonly cwd?: string | undefined;
}

export const AgentCheckResult = Schema.Union([
  // First, since a plain no would otherwise decode this one and drop the mark.
  Schema.Struct({
    ok: Schema.Literal(false),
    reason: Schema.String,
    /** Nothing is wrong yet, but only a turn shows the deny list. Check again after one. */
    notCheckedYet: Schema.Literal(true),
  }),
  Schema.Struct({ ok: Schema.Literal(false), reason: Schema.String }),
  Schema.Struct({ ok: Schema.Literal(true) }),
]);
export type AgentCheckResult = typeof AgentCheckResult.Type;

export interface SecretScanOptions {
  /** A folder of the repository, as an absolute path. */
  readonly cwd: string;
  /** The commit that would be pushed. */
  readonly commit: string;
  /** Where to; `origin` when left out. */
  readonly remote?: string | undefined;
}

export const SecretScanResult = Schema.Union([
  // First, since a plain no would otherwise decode this one and drop the matches.
  Schema.Struct({
    ok: Schema.Literal(false),
    reason: Schema.String,
    matches: Schema.Array(
      Schema.Struct({
        type: Schema.String,
        /** Null for a commit message. */
        file: Schema.NullOr(Schema.String),
        line: Schema.Number,
      }),
    ),
    /** There are more matches than are listed. */
    more: Schema.Boolean,
  }),
  /** The scan did not finish, which says nothing about the commit. */
  Schema.Struct({ ok: Schema.Literal(false), reason: Schema.String }),
  Schema.Struct({ ok: Schema.Literal(true) }),
]);
export type SecretScanResult = typeof SecretScanResult.Type;

export class Checks extends Context.Service<
  Checks,
  {
    readonly agent: (options: AgentCheckOptions) => Effect.Effect<AgentCheckResult>;
    readonly secrets: (options: SecretScanOptions) => Effect.Effect<SecretScanResult>;
  }
>()("dume/workflows/checks") {}

const no = (reason: string) => ({ ok: false as const, reason });

/** For an engine built without providers, as in tests. */
export const unavailableChecks = Checks.of({
  agent: Effect.fn("Checks.agent")(() => Effect.succeed(no("This server cannot check agents."))),
  secrets: Effect.fn("Checks.secrets")(() =>
    Effect.succeed(no("This server cannot scan for secrets.")),
  ),
});

const SCAN_LIMIT = "10 minutes";

export const make = Effect.gen(function* () {
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const denyList = yield* DenyList.DenyList;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const hostEnv = yield* HostProcess.Environment;
  const homeDir = yield* HostProcess.HomeDirectory;

  const agent = Effect.fn("Checks.agent")(function* (options: AgentCheckOptions) {
    const name = options.instanceId;
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) return no("Dum-E could not read its settings.");
    const off = DenyListGroup.literals.filter((group) => current.value.denyList[group] !== true);
    if (off.length > 0) {
      return no(`Turn on every deny list group in Settings. Off: ${off.join(", ")}.`);
    }
    const provider = (yield* registry.getProviders).find((each) => each.instanceId === name);
    if (!provider || !isProviderAvailable(provider)) {
      return no(`There is no provider "${name}" on this server. Check the name in Settings.`);
    }
    if (!provider.enabled) return no(`${name} is turned off. Turn it on in Settings.`);
    if (provider.driver !== "claudeAgent" && provider.driver !== "codex") {
      return no(`Only Claude and Codex can work unattended. ${name} is neither.`);
    }
    if (!provider.installed || provider.status === "error" || provider.status === "disabled") {
      return no(`${name} is not ready. Check it in Settings.`);
    }
    if (provider.auth.status !== "authenticated") return no(`Sign in to ${name}.`);
    const modes = provider.supportedRuntimeModes;
    const limits = yield* registry.runtimeModeLimits({
      instanceId: ProviderInstanceId.make(name),
      scanCwd: options.cwd ?? homeDir,
    });
    if (
      (modes !== undefined && modes.length > 0 && !modes.includes("auto")) ||
      limits.some((limit) => limit.mode === "auto")
    ) {
      return no(`${name} cannot run in Auto mode here, so it would wait for approvals.`);
    }
    if (
      !provider.models.some(
        (model) => model.slug === options.model || model.aliases?.includes(options.model),
      )
    ) {
      return no(`${name} does not list the model "${options.model}".`);
    }
    const status = yield* denyList.status(provider.instanceId, provider.driver);
    if (status === null) {
      return {
        ...no(`The deny list on ${name} is not checked yet. Check again after one of its turns.`),
        notCheckedYet: true as const,
      };
    }
    for (const group of DenyListGroup.literals) {
      const found = status[group];
      if (found.state === "not-enforced") {
        return no(`The deny list does not cover ${group} on ${name}. ${found.reason}`);
      }
    }
    return { ok: true as const };
  });

  const scan = Effect.fnUntraced(function* (cwd: string, remote: string, commit: string) {
    const env = {
      ...hostEnv,
      ...unsetInheritedRepositoryEnv(hostEnv, platform),
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
    };
    const spawn = (args: ReadonlyArray<string>) =>
      spawner.spawn(
        ChildProcess.make("git", args, {
          cwd,
          env,
          forceKillAfter: "1 second",
          ...(runsGitWithoutConsole(platform, "git", args)
            ? { detached: true, windowsHide: true }
            : {}),
        }),
      );
    // Without a remote the scan would still run, but it could not say what a push adds.
    const found = yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawn(["remote", "get-url", "--push", "--", remote]);
        return yield* child.exitCode;
      }),
    );
    if (found !== 0) return no(`There is no remote "${remote}" to push to.`);
    const scanned = yield* scanPush({
      // Nothing is pushed. A commit needs a whole branch name to go to, and any will do.
      args: ["push", remote, `${commit}:refs/heads/dume-secret-scan`],
      approved: undefined,
      // Only an approval is made with it, and there is no one here to approve.
      digest: () => Effect.succeed(""),
      spawn,
    });
    if (scanned._tag === "push") return { ok: true as const };
    return {
      ...no("The commit holds something that looks like a secret."),
      matches: scanned.scan.matches.map((match) => ({
        type: match.kind,
        file: match.path,
        line: match.line,
      })),
      more: scanned.scan.truncated,
    };
  });

  const secrets = Effect.fn("Checks.secrets")(function* (options: SecretScanOptions) {
    const failed = (why: string) => no(`Could not scan for secrets. ${why}`);
    return yield* scan(options.cwd, options.remote ?? "origin", options.commit).pipe(
      // A step cannot be interrupted, and the time limit has to be able to end Git.
      Effect.interruptible,
      Effect.timeoutOption(SCAN_LIMIT),
      Effect.map(Option.getOrElse(() => failed(`It took more than ${SCAN_LIMIT}.`))),
      // No cause is kept: nothing from the scan's output may reach an answer.
      Effect.catch((error) =>
        Effect.succeed(
          failed(error._tag === "PushScanFailed" ? error.why : "Git could not be run."),
        ),
      ),
      Effect.catchDefect(() => Effect.succeed(failed("The scan stopped unexpectedly."))),
    );
  });

  return Checks.of({ agent, secrets });
});

const text = (call: string, options: object | undefined, key: string) => {
  const value = (options as Record<string, unknown> | undefined)?.[key];
  if (typeof value !== "string" || value === "") throw new Error(`${call} needs \`${key}\`.`);
  return value;
};

/** Inside `step` only: the answer changes. */
export const agents = {
  Result: AgentCheckResult,
  check: (options: AgentCheckOptions) =>
    Effect.flatMap(Checks, (checks) => {
      checkOptions("agents.check", options, ["instanceId", "model", "cwd"]);
      text("agents.check", options, "instanceId");
      text("agents.check", options, "model");
      if (options.cwd !== undefined && !NodePath.isAbsolute(options.cwd)) {
        throw new Error("agents.check's `cwd` is an absolute path.");
      }
      return checks.agent(options);
    }),
};

/** `scan` inside `step` only: the answer changes. */
export const secrets = {
  Result: SecretScanResult,
  /** The kinds of key `text` holds, if any, and never the key. */
  find: (text: string): ReadonlyArray<string> => [
    ...new Set(
      text
        .split("\n")
        .flatMap(findSecrets)
        .map((found) => found.label),
    ),
  ],
  scan: (options: SecretScanOptions) =>
    Effect.flatMap(Checks, (checks) => {
      checkOptions("secrets.scan", options, ["cwd", "commit", "remote"]);
      // A relative folder would be read from the server's own, which may be another repository.
      if (!NodePath.isAbsolute(text("secrets.scan", options, "cwd"))) {
        throw new Error("secrets.scan's `cwd` is an absolute path.");
      }
      // A colon would name another source or destination to the push that is scanned.
      if (!/^[^-:\s][^:\s]*$/.test(text("secrets.scan", options, "commit"))) {
        throw new Error("secrets.scan's `commit` is one commit, such as an ID or a branch name.");
      }
      if (options.remote !== undefined) text("secrets.scan", options, "remote");
      return checks.secrets(options);
    }),
};
