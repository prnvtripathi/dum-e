// What can be read of workflow runs from the store alone. The engine serves these, and so does
// the service of a stopped server, which has no engine and must not start one.
import {
  type WorkflowRunProgress,
  type WorkflowRunsUpdate,
  type WorkflowSummary,
  workflowQuestionKey,
} from "@dume/contracts/workflow";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import { issueReference } from "./runReferences.ts";
import { KeyValues, layerKeyValues } from "./stepServices.ts";
import { pullRequestReferenceOf } from "./WorkflowForge.ts";
import { offWith, WorkflowInputError, WorkflowRunNotFoundError, Workflows } from "./Workflows.ts";
import * as WorkflowStore from "./WorkflowStore.ts";

const WATCH_SETTLE = Duration.millis(100);
// What a watcher was last sent, as text to compare against, by run and by question.
interface Sent {
  readonly runs: Map<string, string>;
  readonly questions: Map<string, { runId: string; name: string; text: string }>;
}

/** A run as lists show it. What only a loaded definition knows is given by the caller. */
export const runOf = (
  row: WorkflowStore.RunSummaryRow,
  known: { readonly resumesAt: string | null; readonly retired: boolean },
): WorkflowStore.WorkflowRun => ({
  runId: row.run_id,
  workflow: row.workflow,
  version: Number(row.version),
  title: row.title,
  status: row.status,
  detail: row.detail,
  result: row.result_json === null ? null : WorkflowStore.jsonValue(row.result_json),
  pauses: Number(row.pauses),
  retired: known.retired,
  resumesAt: known.resumesAt,
  parentRunId: row.parent_run_id,
  parentStep: row.parent_wait,
  // Left out of a run with none: most have none, and every run is in each whole list sent.
  ...(row.tags_json === "[]"
    ? {}
    : { tags: WorkflowStore.jsonValue(row.tags_json) as ReadonlyArray<string> }),
  ...(row.subject_json === null ? {} : { subject: WorkflowStore.subjectOf(row.subject_json) }),
  startedAt: row.started_at,
  updatedAt: row.updated_at,
  endedAt: row.ended_at,
});

export const make = (input: {
  readonly store: WorkflowStore.WorkflowStore["Service"];
  readonly keyValues: KeyValues["Service"];
  readonly toRun: (row: WorkflowStore.RunSummaryRow) => WorkflowStore.WorkflowRun;
  readonly summaries: ReadonlyArray<WorkflowSummary>;
}) => {
  const { store, keyValues, toRun, summaries } = input;
  const requireRun = Effect.fn("WorkflowEngine.requireRun")(function* (runId: string) {
    const row = yield* store.run(runId);
    if (row === undefined) return yield* new WorkflowRunNotFoundError({ runId });
    return row;
  });
  const questionsOf = Effect.fnUntraced(function* (open: ReadonlyArray<WorkflowStore.WaitRow>) {
    const waits = open.filter((wait) => wait.request_json !== null);
    const threads = yield* store.latestThreads(waits.map((wait) => wait.run_id));
    return waits.map((wait) => {
      const request = WorkflowStore.jsonValue(wait.request_json ?? "null");
      const kind =
        request !== null && typeof request === "object" && !Array.isArray(request)
          ? (request as { readonly kind?: unknown }).kind
          : undefined;
      return {
        runId: wait.run_id,
        name: wait.name,
        request,
        ...(typeof kind === "string" ? { kind } : {}),
        askedAt: wait.opened_at,
        thread: threads.get(wait.run_id) ?? null,
      };
    });
  });
  const questions = Effect.flatMap(store.requests, questionsOf);
  const watch: Workflows["Service"]["watch"] = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribed before the first look, so a change in between is not missed.
      const changes = yield* PubSub.subscribe(store.changes);
      const dirtyRuns = new Set<string>();
      let progressByRun = new Map<string, WorkflowRunProgress | undefined>();
      const snapshot = Effect.gen(function* () {
        // The runs this watcher was last sent.
        const sent = [...progressByRun.keys()];
        for (const runId of dirtyRuns) progressByRun.delete(runId);
        dirtyRuns.clear();
        const newest = yield* store.runs(undefined, "preview");
        const listed = new Set(newest.map((row) => row.run_id));
        // A run sent stays while it waits on a person, though newer ones push it past the limit:
        // leaving the list would tell its open questions as closed. Past the limit again, the
        // watcher starts over on a whole list, which a client takes in place of what it holds.
        const kept = yield* store.waitingAmong(sent.filter((runId) => !listed.has(runId)));
        const whole = kept.length > WorkflowStore.WAITING_LISTED;
        const rows = whole ? newest : [...newest, ...kept];
        const missing = rows
          .filter((row) => !progressByRun.has(row.run_id))
          .map((row) => row.run_id);
        const fetched = missing.length > 0 ? yield* store.progress(missing) : undefined;
        const next = new Map<string, WorkflowRunProgress | undefined>();
        const runs = rows.map((row) => {
          const run = toRun(row);
          const progress = progressByRun.get(row.run_id) ?? fetched?.get(row.run_id);
          next.set(row.run_id, progress);
          return progress === undefined ? run : { ...run, progress };
        });
        progressByRun = next;
        const open = yield* questionsOf(yield* store.requestsOf(rows.map((row) => row.run_id)));
        const waiting = yield* store.waitingOnPerson;
        const asked = new Set(open.map((question) => question.runId));
        const listedWaiting = rows.filter(
          (row) => row.status === "paused" || asked.has(row.run_id),
        ).length;
        // Counted apart from the list, so a run that changed in between can make this slightly off.
        const unlisted = {
          runs: Math.max(0, waiting.runs - listedWaiting),
          questions: Math.max(0, waiting.questions - open.length),
        };
        return {
          whole,
          list: {
            workflows: summaries,
            runs,
            questions: open,
            ...(unlisted.runs === 0 && unlisted.questions === 0 ? {} : { unlisted }),
          },
        };
      });
      return Stream.concat(
        Stream.fromEffect(snapshot),
        // A run writes several rows per step; one list answers a burst of them.
        Stream.fromSubscription(changes).pipe(
          // Debounce keeps one notification, so record every run before it drops the rest.
          Stream.tap((runId) => Effect.sync(() => dirtyRuns.add(runId))),
          Stream.debounce(WATCH_SETTLE),
          Stream.mapEffect(() => snapshot),
        ),
      ).pipe(
        // Each list is told as what differs from the one before, which this watcher already has.
        // A list with no difference is still sent: a client reads an open run's steps again on it.
        Stream.mapAccum(
          () => undefined as Sent | undefined,
          (sent, { whole, list: next }) => {
            const now: Sent = {
              runs: new Map(next.runs.map((run) => [run.runId, JSON.stringify(run)])),
              questions: new Map(
                next.questions.map((question) => [
                  workflowQuestionKey(question),
                  { runId: question.runId, name: question.name, text: JSON.stringify(question) },
                ]),
              ),
            };
            const update: WorkflowRunsUpdate =
              sent === undefined || whole
                ? next
                : {
                    _tag: "changed",
                    runs: next.runs.filter(
                      (run) => sent.runs.get(run.runId) !== now.runs.get(run.runId),
                    ),
                    removed: [...sent.runs.keys()].filter((runId) => !now.runs.has(runId)),
                    questions: next.questions.filter((question) => {
                      const key = workflowQuestionKey(question);
                      return sent.questions.get(key)?.text !== now.questions.get(key)?.text;
                    }),
                    closed: [...sent.questions]
                      .filter(([key]) => !now.questions.has(key))
                      .map(([, { runId, name }]) => ({ runId, name })),
                    ...(next.unlisted === undefined ? {} : { unlisted: next.unlisted }),
                  };
            return [now, [update]] as const;
          },
        ),
      );
    }),
  );

  const counts: Workflows["Service"]["counts"] = Stream.unwrap(
    Effect.gen(function* () {
      const changes = yield* PubSub.subscribe(store.changes);
      return Stream.concat(
        Stream.fromEffect(store.counts),
        Stream.fromSubscription(changes).pipe(
          Stream.debounce(WATCH_SETTLE),
          Stream.mapEffect(() => store.counts),
        ),
        // Most changes move no count, and a badge has no use for hearing of those.
      ).pipe(Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)));
    }),
  );

  const served: Pick<
    Workflows["Service"],
    "get" | "list" | "about" | "questions" | "counts" | "watch" | "stored"
  > = {
    questions,
    counts,
    watch,
    get: Effect.fn("Workflows.get")(function* (runId) {
      const row = yield* requireRun(runId);
      const steps = yield* store.steps(runId);
      const children = yield* store.children(runId, "all", "preview");
      return {
        run: toRun(row),
        references: yield* store.references(runId),
        questions: yield* questionsOf(yield* store.requestsOf([runId])),
        ...(children.length === 0 ? {} : { children: children.map(toRun) }),
        steps: steps.map((step) => ({
          name: step.name,
          kind: step.kind,
          status: step.status,
          attempts: Number(step.attempts),
          detail: step.detail,
          threadId: step.thread_id,
          environmentId: step.environment_id,
          result: step.result_json === null ? null : WorkflowStore.jsonValue(step.result_json),
          said: step.said,
          ...(step.ahead === null ? {} : { ahead: Number(step.ahead) }),
          startedAt: step.started_at,
          endedAt: step.ended_at,
        })),
      };
    }),
    list: Effect.fn("Workflows.list")(function* (filter) {
      if (filter?.before !== undefined || filter?.limit !== undefined) {
        if (filter.before !== undefined && !(yield* store.runExists(filter.before))) {
          return yield* new WorkflowInputError({
            problem: `No run ${filter.before} to list after.`,
          });
        }
        // One ordered list, so a page ends where the next begins. As in `dume workflow list`, a
        // skipped run no other run invoked is listed only when asked for by status.
        const rows = yield* store.runsWhere({
          workflow: filter.workflow,
          status: filter.status,
          tag: filter.tag,
          subject: filter.subject,
          before: filter.before,
          limit: filter.limit,
          skippedTopLevel: filter.status === undefined ? false : undefined,
        });
        return rows.map(toRun);
      }
      if (filter?.tag === undefined && filter?.subject === undefined)
        return (yield* store.runs(filter?.status)).map(toRun);
      const where = { status: filter.status, tag: filter.tag, subject: filter.subject };
      if (filter.status !== undefined) return (yield* store.runsWhere(where)).map(toRun);
      // Skipped runs are counted apart, as in the unfiltered list, so they cannot push out the rest.
      const rows = [
        ...(yield* store.runsWhere({ ...where, skippedTopLevel: false })),
        ...(yield* store.runsWhere({ ...where, skippedTopLevel: true })),
      ];
      // The two reads are separate, so a run that turned skipped between them can be in both.
      return [...new Map(rows.map((row) => [row.run_id, row])).values()]
        .toSorted((a, b) => b.started_at.localeCompare(a.started_at))
        .map(toRun);
    }),
    about: Effect.fn("Workflows.about")(function* (item) {
      // Keyed as the subject was kept, so an item named without its address is found too.
      const identity =
        item.issue !== undefined
          ? issueReference(item.issue)
          : item.pullRequest !== undefined
            ? pullRequestReferenceOf(item.pullRequest, { url: item.subject })
            : undefined;
      // Each partition is capped on its own, as in `list`, so skipped runs cannot push out the rest.
      const newestFirst = (left: { started_at: string }, right: { started_at: string }) =>
        right.started_at.localeCompare(left.started_at);
      const found = [];
      for (const skippedTopLevel of [false, true]) {
        const rows = [
          ...(yield* store.runsWhere({ subject: item.subject, skippedTopLevel })),
          ...(identity === undefined
            ? []
            : yield* store.runsWhere({
                subject: { kind: identity.kind, key: identity.key },
                skippedTopLevel,
              })),
        ];
        found.push(
          ...[...new Map(rows.map((row) => [row.run_id, row])).values()]
            .toSorted(newestFirst)
            .slice(0, 500),
        );
      }
      // The two lookups are separate reads, so a run that turned skipped between them can be in both.
      const runs = [...new Map(found.map((row) => [row.run_id, row])).values()]
        .toSorted(newestFirst)
        .map(toRun);
      const about = new Set(runs.map((run) => run.runId));
      const open = yield* questions;
      return { runs, questions: open.filter((question) => about.has(question.runId)) };
    }),
    stored: Effect.fn("Workflows.stored")(function* (prefix) {
      return (yield* keyValues.list(prefix)).map((row) => ({
        key: row.key,
        value: WorkflowStore.jsonValue(row.valueJson),
      }));
    }),
  };
  return { requireRun, questionsOf, ...served };
};

/**
 * The service of a server on which everything is stopped: it reads the saved runs and refuses the
 * rest with `problem`. No engine, trigger or timer is behind it.
 */
export const stopped = Effect.fn("Workflows.stopped")(
  function* (problem: string) {
    const store = yield* WorkflowStore.WorkflowStore;
    const keyValues = yield* KeyValues;
    const {
      requireRun: _,
      questionsOf: __,
      ...reads
    } = make({
      store,
      keyValues,
      // No definition is loaded, so a run is not called retired for lacking one.
      toRun: (row) => runOf(row, { resumesAt: null, retired: false }),
      summaries: [],
    });
    return Workflows.of({ ...offWith(problem), ...reads });
  },
  Effect.provide(Layer.mergeAll(WorkflowStore.layer, layerKeyValues)),
);
