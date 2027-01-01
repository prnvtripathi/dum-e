import type { ThreadId } from "@dume/contracts/baseSchemas";
import type { DenyListGroup } from "@dume/contracts/denyList";

import { type DenyListAction, GROUP_NAMES } from "../denyList/matcher.ts";
import type { DecisionInput } from "./DecisionLog.ts";

/** A call the deny list stopped. `group` is absent when it could not be checked. */
export const denyListDecision = (
  threadId: ThreadId,
  action: string | DenyListAction,
  group: DenyListGroup | undefined,
): DecisionInput => {
  const rule = group === undefined ? "Deny list" : `Deny list: ${GROUP_NAMES[group]}`;
  return {
    kind: "deny_list",
    outcome: "blocked",
    action:
      typeof action === "string"
        ? action
        : action.kind === "command"
          ? action.command
          : `${action.kind === "read" ? "Read" : "Edit"} ${action.path}`,
    rule,
    actor: { kind: "rule", name: rule },
    threadId,
  };
};
