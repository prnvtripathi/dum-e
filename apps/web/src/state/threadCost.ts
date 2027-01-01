import { createThreadCostEnvironmentAtoms } from "@dume/client-runtime/state/thread-cost";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentThreadShells } from "./threads";

export const threadCostEnvironment = createThreadCostEnvironmentAtoms(
  connectionAtomRuntime,
  environmentThreadShells.threadShellAtom,
);
