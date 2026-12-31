import { createProjectNotesEnvironmentAtoms } from "@dume/client-runtime/state/project-notes";

import { connectionAtomRuntime } from "../connection/runtime";

export const projectNotesEnvironment = createProjectNotesEnvironmentAtoms(connectionAtomRuntime);
