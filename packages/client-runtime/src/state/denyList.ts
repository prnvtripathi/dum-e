import {
  DenyListGroup,
  type DenyListGroupStatus,
  type DenyListSettings,
  type DenyListStatus,
} from "@dume/contracts/denyList";
import { WS_METHODS } from "@dume/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcSubscriptionAtomFamily } from "./runtime.ts";

export function createDenyListEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    status: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:deny-list:status",
      tag: WS_METHODS.subscribeDenyListStatus,
    }),
  };
}

export type DenyListCell =
  | DenyListGroupStatus
  | { readonly state: "off" }
  | { readonly state: "unchecked" };

/** What the table may claim for one agent and group. A null status was never confirmed. */
export function denyListCell(
  status: DenyListStatus | null,
  group: DenyListGroup,
  switches: DenyListSettings,
): DenyListCell {
  if (!switches[group]) return { state: "off" };
  return status === null ? { state: "unchecked" } : status[group];
}

/** One agent's reasons for the groups that are on, each with the groups it covers. */
export function denyListNotes(status: DenyListStatus, switches: DenyListSettings) {
  const notes = new Map<string, DenyListGroup[]>();
  for (const group of DenyListGroup.literals) {
    const cell = denyListCell(status, group, switches);
    if (!("reason" in cell)) continue;
    notes.set(cell.reason, [...(notes.get(cell.reason) ?? []), group]);
  }
  return [...notes].map(([reason, groups]) => ({ reason, groups }));
}
