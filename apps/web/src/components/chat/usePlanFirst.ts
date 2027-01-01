import type { EnvironmentId, ThreadId } from "@dume/contracts/baseSchemas";
import type { ProviderInstanceId } from "@dume/contracts/providerInstance";
import type { ProviderInteractionMode } from "@dume/contracts/providerPolicy";
import { thrownErrorMessage } from "@dume/client-runtime/errors";
import {
  findPlanFirstBlocker,
  resolveInteractionMode,
} from "@dume/client-runtime/state/plan-first";
import type { AtomCommandResult } from "@dume/client-runtime/state/runtime";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@dume/client-runtime/state/runtime";
import type { SetThreadInteractionModeInput } from "@dume/client-runtime/operations";
import { useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";

import { composerTargetKey, type DraftId, useComposerDraftStore } from "../../composerDraftStore";
import type { ProviderInstanceEntry } from "../../providerInstances";
import type { ScopedThreadRef } from "@dume/contracts/environment";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { cancelHeldComposerSend } from "./preparingComposerImages";

/** What the Plan first switch shows. Null where it does not apply. */
export interface PlanFirstControl {
  readonly on: boolean;
  readonly support: "asks" | "requested" | undefined;
  /** The agent that cannot plan first while the switch is on. Send waits for it. */
  readonly blockedName: string | null;
  readonly turnRunning: boolean;
  readonly disabled: boolean;
  readonly toggle: () => void;
}

/** What a sender needs: the mode to send with, and whether it must wait. */
export interface PlanFirstSender {
  readonly interactionMode: ProviderInteractionMode;
  readonly blockReason: (
    instanceIds: ReadonlyArray<ProviderInstanceId | null | undefined>,
  ) => string | null;
}

export function usePlanFirst<E>(input: {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly serverThread: {
    readonly id: ThreadId;
    readonly interactionMode: ProviderInteractionMode;
  } | null;
  readonly draftTarget: ScopedThreadRef | DraftId;
  readonly isLocalDraftThread: boolean;
  readonly draftThreadMode: ProviderInteractionMode | undefined;
  readonly providerEntries: ReadonlyArray<ProviderInstanceEntry>;
  /** False until the server has reported its agents. */
  readonly providersKnown: boolean;
  /** The agents the next send goes to. */
  readonly selectedInstanceIds: ReadonlyArray<ProviderInstanceId | null | undefined>;
  readonly turnRunning: boolean;
  readonly canOperateThread: boolean;
  readonly setThreadInteractionMode: (request: {
    readonly environmentId: EnvironmentId;
    readonly input: SetThreadInteractionModeInput;
  }) => Promise<AtomCommandResult<unknown, E>>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const composerDraftMode = useComposerDraftStore(
    (store) => store.getComposerDraft(input.draftTarget)?.interactionMode ?? null,
  );
  const setComposerDraftMode = useComposerDraftStore((store) => store.setInteractionMode);
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const [saving, setSaving] = useState<{
    readonly threadKey: string;
    readonly mode: ProviderInteractionMode;
    readonly id: number;
  } | null>(null);
  const saveIdRef = useRef(0);
  const interactionMode = resolveInteractionMode({
    serverThread: input.serverThread,
    savingMode: saving?.threadKey === input.routeThreadKey ? saving.mode : null,
    draftMode: composerDraftMode ?? input.draftThreadMode,
  });

  const entryFor = (instanceId: ProviderInstanceId | null | undefined) =>
    input.providerEntries.find((entry) => entry.instanceId === instanceId);
  /** Why a send to these agents must wait, or null. Every sender asks before it starts a turn. */
  const blockReason = (instanceIds: ReadonlyArray<ProviderInstanceId | null | undefined>) => {
    const blocker = findPlanFirstBlocker(
      interactionMode,
      instanceIds.map((instanceId) => {
        const entry = entryFor(instanceId);
        return entry && { planFirst: entry.snapshot.planFirst, name: entry.displayName };
      }),
    );
    if (blocker === null) return null;
    const name = blocker.provider?.name;
    return name === undefined
      ? gt`This agent cannot plan first. Turn off Plan first or pick another agent.`
      : gt`${{ name }} cannot plan first. Turn off Plan first or pick another agent.`;
  };

  const toggle = () => {
    if (!input.canOperateThread) return;
    const mode: ProviderInteractionMode = interactionMode === "plan" ? "default" : "plan";
    // A send held for its images was written for the other mode.
    cancelHeldComposerSend(composerTargetKey(input.draftTarget));
    const thread = input.serverThread;
    if (!thread) {
      setComposerDraftMode(input.draftTarget, mode);
      if (input.isLocalDraftThread) {
        setDraftThreadContext(input.draftTarget, { interactionMode: mode });
      }
      return;
    }
    // The client runs a thread's commands in order, so the last of two quick presses wins.
    const id = ++saveIdRef.current;
    setSaving({ threadKey: input.routeThreadKey, mode, id });
    void input
      .setThreadInteractionMode({
        environmentId: input.environmentId,
        input: { threadId: thread.id, interactionMode: mode, createdAt: new Date().toISOString() },
      })
      .then((result) => {
        setSaving((current) => (current?.id === id ? null : current));
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Could not change Plan first`,
              description:
                thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? undefined,
            }),
          );
        }
      });
  };

  const toggleStable = useStableCallback(toggle);

  const selected = input.selectedInstanceIds.map((instanceId) => entryFor(instanceId));
  const support = selected.some((entry) => entry?.snapshot.planFirst === "requested")
    ? ("requested" as const)
    : selected.find((entry) => entry?.snapshot.planFirst)?.snapshot.planFirst;
  const blocker = input.providersKnown
    ? findPlanFirstBlocker(
        interactionMode,
        selected.map(
          (entry) => entry && { planFirst: entry.snapshot.planFirst, name: entry.displayName },
        ),
      )
    : null;
  const control: PlanFirstControl | null =
    interactionMode !== "plan" && support === undefined
      ? null
      : {
          on: interactionMode === "plan",
          support,
          blockedName: blocker ? (blocker.provider?.name ?? gt`This agent`) : null,
          turnRunning: input.turnRunning,
          disabled: !input.canOperateThread,
          toggle: toggleStable,
        };

  return { interactionMode, control, blockReason };
}
