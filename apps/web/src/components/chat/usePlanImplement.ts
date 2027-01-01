import {
  buildPlanImplementationPrompt,
  buildPlanImplementationThreadTitle,
  findPlanImplementBlock,
  latestProposedPlan,
} from "@dume/client-runtime/state/plan-implement";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@dume/client-runtime/state/runtime";
import { thrownErrorMessage } from "@dume/client-runtime/errors";
import { scopeThreadRef } from "@dume/client-runtime/environment";
import type { EnvironmentId, PlanId, ProjectId, ThreadId } from "@dume/contracts/baseSchemas";
import type { RuntimeMode } from "@dume/contracts/providerPolicy";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { type RefObject, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { newMessageId, newThreadId } from "../../lib/utils";
import { waitForThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatOutgoingPrompt } from "../ChatView.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ChatComposerHandle } from "./ChatComposer";
import { draftSendState } from "./chatViewSend";
import { getComposerPromptLengthValidationMessage } from "./composerSubmission";
import type { PlanImplementValue } from "./PlanImplementContext";

/** The palette's way in. Null while Implement is not on offer. */
export interface PlanImplementControl {
  readonly implement: () => void;
  readonly implementInNewThread: () => void;
}

export function usePlanImplement(input: {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  /** Null before the thread has started, and where the thread takes no messages. */
  readonly serverThread: {
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly runtimeMode: RuntimeMode;
    readonly branch: string | null;
    readonly worktreePath: string | null;
  } | null;
  readonly plans: ReadonlyArray<{
    readonly id: PlanId;
    readonly kind: string;
    readonly status: string;
    readonly markdown?: string | undefined;
  }>;
  readonly runs: ReadonlyArray<{ readonly status: string }>;
  /** The server's `planImplement` capability: older ones cannot leave Plan first with the turn. */
  readonly supported: boolean;
  readonly canOperateThread: boolean;
  readonly connected: boolean;
  readonly working: boolean;
  readonly providerAvailable: boolean;
  readonly modelName: string;
  readonly composerRef: RefObject<ChatComposerHandle | null>;
  /** Shows the switch off until the client's shell has caught up with the server. */
  readonly settleInteractionMode: (threadKey: string, mode: "default", sequence: number) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const router = useRouter();
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const createThread = useOrchestrationCommand(threadEnvironment.create, { reportFailure: false });
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const plan = latestProposedPlan(input.plans);
  const active = plan?.status === "active" && plan.markdown !== undefined ? plan : null;
  const block = findPlanImplementBlock({
    canOperate: input.canOperateThread,
    connected: input.connected,
    working: input.working,
    runs: input.runs,
    providerAvailable: input.providerAvailable,
  });
  const lengthReason =
    active === null
      ? null
      : getComposerPromptLengthValidationMessage(
          buildPlanImplementationPrompt(active.markdown ?? ""),
          messages,
        );
  const blockedReason =
    block === "permission"
      ? gt`You do not have permission to run threads here.`
      : block === "disconnected"
        ? gt`Reconnect to implement this plan.`
        : block === "working"
          ? gt`Wait for the thread to finish, including queued messages.`
          : block === "provider"
            ? gt`Pick an available agent in the composer.`
            : lengthReason;

  const fail = (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? undefined,
      }),
    );
  };

  const run = async (inNewThread: boolean) => {
    // The route may change while the server answers.
    const threadKey = input.routeThreadKey;
    const sourcePathname = (router.state.resolvedLocation ?? router.state.location).pathname;
    const thread = input.serverThread;
    const composer = input.composerRef.current;
    // The route's send lock, shared with the composer.
    const { sendInFlight: lock } = draftSendState(threadKey);
    if (!input.supported || !thread || !active || !composer) return;
    if (blockedReason !== null || lock.current) return;
    // Reads the composer's agent and model; the draft and its attachments stay as they are.
    const send = composer.getSendContext();
    const errorTitle = gt`Could not implement the plan`;
    const refuse = (description: string) =>
      toastManager.add(stackedThreadToast({ type: "error", title: errorTitle, description }));
    if (!send.providerAvailable) {
      refuse(gt`Pick an available agent in the composer.`);
      return;
    }
    const markdown = active.markdown ?? "";
    const text = formatOutgoingPrompt({
      provider: send.selectedProvider,
      model: send.selectedModel,
      models: send.selectedProviderModels,
      effort: send.selectedPromptEffort,
      text: buildPlanImplementationPrompt(markdown),
    });
    const tooLong = getComposerPromptLengthValidationMessage(text, messages);
    if (tooLong !== null) {
      refuse(tooLong);
      return;
    }

    const environmentId = input.environmentId;
    const modelSelection = send.selectedModelSelection;
    const start = (threadId: ThreadId) =>
      startThreadTurn({
        environmentId,
        input: {
          threadId,
          message: { messageId: newMessageId(), role: "user", text, attachments: [] },
          modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: "default",
          // The server marks the plan implemented and leaves Plan first with the turn.
          sourceProposedPlan: { threadId: thread.id, planId: active.id },
          dispatchMode: "start",
        },
      });

    const settle = (result: { readonly sequence?: number | undefined }) => {
      if (result.sequence !== undefined) {
        input.settleInteractionMode(threadKey, "default", result.sequence);
      }
    };

    const build = async () => {
      if (!inNewThread) {
        const result = await start(thread.id);
        if (result._tag === "Success") {
          settle(result.value);
        } else {
          fail(errorTitle, result);
        }
        return;
      }
      const threadId = newThreadId();
      const created = await createThread({
        environmentId,
        input: {
          threadId,
          projectId: thread.projectId,
          title: buildPlanImplementationThreadTitle(markdown),
          modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: "default",
          branch: thread.branch,
          worktreePath: thread.worktreePath,
        },
      });
      if (created._tag === "Failure") {
        fail(errorTitle, created);
        return;
      }
      const started = await start(threadId);
      if (started._tag === "Failure") {
        // The server keeps a thread that did start, so this cannot lose work.
        void deleteThread({ environmentId, input: { threadId, onlyIfUnused: true } });
        fail(errorTitle, started);
        return;
      }
      settle(started.value);
      const threadRef = scopeThreadRef(environmentId, threadId);
      await waitForThreadShell(threadRef);
      const open = () =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        });
      // latestLocation also holds a pending navigation away.
      if (router.latestLocation.pathname === sourcePathname) {
        open();
        return;
      }
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: gt`Implementing the plan in a new thread`,
          actionProps: { children: gt`Open`, onClick: open },
        }),
      );
    };

    lock.current = true;
    setBusyKey(threadKey);
    await build().finally(() => {
      lock.current = false;
      // Another thread's Implement may be running by now.
      setBusyKey((current) => (current === threadKey ? null : current));
    });
  };

  const implement = useStableCallback(() => void run(false));
  const implementInNewThread = useStableCallback(() => void run(true));
  const offered = input.supported && input.serverThread !== null;
  const value: PlanImplementValue = {
    latestPlanId: plan?.id ?? null,
    actions: offered
      ? {
          modelName: input.modelName,
          blockedReason,
          busy: busyKey === input.routeThreadKey,
          implement,
          implementInNewThread,
        }
      : null,
  };
  const control: PlanImplementControl | null =
    offered && active !== null && blockedReason === null
      ? { implement, implementInNewThread }
      : null;

  return { value, control };
}
