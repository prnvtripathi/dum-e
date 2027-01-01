// How Codex is told about the hook. Tested with Codex 0.180.0: hooks from `-c` add to the user's
// and project's hooks, a new hook is ignored until its exact hash is trusted, and the trust table
// merges with the user's own.
import type { SelfInvocation } from "@dume/shared/nodeRuntime";
import type * as CodexSchema from "effect-codex-app-server/schema";

const CODEX_DENY_LIST_HOOK_COMMAND = "__deny-list-hook";

const quotePosix = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

// Reads well after the hook's own reason, and alone when the hook was killed.
const STOPPED = "Dum-E stopped this call. With no reason above, its deny list could not check it.";

/**
 * Codex runs this with the session's shell, on macOS and Linux normally the detected one with `-c`.
 * It runs the tool unless the hook exits 2 with something on stderr, so every failure of the
 * program, including one that cannot start or is killed, has to end that way. There is no Windows
 * form: Codex uses PowerShell there.
 */
export function codexHookCommand(
  invocation: SelfInvocation,
  switchesFile: string,
  // In the command, since the environment a hook gets is not Dum-E's to trust.
  workflows?: string,
): string {
  const words = [
    invocation.command,
    ...(invocation.entrypoint === undefined ? [] : [invocation.entrypoint]),
    CODEX_DENY_LIST_HOOK_COMMAND,
    switchesFile,
    ...(workflows === undefined ? [] : [workflows]),
  ].map(quotePosix);
  // The desktop app's runtime is Electron, which runs as Node only when asked.
  return `ELECTRON_RUN_AS_NODE=1 ${words.join(" ")} || { echo ${quotePosix(STOPPED)} >&2; exit 2; }`;
}

/** A TOML basic string is written like a JSON one. */
const toml = (value: string) => JSON.stringify(value);

export const codexHookArgs = (command: string): ReadonlyArray<string> => [
  "-c",
  `hooks.PreToolUse=[{matcher="^(Bash|apply_patch)$",hooks=[{type="command",command=${toml(command)},timeout=30}]}]`,
];

/** Trusts only this hook, for this launch. Nothing is written to the Codex home. */
export const codexHookTrustArgs = (key: string, hash: string): ReadonlyArray<string> => [
  "-c",
  `hooks.state={${toml(key)}={trusted_hash=${toml(hash)},enabled=true}}`,
];

/** Dum-E's hook in a `hooks/list` answer for one folder. */
export function findCodexDenyListHook(response: CodexSchema.V2HooksListResponse, command: string) {
  return response.data
    .flatMap((entry) => entry.hooks)
    .find(
      (hook) => hook.source === "sessionFlags" && "command" in hook && hook.command === command,
    );
}
