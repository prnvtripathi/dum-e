import { WS_METHODS } from "@dume/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createProjectNotesEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    // Kept only while shown, so notes load for the open section alone.
    list: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:project-notes:list",
      tag: WS_METHODS.projectNotesList,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    save: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:project-notes:save",
      tag: WS_METHODS.projectNotesSave,
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:project-notes:remove",
      tag: WS_METHODS.projectNotesDelete,
    }),
  };
}
