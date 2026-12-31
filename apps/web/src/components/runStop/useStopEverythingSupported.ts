import { useAtomValue } from "@effect/atom-react";

import { environmentPresentations } from "../../state/presentation";

/** Whether any saved server offers Stop everything; with none, no way in is shown. */
export function useStopEverythingSupported(): boolean {
  return useAtomValue(environmentPresentations.presentationsAtom, (presentations) =>
    [...presentations.values()].some(
      (presentation) => presentation.serverConfig?.environment.capabilities.runStop === true,
    ),
  );
}
