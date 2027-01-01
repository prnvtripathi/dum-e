import { sessionDeniesScope } from "@dume/client-runtime/state/session";
import type { EnvironmentId } from "@dume/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";

import { environmentPresentations } from "../../state/presentation";
import { runStopEnvironment } from "../../state/runStop";
import { environmentSession } from "../../state/session";

/**
 * True once the server has said this connection may not stop it. Not `!permissionAtom`, which
 * is also false before the session has loaded and would block a stop that is allowed.
 */
export const stopDeniedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const session = get(environmentSession.sessionStateAtom(environmentId));
    return runStopEnvironment.stop
      .requiredScopes()
      .some((scope) => sessionDeniesScope(session, scope));
  }),
);

const stopSupportedAtom = Atom.make((get) =>
  [...get(environmentPresentations.presentationsAtom)].some(
    ([environmentId, presentation]) =>
      presentation.serverConfig?.environment.capabilities.runStop === true &&
      !get(stopDeniedAtom(environmentId)),
  ),
);

/** Whether any saved server can be stopped from here; with none, no way in is shown. */
export function useStopEverythingSupported(): boolean {
  return useAtomValue(stopSupportedAtom);
}
