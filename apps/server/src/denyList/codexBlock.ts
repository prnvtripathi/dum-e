// What the Codex hook says on a block, and how the server reads it back from `hook/completed`,
// which carries the hook's reason but not the call. Loaded by the hook process: no server modules.
import type { DenyListGroup } from "@dume/contracts/denyList";

import { type DenyListAction, denyListMessage, GROUP_NAMES } from "./matcher.ts";

const CALL = "\nBlocked call: ";
/** The line `codexHookCommand` adds after every denial. */
const AFTER = "\nDum-E stopped this call.";
const PREFIX = "Blocked by Dum-E's deny list (";

export const codexBlockMessage = (
  verdict: Parameters<typeof denyListMessage>[0],
  action: DenyListAction,
) =>
  `${denyListMessage(verdict)}${CALL}${
    action.kind === "command"
      ? action.command
      : `${action.kind === "read" ? "Read" : "Edit"} ${action.path}`
  }`;

/** The group and call of a block. Both are absent when the hook could not check the call. */
export function readCodexBlock(feedback: string): {
  readonly group: DenyListGroup | undefined;
  readonly call: string;
} {
  const group = (Object.keys(GROUP_NAMES) as Array<DenyListGroup>).find((key) =>
    feedback.startsWith(`${PREFIX}${GROUP_NAMES[key]})`),
  );
  const start = feedback.indexOf(CALL);
  const end = feedback.lastIndexOf(AFTER);
  return {
    group,
    call:
      group === undefined || start === -1
        ? "A call the deny list could not check"
        : feedback.slice(start + CALL.length, end > start ? end : undefined),
  };
}
