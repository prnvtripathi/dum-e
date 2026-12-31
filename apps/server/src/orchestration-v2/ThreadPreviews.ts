import type { ThreadId } from "@dume/contracts/baseSchemas";
import {
  OrchestrationThreadPreviewsError,
  THREAD_PREVIEW_TEXT_MAX,
  type OrchestrationGetThreadPreviewsInput,
  type OrchestrationGetThreadPreviewsResult,
  type ThreadPreview,
  type ThreadPreviewWant,
} from "@dume/contracts/threadPreview";
import * as NodeSqliteClient from "@dume/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

interface PreviewRow {
  readonly text: string | null;
  readonly itemType?: string | null;
}

// Read a little past the cut, so collapsing whitespace still leaves a full line.
const READ_CHARS = THREAD_PREVIEW_TEXT_MAX * 4;

/** The newest step or reply of a thread, leaving out rolled back runs. */
export const activityQuery = (sql: SqlClient.SqlClient, threadId: ThreadId) => sql<PreviewRow>`
  SELECT
    item.type AS "itemType",
    substr(
      CASE item.type
        WHEN 'command_execution' THEN coalesce(
          json_extract(item.payload_json, '$.description'),
          json_extract(item.payload_json, '$.input')
        )
        WHEN 'file_change' THEN json_extract(item.payload_json, '$.fileName')
        WHEN 'file_search' THEN json_extract(item.payload_json, '$.pattern')
        WHEN 'web_search' THEN json_extract(item.payload_json, '$.patterns[0]')
        WHEN 'dynamic_tool' THEN json_extract(item.payload_json, '$.toolName')
        ELSE json_extract(item.payload_json, '$.text')
      END,
      1, ${READ_CHARS}
    ) AS text
  FROM orchestration_v2_projection_turn_items AS item
    INDEXED BY orchestration_v2_projection_turn_items_thread_ordinal_idx
  LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
  WHERE item.thread_id = ${threadId}
    AND item.type IN (
      'command_execution', 'file_change', 'file_search', 'web_search', 'dynamic_tool',
      'assistant_message'
    )
    AND run.status IS NOT 'rolled_back'
  ORDER BY item.ordinal DESC
  LIMIT 1
`;

const messageQuery = (sql: SqlClient.SqlClient, threadId: ThreadId) => sql<PreviewRow>`
  SELECT substr(json_extract(message.payload_json, '$.text'), 1, ${READ_CHARS}) AS text
  FROM orchestration_v2_projection_messages AS message
  LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = message.run_id
  WHERE message.thread_id = ${threadId}
    AND message.role = 'assistant'
    AND run.status IS NOT 'rolled_back'
  ORDER BY message.created_at DESC, message.message_id DESC
  LIMIT 1
`;

const planQuery = (sql: SqlClient.SqlClient, threadId: ThreadId) => sql<PreviewRow>`
  SELECT substr(json_extract(item.payload_json, '$.markdown'), 1, ${READ_CHARS}) AS text
  FROM orchestration_v2_projection_turn_items AS item
  LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
  WHERE item.thread_id = ${threadId}
    AND item.type = 'proposed_plan'
    AND run.status IS NOT 'rolled_back'
  ORDER BY item.ordinal DESC
  LIMIT 1
`;

const requestQuery = (sql: SqlClient.SqlClient, threadId: ThreadId) => sql<PreviewRow>`
  SELECT substr(
    coalesce(
      json_extract(item.payload_json, '$.questions[0].question'),
      json_extract(item.payload_json, '$.prompt'),
      json_extract(item.payload_json, '$.reason')
    ),
    1, ${READ_CHARS}
  ) AS text
  FROM orchestration_v2_projection_runtime_requests AS request
  CROSS JOIN orchestration_v2_projection_turn_items AS item
    ON item.thread_id = request.thread_id
    AND item.type IN ('user_input_request', 'approval_request')
    AND json_extract(item.payload_json, '$.requestId') = request.runtime_request_id
  WHERE request.thread_id = ${threadId} AND request.status = 'pending'
  ORDER BY request.created_at DESC
  LIMIT 1
`;

const queries: Record<ThreadPreviewWant, typeof activityQuery> = {
  activity: activityQuery,
  message: messageQuery,
  plan: planQuery,
  request: requestQuery,
};

export class ThreadPreviews extends Context.Service<
  ThreadPreviews,
  {
    /** A short line of text for each thread that has one. */
    readonly read: (
      input: OrchestrationGetThreadPreviewsInput,
    ) => Effect.Effect<OrchestrationGetThreadPreviewsResult, OrchestrationThreadPreviewsError>;
  }
>()("dume/orchestration-v2/ThreadPreviews") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const read: ThreadPreviews["Service"]["read"] = Effect.fn("ThreadPreviews.read")(
    function* (input) {
      const previews: Array<ThreadPreview> = [];
      for (const { threadId, want } of input.threads) {
        const [row] = yield* queries[want](sql, threadId).pipe(NodeSqliteClient.readOnly);
        const text = row?.text?.replace(/\s+/g, " ").trim().slice(0, THREAD_PREVIEW_TEXT_MAX);
        if (!text) continue;
        previews.push({
          threadId,
          text,
          ...(row?.itemType ? { itemType: row.itemType } : {}),
        });
      }
      return { previews };
    },
    Effect.mapError(
      (cause) =>
        new OrchestrationThreadPreviewsError({ message: "Failed to read thread previews", cause }),
    ),
  );

  return ThreadPreviews.of({ read });
});

export const layer = Layer.effect(ThreadPreviews, make);
