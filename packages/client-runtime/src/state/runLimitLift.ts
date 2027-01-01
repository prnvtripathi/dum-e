import type { EnvironmentId } from "@dume/contracts/baseSchemas";
import { WS_METHODS } from "@dume/contracts/rpc";
import type { RunLimitLiftInput } from "@dume/contracts/runLimitLift";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createRunLimitLiftEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  /** Changes when a thread stops or goes on, which is when it can have reached a limit. */
  threadSignal: (ref: {
    readonly environmentId: EnvironmentId;
    readonly threadId: RunLimitLiftInput["threadId"];
  }) => Atom.Atom<unknown>,
) {
  return {
    state: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:run-limit-lift:state",
      tag: WS_METHODS.runLimitLiftState,
      staleTimeMs: 0,
      idleTtlMs: 0,
      refreshTrigger: ({ environmentId, input }) =>
        threadSignal({ environmentId, threadId: input.threadId }),
    }),
    set: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:run-limit-lift:set",
      tag: WS_METHODS.runLimitLiftSet,
    }),
  };
}
