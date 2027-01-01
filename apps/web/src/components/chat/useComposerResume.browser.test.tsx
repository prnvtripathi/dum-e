import { EnvironmentId, RunId, ThreadId } from "@dume/contracts/baseSchemas";
import { ProviderInstanceId } from "@dume/contracts/providerInstance";
import type { AtomCommandResult } from "@dume/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  startedTurn: null as ReturnType<typeof deferred<unknown>> | null,
}));

vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() => async (value: { readonly input: unknown }) => {
    state.startedTurn?.resolve(value.input);
    return AsyncResult.success(undefined);
  }) as never,
}));

import { render } from "../../../test/render";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { useComposerResume } from "./useComposerResume";
import type { PlanFirstSender } from "./usePlanFirst";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function setup() {
  const startedTurn = deferred<unknown>();
  state.startedTurn = startedTurn;
  return { startedTurn };
}

const threadA = ThreadId.make("thread:a");
const threadAModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
const threadBModel = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus" };

function composerShowing(selectedModelSelection: typeof threadAModel) {
  return { getSendContext: () => ({ selectedModelSelection }) } as never;
}

function ResumeButton(props: {
  readonly composerRef: ComposerHandleRef;
  readonly persistSettings: () => Promise<AtomCommandResult<void, unknown>>;
  readonly planFirst?: PlanFirstSender;
  readonly onThreadError?: (message: string | null) => void;
}) {
  const { onResume } = useComposerResume({
    environmentId: EnvironmentId.make("environment:test"),
    routeThreadKey: "environment:test:thread:a",
    currentRouteThreadKeyRef: { current: "environment:test:thread:a" },
    activeThread: { id: threadA } as never,
    resumableRunId: RunId.make("run:interrupted"),
    hasHeldQueuedRuns: false,
    canResume: true,
    isSendBusy: false,
    isRevertingCheckpoint: false,
    threadDetailLoading: false,
    activeEnvironmentUnavailable: false,
    runtimeMode: "full-access",
    localCheckoutBranchMismatch: null,
    composerRef: props.composerRef,
    persistThreadSettingsForNextTurn: props.persistSettings,
    clearUsageLimitsFor: () => undefined,
    scrollToEnd: () => undefined,
    setThreadError: (_threadId, message) => props.onThreadError?.(message),
    planFirst: props.planFirst ?? { interactionMode: "default", blockReason: () => null },
  });
  return (
    <button type="button" onClick={() => void onResume()}>
      Resume
    </button>
  );
}

it("continues on the resumed thread's model after the composer moves to another thread", async () => {
  const { startedTurn } = setup();
  const settingsPersisted = deferred<AtomCommandResult<void, unknown>>();
  // ChatView keeps one composer across thread routes, so its ref follows navigation.
  const composerRef: ComposerHandleRef = { current: composerShowing(threadAModel) };
  await using screen = await render(
    <ResumeButton composerRef={composerRef} persistSettings={() => settingsPersisted.promise} />,
  );

  await screen.getByRole("button", { name: "Resume" }).click();
  composerRef.current = composerShowing(threadBModel);
  settingsPersisted.resolve(AsyncResult.success(undefined));

  expect(await startedTurn.promise).toMatchObject({
    threadId: threadA,
    manualContinuationOfRunId: "run:interrupted",
    modelSelection: threadAModel,
  });
});

it("continues a planning thread in plan mode", async () => {
  const { startedTurn } = setup();
  await using screen = await render(
    <ResumeButton
      composerRef={{ current: composerShowing(threadAModel) }}
      persistSettings={async () => AsyncResult.success(undefined)}
      planFirst={{ interactionMode: "plan", blockReason: () => null }}
    />,
  );

  await screen.getByRole("button", { name: "Resume" }).click();

  expect(await startedTurn.promise).toMatchObject({ interactionMode: "plan" });
});

it("starts nothing while the agent cannot plan first", async () => {
  setup();
  const errors: Array<string | null> = [];
  const persistSettings = vi.fn(async () => AsyncResult.success(undefined));
  await using screen = await render(
    <ResumeButton
      composerRef={{ current: composerShowing(threadAModel) }}
      persistSettings={persistSettings}
      planFirst={{ interactionMode: "plan", blockReason: () => "cannot plan first" }}
      onThreadError={(message) => errors.push(message)}
    />,
  );

  await screen.getByRole("button", { name: "Resume" }).click();

  await vi.waitFor(() => expect(errors).toEqual(["cannot plan first"]));
  expect(persistSettings).not.toHaveBeenCalled();
});
