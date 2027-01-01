import type { DenyListGroup } from "@dume/contracts/denyList";
import type { ServerSettings } from "@dume/contracts/settings";

import { GROUP_NAMES } from "../denyList/matcher.ts";
import type { DecisionInput } from "./DecisionLog.ts";

const LIMIT_NAMES = {
  workingMinutes: "Working time in minutes",
  turns: "Turns without you",
  tokens: "Tokens",
  agents: "Agents at once",
} as const;

const onOff = (on: boolean) => (on ? "turned on" : "turned off");

/** One entry for each safety setting a change really moved. */
export function safetySettingDecisions(
  before: ServerSettings,
  after: ServerSettings,
): ReadonlyArray<DecisionInput> {
  const changes: Array<string> = [];
  for (const group of Object.keys(after.denyList) as Array<DenyListGroup>) {
    if (before.denyList[group] !== after.denyList[group]) {
      changes.push(`Deny list: ${GROUP_NAMES[group]} ${onOff(after.denyList[group])}`);
    }
  }
  for (const limit of Object.keys(LIMIT_NAMES) as Array<keyof typeof LIMIT_NAMES>) {
    if (before.runLimits[limit] !== after.runLimits[limit]) {
      changes.push(
        `Run limit: ${LIMIT_NAMES[limit]} ${before.runLimits[limit]} → ${after.runLimits[limit]}`,
      );
    }
  }
  if (before.workflowsEnabled !== after.workflowsEnabled) {
    changes.push(`Workflows ${onOff(after.workflowsEnabled)}`);
  }
  return changes.map((action) => ({ kind: "safety_setting", outcome: "changed", action }));
}
