// How Codex is told about the hook. Tested with Codex 0.180.0: hooks from `-c` add to the user's
// and project's hooks, a new hook is ignored until its exact hash is trusted, and the trust table
// merges with the user's own.
import type { SelfInvocation } from "@dume/shared/nodeRuntime";
import type * as CodexSchema from "effect-codex-app-server/schema";

export const CODEX_DENY_LIST_HOOK_COMMAND = "__deny-list-hook";

const quotePosix = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * Codex runs this through `$SHELL -lc`, or `cmd.exe /C` on Windows. `|| exit 2` turns a program
 * that cannot start or crashes into a block; Codex would run the tool after any other exit code.
 */
export function codexHookCommand(
  invocation: SelfInvocation,
  switchesFile: string,
  platform: NodeJS.Platform,
): string {
  const windows = platform === "win32";
  const words = [
    invocation.command,
    ...(invocation.entrypoint === undefined ? [] : [invocation.entrypoint]),
    CODEX_DENY_LIST_HOOK_COMMAND,
    switchesFile,
  ].map(windows ? (word) => `"${word}"` : quotePosix);
  // The desktop app's runtime is Electron, which runs as Node only when asked.
  const run = windows
    ? `set "ELECTRON_RUN_AS_NODE=1" && ${words.join(" ")}`
    : `ELECTRON_RUN_AS_NODE=1 ${words.join(" ")}`;
  return `${run} || exit 2`;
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
