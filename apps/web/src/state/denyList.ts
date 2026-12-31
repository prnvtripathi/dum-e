import { createDenyListEnvironmentAtoms } from "@dume/client-runtime/state/deny-list";

import { connectionAtomRuntime } from "../connection/runtime";

export const denyListEnvironment = createDenyListEnvironmentAtoms(connectionAtomRuntime);
