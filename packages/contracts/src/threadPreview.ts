import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const THREAD_PREVIEWS_MAX = 100;
export const THREAD_PREVIEW_TEXT_MAX = 300;

/** Which text of a thread to read: the client knows why it lists the thread. */
export const ThreadPreviewWant = Schema.Literals(["request", "plan", "activity", "message"]);
export type ThreadPreviewWant = typeof ThreadPreviewWant.Type;

export const OrchestrationGetThreadPreviewsInput = Schema.Struct({
  threads: Schema.Array(Schema.Struct({ threadId: ThreadId, want: ThreadPreviewWant })).check(
    Schema.isMaxLength(THREAD_PREVIEWS_MAX),
  ),
});
export type OrchestrationGetThreadPreviewsInput = typeof OrchestrationGetThreadPreviewsInput.Type;

export const ThreadPreview = Schema.Struct({
  threadId: ThreadId,
  text: Schema.String,
  /** The turn item type of an activity line, so the client can word it. */
  itemType: Schema.optionalKey(Schema.String),
});
export type ThreadPreview = typeof ThreadPreview.Type;

export const OrchestrationGetThreadPreviewsResult = Schema.Struct({
  previews: Schema.Array(ThreadPreview),
});
export type OrchestrationGetThreadPreviewsResult = typeof OrchestrationGetThreadPreviewsResult.Type;

export class OrchestrationThreadPreviewsError extends Schema.TaggedError<OrchestrationThreadPreviewsError>()(
  "OrchestrationThreadPreviewsError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
