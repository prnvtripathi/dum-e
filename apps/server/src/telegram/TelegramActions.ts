// What the server answers a command with. Only allowed projects are named; the rest are counted.
import type { RunStop } from "@dume/contracts/runStop";
import { TelegramError } from "@dume/contracts/telegram";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as RunStopService from "../orchestration-v2/RunStopService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { localTime, oneLine } from "./alertContent.ts";
import { TelegramActions } from "./TelegramService.ts";
import * as TelegramStore from "./TelegramStore.ts";

const QUOTA_LINES = 8;

const stoppedLine = (stop: RunStop | null) =>
  stop === null
    ? "Not stopped."
    : `Everything is stopped since ${localTime(stop.stoppedAt)}. Release it in the app.`;

const NIGHT: Record<string, string> = { running: "running", waiting: "waiting", paused: "paused" };

export const layer = Layer.effect(
  TelegramActions,
  Effect.gen(function* () {
    const runStops = yield* RunStopService.RunStopService;
    const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const sql = yield* SqlClient.SqlClient;

    const store = yield* TelegramStore.makeStore;
    const count = (rows: ReadonlyArray<{ count: number }>) => rows[0]?.count ?? 0;

    const status = Effect.gen(function* () {
      const { stop } = yield* runStops.state;
      const running = count(
        yield* sql<{ count: number }>`
          SELECT COUNT(DISTINCT run.thread_id) AS "count"
          FROM orchestration_v2_projection_runs AS run
          JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = run.thread_id
          WHERE run.status IN ('preparing', 'starting', 'running') AND thread.deleted_at IS NULL
        `,
      );
      const waiting = count(
        yield* sql<{ count: number }>`
          SELECT COUNT(*) AS "count"
          FROM orchestration_v2_projection_runtime_requests AS request
          JOIN orchestration_v2_projection_threads AS thread
            ON thread.thread_id = request.thread_id
          WHERE request.status = 'pending' AND thread.deleted_at IS NULL
        `,
      );
      const [night] = yield* sql<{ status: string }>`
        SELECT status FROM workflow_runs
        WHERE workflow = 'overnight' AND ended_at IS NULL
        ORDER BY started_at DESC LIMIT 1
      `;
      const { allowedProjectIds } = yield* store.settings;
      const projects =
        allowedProjectIds.length === 0
          ? []
          : yield* sql<{ title: string; running: number; waiting: number }>`
              SELECT project.title AS "title",
                (SELECT COUNT(DISTINCT run.thread_id)
                  FROM orchestration_v2_projection_runs AS run
                  JOIN orchestration_v2_projection_threads AS thread
                    ON thread.thread_id = run.thread_id
                  WHERE run.status IN ('preparing', 'starting', 'running')
                    AND thread.deleted_at IS NULL
                    AND thread.project_id = project.project_id) AS "running",
                (SELECT COUNT(*)
                  FROM orchestration_v2_projection_runtime_requests AS request
                  JOIN orchestration_v2_projection_threads AS thread
                    ON thread.thread_id = request.thread_id
                  WHERE request.status = 'pending' AND thread.deleted_at IS NULL
                    AND thread.project_id = project.project_id) AS "waiting"
              FROM projection_projects AS project
              WHERE project.deleted_at IS NULL
                AND ${sql.in("project.project_id", allowedProjectIds)}
              ORDER BY project.title
            `;
      const quota = (yield* providers.getProviders)
        .flatMap((provider) =>
          (provider.enabled ? (provider.usageLimits?.windows ?? []) : []).map(
            (window) =>
              `${provider.driver} ${window.label}: ${Math.round(window.usedPercent)}% used`,
          ),
        )
        .slice(0, QUOTA_LINES);
      return [
        stoppedLine(stop),
        `Night: ${night === undefined ? "none" : (NIGHT[night.status] ?? "in progress")}`,
        `Threads running: ${running}`,
        `Questions and approvals open: ${waiting}`,
        ...projects.map(
          (project) =>
            `${oneLine(project.title)}: ${project.running} running, ${project.waiting} open`,
        ),
        ...(quota.length === 0 ? [] : ["Quota:", ...quota]),
      ].join("\n");
    });

    const failed = (cause: { readonly message: string }) =>
      Effect.fail(new TelegramError({ message: cause.message }));

    const stopEverything: TelegramActions["Service"]["stopEverything"] = (alongside) =>
      runStops.stop("Telegram", alongside).pipe(
        Effect.map(({ report }) =>
          [
            `Stopped everything: ${report.stoppedThreadIds.length} threads stopped, ${report.heldMessages} messages held, ${report.pausedWorkflows ?? 0} workflows paused.`,
            ...(report.failures.length === 0
              ? []
              : [`${report.failures.length} did not stop. Check the app.`]),
            "Nothing new can start until you release the stop in the app.",
          ].join("\n"),
        ),
        Effect.catch(failed),
      );

    return TelegramActions.of({
      whenReady: startup.enqueueCommand,
      stopEverything,
      status: status.pipe(Effect.catch(failed)),
    });
  }),
);
