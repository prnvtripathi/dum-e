import type { ScopedThreadRef } from "@dume/contracts/environment";
import { WS_METHODS } from "@dume/contracts/rpc";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createThreadCostEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>,
) {
  return {
    // Read when the Overview shows them, and kept for 5 minutes. Nothing polls.
    projects: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:project-costs",
      tag: WS_METHODS.serverGetProjectCosts,
      staleTimeMs: 5 * 60_000,
      idleTtlMs: 5 * 60_000,
    }),
    // Read while shown, and again when a run moves on. Nothing polls.
    thread: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:thread-cost",
      tag: WS_METHODS.serverGetThreadCost,
      staleTimeMs: 0,
      idleTtlMs: 0,
      refreshTrigger: ({ environmentId, input }) => {
        const shell = threadShellAtom({ environmentId, threadId: input.threadId });
        return Atom.make((get) => {
          const run = get(shell)?.latestRun;
          return `${run?.runId}:${run?.status}:${run?.completedAt}`;
        });
      },
    }),
  };
}
