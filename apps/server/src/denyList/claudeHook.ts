import type { HookCallback, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import type { DenyListGroup, DenyListSettings } from "@dume/contracts/denyList";

import {
  checkDenyList,
  denyListMessage,
  type DenyListAction,
  type DenyListFacts,
} from "./matcher.ts";

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);

/** The actions a Claude tool call amounts to; none for tools the deny list does not cover. */
function claudeToolActions({ tool_name, tool_input, cwd }: PreToolUseHookInput): DenyListAction[] {
  const input = (typeof tool_input === "object" && tool_input !== null ? tool_input : {}) as Record<
    string,
    unknown
  >;
  const files = (kind: "read" | "edit", ...paths: unknown[]): DenyListAction[] =>
    paths.flatMap((value) => {
      const path = text(value);
      return path === undefined ? [] : [{ kind, path, cwd }];
    });
  switch (tool_name) {
    case "Bash":
    case "Monitor":
    case "PowerShell": {
      const command = text(input.command);
      if (command === undefined) return [];
      const shell = tool_name === "PowerShell" ? { shell: "powershell" as const } : {};
      return [{ kind: "command", command, cwd, ...shell }];
    }
    case "Read":
      return files("read", input.file_path);
    case "Grep":
      return files("read", input.path, input.glob);
    case "Glob":
      return files("read", input.path);
    case "Edit":
    case "MultiEdit":
    case "Write":
      return files("edit", input.file_path);
    case "NotebookEdit":
      return files("edit", input.notebook_path);
    default:
      return [];
  }
}

const denial = (reason: string) => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse" as const,
    permissionDecision: "deny" as const,
    permissionDecisionReason: reason,
  },
});

/**
 * Claude's `PreToolUse` callback. It only denies or stays silent, so permission modes keep asking
 * as before. It runs in every mode and for subagents.
 */
export const makeClaudeDenyListHook =
  (options: {
    /** Read on every call, so a switch applies to running sessions. */
    readonly readGroups: () => Promise<DenyListSettings>;
    readonly facts: DenyListFacts;
    readonly onError: (cause: unknown) => void;
    /** Told of each call denied by a rule, for the decision log. Never changes the answer. */
    readonly onBlock?: (action: DenyListAction, group: DenyListGroup | undefined) => void;
  }): HookCallback =>
  async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    let actions: ReadonlyArray<DenyListAction> = [];
    try {
      actions = claudeToolActions(input);
      if (actions.length === 0) return {};
      const groups = await options.readGroups();
      for (const action of actions) {
        const verdict = await checkDenyList(action, groups, options.facts);
        if (!verdict.allowed) {
          options.onBlock?.(action, verdict.group);
          return denial(denyListMessage(verdict));
        }
      }
      return {};
    } catch (cause) {
      // Claude runs the tool when a callback throws.
      options.onError(cause);
      const [first] = actions;
      if (first !== undefined) options.onBlock?.(first, undefined);
      return denial("Dum-E could not check this call against its deny list, so it was blocked.");
    }
  };
