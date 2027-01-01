import { createRunStopEnvironmentAtoms } from "@dume/client-runtime/state/run-stop";

import { connectionAtomRuntime } from "../connection/runtime";

export const runStopEnvironment = createRunStopEnvironmentAtoms(connectionAtomRuntime);
