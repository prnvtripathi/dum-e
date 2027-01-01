// What each project's turns since a day would cost. The database adds up like turns, and `turnCost`
// prices the sums, so a project's number is the number its thread rows add up to.
import type { ProjectCost } from "@dume/contracts/usage";
import type { ProjectId } from "@dume/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { priceTurns, sumTurns, type Prices } from "./turnCost.ts";

export interface ProjectTurns {
  readonly projectId: string;
  readonly threadId: string;
  /** Null for a project this server no longer has a row for. */
  readonly title: string | null;
  readonly deleted: number;
  /** Several turns of one thread that count alike, as one stored turn. */
  readonly payload: string;
}

/** Deleted threads count. Local commands do not, as in a thread's own sum. */
export const readProjectTurns = Effect.fn("projectCost.readProjectTurns")(function* (
  sinceIso: string,
) {
  const sql = yield* SqlClient.SqlClient;
  // Nulls are left out by `json_patch`, so a number no turn reported stays missing and not 0.
  return yield* sql<ProjectTurns>`
    WITH turns AS (
      SELECT thread_id,
        provider_turn_id,
        json_extract(payload_json, '$.turnTokenUsage.claudeCost') AS claude_cost,
        json_extract(payload_json, '$.turnTokenUsage.models') AS root_models,
        json_extract(payload_json, '$.turnTokenUsage.byModel') AS by_model,
        -- A turn with Claude's figure, or with several models, stays on its own.
        json_type(payload_json, '$.turnTokenUsage.claudeCost') IS NOT NULL
          OR json_type(payload_json, '$.turnTokenUsage.models[1]') IS NOT NULL
          OR json_type(payload_json, '$.turnTokenUsage.byModel') IS NOT NULL AS alone,
        COALESCE(
          json_extract(payload_json, '$.model'),
          json_extract(payload_json, '$.turnTokenUsage.models[0]')
        ) AS model,
        CASE WHEN status IN ('running', 'pending') THEN 'running' ELSE 'completed' END AS state,
        json_extract(payload_json, '$.turnTokenUsage.usageStatus') AS usage_status,
        json_extract(payload_json, '$.turnTokenUsage.hasSubagents') AS subagents,
        json_type(payload_json, '$.turnTokenUsage.otherUsage') IS NOT NULL AS has_other,
        json_extract(payload_json, '$.turnTokenUsage.inputTokens') AS input,
        json_extract(payload_json, '$.turnTokenUsage.cachedInputTokens') AS cached,
        json_extract(payload_json, '$.turnTokenUsage.cacheCreationTokens') AS written,
        json_extract(payload_json, '$.turnTokenUsage.outputTokens') AS output,
        json_extract(payload_json, '$.turnTokenUsage.otherUsage.inputTokens') AS other_input,
        json_extract(payload_json, '$.turnTokenUsage.otherUsage.outputTokens') AS other_output
      FROM orchestration_v2_projection_provider_turns
      WHERE (completed_at >= ${sinceIso} OR (completed_at IS NULL AND started_at >= ${sinceIso}))
        AND json_extract(payload_json, '$.turnTokenUsage.localCommand') IS NOT 1
    ),
    sums AS (
      SELECT thread_id,
        json_patch('{}', json_object(
          'model', model,
          'status', state,
          'turnTokenUsage', CASE WHEN usage_status IS NULL THEN NULL ELSE json_object(
            'usageStatus', usage_status,
            'usageScope', 'main_agent',
            'hasSubagents', json(CASE WHEN subagents THEN 'true' ELSE 'false' END),
            'claudeCost', json(claude_cost),
            'byModel', json(by_model),
            'models', CASE WHEN alone THEN json(root_models) END,
            'inputTokens', SUM(input),
            'cachedInputTokens', SUM(cached),
            'cacheCreationTokens', SUM(written),
            'outputTokens', SUM(output),
            'otherUsage', CASE WHEN has_other THEN json_object(
              'inputTokens', SUM(other_input),
              'outputTokens', SUM(other_output)
            ) END
          ) END
        )) AS payload
      FROM turns
      GROUP BY thread_id, model, state, usage_status, subagents, has_other,
        input IS NULL AND output IS NULL,
        CASE WHEN alone THEN provider_turn_id END
    )
    SELECT thread.project_id AS "projectId", sums.thread_id AS "threadId",
      project.title AS title, project.deleted_at IS NOT NULL AS deleted, sums.payload AS payload
    FROM sums
    JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = sums.thread_id
    LEFT JOIN projection_projects AS project ON project.project_id = thread.project_id
  `;
});

const groupBy = <A>(rows: ReadonlyArray<A>, key: (row: A) => string) => {
  const groups = new Map<string, [A, ...Array<A>]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group === undefined) groups.set(key(row), [row]);
    else group.push(row);
  }
  return [...groups.values()];
};

/** One line per project, largest first; those with no known price come last. */
export const priceProjects = (
  rows: ReadonlyArray<ProjectTurns>,
  prices: Prices,
): Array<ProjectCost> =>
  groupBy(rows, (row) => row.projectId)
    .map((project) => {
      const threads = groupBy(project, (row) => row.threadId);
      const cost = priceTurns(
        project.map((row) => row.payload),
        prices,
      );
      return {
        projectId: project[0].projectId as ProjectId,
        title: project[0].title,
        deleted: project[0].deleted === 1,
        threads: threads.length,
        uncountedThreads: threads.filter((thread) => {
          const sum = sumTurns(thread.map((row) => row.payload));
          return sum.missingUsage || sum.uncountedSubagents;
        }).length,
        atLeast: cost.atLeast,
        usd: cost.usd,
      };
    })
    .toSorted(
      (left, right) =>
        (right.usd ?? -1) - (left.usd ?? -1) ||
        right.threads - left.threads ||
        left.projectId.localeCompare(right.projectId),
    );
