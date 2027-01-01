import { createTelegramEnvironmentAtoms } from "@dume/client-runtime/state/telegram";

import { connectionAtomRuntime } from "../connection/runtime";

export const telegramEnvironment = createTelegramEnvironmentAtoms(connectionAtomRuntime);
