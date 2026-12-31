import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@dume/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
} from "@dume/contracts/orchestrationV2";
import { ProviderInstanceId } from "@dume/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadPreviews from "./ThreadPreviews.ts";

const layerTest = Layer.mergeAll(
  ThreadPreviews.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const providerInstanceId = ProviderInstanceId.make("codex");
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 27, 0, minute));

const thread = (threadId: ThreadId): OrchestrationV2DomainEvent => ({
  id: EventId.make(`created:${threadId}`),
  type: "thread.created",
  threadId,
  providerInstanceId,
  occurredAt: at(0),
  payload: {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project"),
    title: threadId,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  },
});

const run = (
  threadId: ThreadId,
  runId: RunId,
  status: "completed" | "rolled_back",
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`run:${runId}`),
  type: "run.created",
  threadId,
  providerInstanceId,
  occurredAt: at(1),
  payload: {
    id: runId,
    threadId,
    ordinal: status === "rolled_back" ? 2 : 1,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    providerThreadId: null,
    userMessageId: MessageId.make(`user:${runId}`),
    rootNodeId: NodeId.make(`node:${runId}`),
    activeAttemptId: RunAttemptId.make(`attempt:${runId}`),
    status,
    requestedAt: at(1),
    startedAt: at(1),
    completedAt: at(2),
    checkpointId: null,
    contextHandoffId: null,
  },
});

const message = (
  threadId: ThreadId,
  id: string,
  text: string,
  minute: number,
  runId: RunId | null = null,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`message:${id}`),
  type: "message.updated",
  threadId,
  providerInstanceId,
  occurredAt: at(minute),
  payload: {
    createdBy: "agent",
    creationSource: "provider",
    id: MessageId.make(id),
    threadId,
    runId,
    nodeId: null,
    role: "assistant",
    text,
    attachments: [],
    streaming: false,
    createdAt: at(minute),
    updatedAt: at(minute),
  },
});

type ItemBody<T = OrchestrationV2TurnItem> = T extends { type: infer K }
  ? { type: K } & Omit<
      T,
      | "id"
      | "threadId"
      | "runId"
      | "nodeId"
      | "providerThreadId"
      | "providerTurnId"
      | "nativeItemRef"
      | "parentItemId"
      | "ordinal"
      | "status"
      | "title"
      | "startedAt"
      | "completedAt"
      | "updatedAt"
    >
  : never;

const item = (
  threadId: ThreadId,
  ordinal: number,
  body: ItemBody,
  runId: RunId | null = null,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`item:${threadId}:${ordinal}`),
  type: "turn-item.updated",
  threadId,
  providerInstanceId,
  occurredAt: at(ordinal),
  payload: {
    ...body,
    id: TurnItemId.make(`item:${threadId}:${ordinal}`),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: null,
    startedAt: at(ordinal),
    completedAt: at(ordinal),
    updatedAt: at(ordinal),
  } as OrchestrationV2TurnItem,
});

const pendingRequest = (threadId: ThreadId, id: string): OrchestrationV2DomainEvent => ({
  id: EventId.make(`request:${id}`),
  type: "runtime-request.updated",
  threadId,
  providerInstanceId,
  occurredAt: at(3),
  payload: {
    id: RuntimeRequestId.make(id),
    nodeId: NodeId.make(`node:${id}`),
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "user_input",
    status: "pending",
    responseCapability: { type: "message" },
    createdAt: at(3),
    resolvedAt: null,
  },
});

const read = (
  threads: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly want: "request" | "plan" | "activity" | "message";
  }>,
) => Effect.flatMap(ThreadPreviews.ThreadPreviews, (previews) => previews.read({ threads }));

const apply = (...events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    Effect.forEach(events, projections.apply, { discard: true }),
  );

it.layer(layerTest)("ThreadPreviews", (it) => {
  it.effect("returns the pending question for want request", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("asks");
      yield* apply(
        thread(threadId),
        pendingRequest(threadId, "ask"),
        item(threadId, 3, {
          type: "user_input_request",
          requestId: RuntimeRequestId.make("ask"),
          questions: [
            { id: "q", header: "Sessions", question: "Expire after 7 days?", options: [] },
          ],
        }),
      );
      const result = yield* read([{ threadId, want: "request" }]);
      assert.deepEqual(result.previews, [{ threadId, text: "Expire after 7 days?" }]);
    }),
  );

  it.effect("returns the newest assistant message, cut to 300 characters", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("talks");
      yield* apply(
        thread(threadId),
        message(threadId, "older", "older reply", 1),
        message(threadId, "newer", `newer\n\n  reply ${"x".repeat(400)}`, 2),
      );
      const [preview] = (yield* read([{ threadId, want: "message" }])).previews;
      // The client renders the Markdown, so line breaks have to arrive.
      assert.isTrue(preview?.text.startsWith("newer\n\n  reply xxx"));
      assert.strictEqual(preview?.text.length, 300);
    }),
  );

  it.effect("returns the latest step and its type for want activity", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("works");
      yield* apply(
        thread(threadId),
        item(threadId, 1, { type: "command_execution", input: "ls" }),
        item(threadId, 2, { type: "file_change", fileName: "src/login.ts" }),
        item(threadId, 3, { type: "reasoning", text: "thinking", streaming: false }),
      );
      const result = yield* read([{ threadId, want: "activity" }]);
      assert.deepEqual(result.previews, [
        { threadId, text: "src/login.ts", itemType: "file_change" },
      ]);
    }),
  );

  it.effect("skips a rolled back run", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("rolled");
      const kept = RunId.make("kept");
      const undone = RunId.make("undone");
      yield* apply(
        thread(threadId),
        run(threadId, kept, "completed"),
        run(threadId, undone, "rolled_back"),
        message(threadId, "kept", "kept reply", 1, kept),
        message(threadId, "undone", "undone reply", 2, undone),
        item(threadId, 1, { type: "command_execution", input: "kept step" }, kept),
        item(threadId, 2, { type: "command_execution", input: "undone step" }, undone),
      );
      const messages = yield* read([{ threadId, want: "message" }]);
      const activity = yield* read([{ threadId, want: "activity" }]);
      assert.strictEqual(messages.previews[0]?.text, "kept reply");
      assert.strictEqual(activity.previews[0]?.text, "kept step");
    }),
  );

  it.effect("omits an unknown thread and one with nothing to show", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("silent");
      yield* apply(thread(threadId));
      const result = yield* read([
        { threadId, want: "message" },
        { threadId: ThreadId.make("unknown"), want: "activity" },
      ]);
      assert.deepEqual(result.previews, []);
    }),
  );

  it.effect("reads the latest step through the thread ordinal index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const plan = yield* sql<{
        readonly detail: string;
      }>`EXPLAIN QUERY PLAN ${ThreadPreviews.activityQuery(sql, ThreadId.make("works"))}`;
      const details = plan.map((row) => row.detail).join("\n");
      assert.include(details, "orchestration_v2_projection_turn_items_thread_ordinal_idx");
      assert.notInclude(details, "TEMP B-TREE");
    }),
  );
});
