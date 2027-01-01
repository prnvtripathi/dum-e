import { EnvironmentId } from "@dume/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { serverEnvironment } from "~/state/server";
import { environmentThreadShells } from "~/state/threads";

const isRunning = (status: string) =>
  status === "preparing" || status === "starting" || status === "running";

/** Sums a count over the environments of an `environmentIdsKey`. */
const countFamily = (label: string, count: (id: EnvironmentId, get: Atom.AtomContext) => number) =>
  Atom.family((environmentIds: string) =>
    Atom.make((get) =>
      environmentIds
        .split("\n")
        .filter((id) => id !== "")
        .reduce((total, id) => total + count(EnvironmentId.make(id), get), 0),
    ).pipe(Atom.withLabel(`${label}:${environmentIds}`)),
  );

export const runningThreadCountAtom = countFamily(
  "update-everything-running-threads",
  (id, get) =>
    get(environmentThreadShells.environmentThreadsAtom(id)).filter((thread) =>
      isRunning(thread.status),
    ).length,
);

const workflowCounts = (id: EnvironmentId, get: Atom.AtomContext) =>
  Option.getOrUndefined(
    AsyncResult.value(get(serverEnvironment.workflowCounts({ environmentId: id, input: {} }))),
  );

/** An overnight run is one of these, and can be between two threads. */
export const activeWorkflowRunCountAtom = countFamily(
  "update-everything-active-workflow-runs",
  (id, get) => workflowCounts(id, get)?.active ?? 0,
);

/** An unknown count holds the restart too: it may hide an overnight run. */
const possibleWorkflowRunCountAtom = countFamily(
  "update-everything-possible-workflow-runs",
  (id, get) => workflowCounts(id, get)?.active ?? 1,
);

export const hasRunningWorkAtom = Atom.family((environmentIds: string) =>
  Atom.make(
    (get) =>
      get(runningThreadCountAtom(environmentIds)) > 0 ||
      get(possibleWorkflowRunCountAtom(environmentIds)) > 0,
  ).pipe(Atom.withLabel(`update-everything-running-work:${environmentIds}`)),
);
