// The program Codex runs before each tool call. It starts per call, so it loads only the matcher:
// no Effect and no server modules.
// oxlint-disable effecttsgo/node-builtin-import -- a hook process with no Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { DenyListSettings } from "@dume/contracts/denyList";

import { gitBranches } from "./gitBranches.ts";
import { checkDenyList, denyListMessage, type DenyListAction } from "./matcher.ts";

/** Codex gives a hook 30s and runs the tool when that passes, so deny well before. */
const DEADLINE_MS = 15_000;

const ALL_ON: DenyListSettings = {
  "force-push": true,
  "protected-branches": true,
  "destroy-infrastructure": true,
  "credential-files": true,
  "agent-rules": true,
};

/** A file that cannot be read leaves every group on. */
function readSwitches(file: string): DenyListSettings {
  try {
    const stored = JSON.parse(NodeFS.readFileSync(file, "utf8")) as Record<string, unknown>;
    const groups = { ...ALL_ON };
    for (const group of Object.keys(ALL_ON) as Array<keyof DenyListSettings>) {
      if (stored[group] === false) Object.assign(groups, { [group]: false });
    }
    return groups;
  } catch {
    return ALL_ON;
  }
}

const PATCH_PATH = /^\s*\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$/gm;

/** The actions a Codex tool call amounts to. Throws on input it cannot read. */
export function codexToolActions(input: unknown): DenyListAction[] {
  const { tool_name, tool_input, cwd } = input as Record<string, unknown>;
  const command = (tool_input as Record<string, unknown> | undefined)?.command;
  if (typeof tool_name !== "string" || typeof cwd !== "string" || typeof command !== "string") {
    throw new Error("Unexpected hook input.");
  }
  if (tool_name === "apply_patch") {
    const paths = [...command.matchAll(PATCH_PATH)].map((match) => match[1]!);
    if (paths.length === 0) throw new Error("The patch names no file.");
    return paths.map((path) => ({ kind: "edit", path, cwd }));
  }
  // oxlint-disable-next-line dume/no-global-process-runtime -- a hook process with no Effect runtime.
  const shell = process.platform === "win32" ? { shell: "powershell" as const } : {};
  return [{ kind: "command", command, cwd, ...shell }];
}

/** Why the call is denied, or undefined to stay silent. */
async function judge(stdin: string, switchesFile: string): Promise<string | undefined> {
  const facts = {
    homeDir: NodeOS.homedir(),
    stateDir: NodePath.dirname(switchesFile),
    ...gitBranches,
  };
  const groups = readSwitches(switchesFile);
  for (const action of codexToolActions(JSON.parse(stdin))) {
    const verdict = await checkDenyList(action, groups, facts);
    if (!verdict.allowed) return denyListMessage(verdict);
  }
  return undefined;
}

const FAILED = "Dum-E could not check this call against its deny list, so it was blocked.";

/**
 * Denies with exit code 2 and the reason on stderr, which Codex honours even when a shell profile
 * has written to stdout. Codex runs the tool after any other failure.
 */
export async function runCodexDenyListHook(switchesFile: string): Promise<void> {
  const deny = (reason: string) => {
    process.exitCode = 2;
    process.stderr.write(`${reason}\n`, () => process.exit(2));
  };
  // oxlint-disable-next-line effecttsgo/global-timers -- a hook process with no Effect runtime.
  const deadline = setTimeout(() => deny(FAILED), DEADLINE_MS);
  try {
    let stdin = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) stdin += chunk;
    const reason = await judge(stdin, switchesFile);
    if (reason !== undefined) deny(reason);
  } catch (cause) {
    deny(`${FAILED} ${cause instanceof Error ? cause.message : ""}`);
  } finally {
    clearTimeout(deadline);
  }
}
