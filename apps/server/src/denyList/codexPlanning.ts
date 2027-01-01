// What holds Codex while a thread plans, beside its read-only sandbox. Tested with Codex 0.180.0: a
// command that the user's allow rules match runs outside the sandbox, and a subagent keeps the
// sandbox it was started with. No Effect: a hook process loads this too.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- loaded by a hook process with no Effect runtime.
import * as NodeFS from "node:fs";

import { type Command, parse } from "unbash";

/** When each planning thread began, by Codex thread ID. Beside the switches file. */
export type CodexPlanning = Readonly<Record<string, number>>;
export const CODEX_PLANNING_FILE = "codex-planning.json";

const EARLIER_SUBAGENT =
  "This subagent was started before planning, so it could change files. Start a new one.";

/** Nobody plans without the file. One that cannot be read throws, which denies the call. */
function planningSince(file: string, threadId: string): number | undefined {
  let text: string;
  try {
    text = NodeFS.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  return (JSON.parse(text) as CodexPlanning)[threadId];
}

/** Codex thread IDs are UUIDv7, so they start with the time they were made. */
const madeAt = (threadId: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-7/.test(threadId)
    ? Number.parseInt(threadId.slice(0, 13).replace("-", ""), 16)
    : 0;

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** Silent unless the call's thread is planning. `session_id` is the main thread's. */
export function holdWhilePlanning(
  file: string,
  input: unknown,
): { readonly deny: string } | { readonly output: string } | undefined {
  const { session_id, agent_id, tool_name, tool_input } = input as Record<string, unknown>;
  if (typeof session_id !== "string") return undefined;
  const since = planningSince(file, session_id);
  if (since === undefined) return undefined;
  if (typeof agent_id === "string" && madeAt(agent_id) < since) return { deny: EARLIER_SUBAGENT };
  if (tool_name !== "Bash") return undefined;
  const { command } = tool_input as { readonly command: string };
  return {
    output: JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        // No allow rule matches this form, so the command stays in the sandbox.
        updatedInput: { ...(tool_input as object), command: `eval ${quote(command)}` },
      },
    }),
  };
}

/** The words of a script that is one plain command. */
function plainWords(script: string): ReadonlyArray<string> | undefined {
  const { commands } = parse(script);
  const only = commands.length === 1 ? (commands[0] as { command?: unknown }) : undefined;
  const node = (only?.command ?? only) as Command | undefined;
  if (node?.type !== "Command" || node.name === undefined || node.redirects.length > 0) return;
  return [node.name.value, ...node.args.map((arg) => (arg.type === "Word" ? arg.value : arg.text))];
}

/** A command as the agent wrote it, without the form it was held in. */
export function shownCodexCommand(command: string): string {
  if (!command.includes("eval '")) return command;
  const held = (script: string) => {
    const words = plainWords(script);
    const [name, original, ...rest] = words ?? [];
    return name === "eval" && original !== undefined && rest.length === 0
      ? `eval ${quote(original)}` === script
        ? original
        : undefined
      : undefined;
  };
  const words = plainWords(command);
  if (words?.[0] === "eval") return held(command) ?? command;
  if (words?.length !== 3 || !/^-l?c$/.test(words[1]!)) return command;
  const original = held(words[2]!);
  return original === undefined ? command : `${words[0]} ${words[1]} ${quote(original)}`;
}
