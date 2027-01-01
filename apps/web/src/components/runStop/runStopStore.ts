import { thrownErrorMessage } from "@dume/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@dume/client-runtime/state/runtime";
import {
  everythingStopped,
  STOP_ANSWER_TIMEOUT_MS,
  stopServerList,
  stopServers,
  type StopOutcome,
  type StopServer,
} from "@dume/client-runtime/state/run-stop";
import type { EnvironmentId } from "@dume/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { create } from "zustand";

import { isElectron } from "../../env";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { runStopEnvironment } from "../../state/runStop";
import { stopDeniedAtom } from "./useStopEverythingSupported";

type RunStopDialog =
  | {
      readonly kind: "stop";
      readonly servers: ReadonlyArray<StopServer>;
      /** Null while the person is still choosing which servers. */
      readonly outcomes: ReadonlyMap<EnvironmentId, StopOutcome> | null;
    }
  | { readonly kind: "release"; readonly environmentId: EnvironmentId; readonly label: string };

export const useRunStopStore = create<{ readonly dialog: RunStopDialog | null }>(() => ({
  dialog: null,
}));

export const closeRunStopDialog = () => useRunStopStore.setState({ dialog: null });

export const openReleaseDialog = (environmentId: EnvironmentId, label: string) =>
  useRunStopStore.setState({ dialog: { kind: "release", environmentId, label } });

function readServers(): ReadonlyArray<StopServer> {
  const primaryId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  return stopServerList(
    [...presentations].map(([environmentId, { entry, connection, serverConfig }]) => ({
      environmentId,
      label: entry.target.label,
      isPrimary: environmentId === primaryId,
      connected: connection.phase === "connected",
      supportsStop:
        serverConfig === null ? null : serverConfig.environment.capabilities.runStop === true,
      denied: appAtomRegistry.get(stopDeniedAtom(environmentId)),
    })),
  );
}

/**
 * The device name a stop is recorded under: on desktop, the machine its own server runs on. A
 * browser has none, so the server words it.
 */
function stopFrom(): string | undefined {
  const primaryId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  if (!isElectron || primaryId === null) return undefined;
  return appAtomRegistry.get(environmentPresentations.presentationsAtom).get(primaryId)
    ?.serverConfig?.environment.label;
}

export async function stopSelectedServers(
  servers: ReadonlyArray<StopServer>,
  selected: ReadonlySet<EnvironmentId>,
): Promise<void> {
  const outcomes = new Map<EnvironmentId, StopOutcome>();
  const publish = () =>
    useRunStopStore.setState({
      dialog: { kind: "stop", servers, outcomes: new Map(outcomes) },
    });
  // Only a dialog the person opened follows along; a single server stops without one.
  const following = () => {
    const { dialog } = useRunStopStore.getState();
    return dialog?.kind === "stop" && dialog.servers === servers;
  };
  const from = stopFrom();
  await Effect.runPromise(
    stopServers({
      servers,
      selected,
      timeoutMs: STOP_ANSWER_TIMEOUT_MS,
      stop: async (environmentId) => {
        const result = await runAtomCommand(appAtomRegistry, runStopEnvironment.stop, {
          environmentId,
          input: from ? { from } : {},
        });
        return result._tag === "Success"
          ? { ok: true, report: result.value.report }
          : { ok: false, message: thrownErrorMessage(squashAtomCommandFailure(result)) ?? "" };
      },
      onOutcome: (environmentId, outcome) => {
        outcomes.set(environmentId, outcome);
        if (following()) publish();
      },
    }),
  );
  // Anything that did not stop is shown, also after the dialog was closed.
  const asked = [...selected].flatMap((id) => outcomes.get(id) ?? []);
  if (!everythingStopped(asked)) publish();
}

/**
 * The one action behind the button, the command palette and the keybinding. With one server it
 * stops at once; with several it asks which. It never releases.
 */
export function requestStopEverything(): void {
  const servers = readServers();
  if (servers.length === 0) return;
  if (servers.length === 1) {
    void stopSelectedServers(servers, new Set(servers.map((server) => server.environmentId)));
    return;
  }
  if (useRunStopStore.getState().dialog?.kind === "stop") return;
  useRunStopStore.setState({ dialog: { kind: "stop", servers, outcomes: null } });
}
