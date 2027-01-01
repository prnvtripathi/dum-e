import { createRunLimitLiftEnvironmentAtoms } from "@dume/client-runtime/state/run-limit-lift";
import type { ScopedThreadRef } from "@dume/contracts/environment";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadShells } from "./threads";
import { useAtomCommand } from "./use-atom-command";

export const runLimitLiftEnvironment = createRunLimitLiftEnvironmentAtoms(
  connectionAtomRuntime,
  environmentThreadShells.quietThreadShellAtom,
);

/** Lifts a thread's time and turn limits for a day, or puts them back. */
export function useSetRunLimitLift() {
  const set = useAtomCommand(runLimitLiftEnvironment.set, { reportFailure: false });
  return async ({ environmentId, threadId }: ScopedThreadRef, on: boolean) => {
    const result = await set({ environmentId, input: { threadId, on } });
    appAtomRegistry.refresh(runLimitLiftEnvironment.state({ environmentId, input: { threadId } }));
    return result;
  };
}
