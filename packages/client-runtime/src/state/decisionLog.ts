import { WS_METHODS } from "@dume/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createDecisionLogEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    // The server needs settings:write for it, and the page asks only with it. Kept only while shown; the log is read again each time the page is opened.
    list: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:decision-log:list",
      tag: WS_METHODS.decisionLogList,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    // The same call, made page after page for an export.
    read: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:decision-log:read",
      tag: WS_METHODS.decisionLogList,
    }),
  };
}
