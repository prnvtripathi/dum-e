import { type DecisionLogListInput } from "@dume/contracts/decisionLog";
import { WS_METHODS } from "@dume/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { requestGuarded } from "../rpc/client.ts";
import { createEnvironmentQueryAtomFamily, createEnvironmentRpcCommand } from "./runtime.ts";

export function createDecisionLogEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    // Kept only while shown; the log is read again each time the page is opened.
    list: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:decision-log:list",
      staleTimeMs: 0,
      idleTtlMs: 0,
      execute: (input: DecisionLogListInput) => requestGuarded(WS_METHODS.decisionLogList, input),
    }),
    // The same call, made page after page for an export.
    read: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:decision-log:read",
      tag: WS_METHODS.decisionLogList,
    }),
  };
}
