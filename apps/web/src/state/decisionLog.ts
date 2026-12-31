import { createDecisionLogEnvironmentAtoms } from "@dume/client-runtime/state/decision-log";

import { connectionAtomRuntime } from "../connection/runtime";

export const decisionLogEnvironment = createDecisionLogEnvironmentAtoms(connectionAtomRuntime);
