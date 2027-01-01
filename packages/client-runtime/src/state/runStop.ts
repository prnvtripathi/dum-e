import type { EnvironmentId } from "@dume/contracts/baseSchemas";
import { WS_METHODS } from "@dume/contracts/rpc";
import type { RunStop, RunStopReport } from "@dume/contracts/runStop";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createRunStopEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    state: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:run-stop:state",
      tag: WS_METHODS.subscribeRunStop,
    }),
    stop: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:run-stop:stop",
      tag: WS_METHODS.runStopStop,
    }),
    release: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:run-stop:release",
      tag: WS_METHODS.runStopRelease,
    }),
  };
}

export interface StopServer {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPrimary: boolean;
  /** Whether it can be asked to stop, and if not, why. */
  readonly reach: "ready" | "unreachable" | "outdated" | "forbidden";
}

/** Every saved server, this machine first. One that cannot be asked is listed, never dropped. */
export function stopServerList(
  environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly isPrimary: boolean;
    readonly connected: boolean;
    /** From the server's last known capabilities; null before it has reported any. */
    readonly supportsStop: boolean | null;
    /** The server has said this connection may not stop it. */
    readonly denied: boolean;
  }>,
): ReadonlyArray<StopServer> {
  return environments
    .map(({ environmentId, label, isPrimary, connected, supportsStop, denied }): StopServer => ({
      environmentId,
      label,
      isPrimary,
      reach:
        supportsStop === false
          ? "outdated"
          : denied
            ? "forbidden"
            : connected && supportsStop === true
              ? "ready"
              : "unreachable",
    }))
    .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));
}

export type StopOutcome =
  | {
      readonly state:
        | "stopping"
        | "stopped"
        | "notAsked"
        | "unreachable"
        | "outdated"
        | "forbidden"
        | "timedOut";
    }
  /** New work is refused there, but something that was running did not stop. */
  | { readonly state: "partial"; readonly failures: number }
  | { readonly state: "failed"; readonly message: string };

/** A stop is bounded on the server, so one that takes this long is stuck or the link is. */
export const STOP_ANSWER_TIMEOUT_MS = 60_000;

export type StopAnswer =
  | { readonly ok: true; readonly report: RunStopReport }
  | { readonly ok: false; readonly message: string };

/** Stops the selected servers at once, reporting each as it answers. */
export const stopServers = (input: {
  readonly servers: ReadonlyArray<StopServer>;
  readonly selected: ReadonlySet<EnvironmentId>;
  readonly stop: (environmentId: EnvironmentId) => Promise<StopAnswer>;
  readonly onOutcome: (environmentId: EnvironmentId, outcome: StopOutcome) => void;
  readonly timeoutMs: number;
}): Effect.Effect<void> =>
  Effect.forEach(
    input.servers,
    ({ environmentId, reach }) => {
      const report = (outcome: StopOutcome) =>
        Effect.sync(() => input.onOutcome(environmentId, outcome));
      if (!input.selected.has(environmentId)) return report({ state: "notAsked" });
      if (reach !== "ready") return report({ state: reach });
      return report({ state: "stopping" }).pipe(
        Effect.andThen(
          Effect.promise(() => input.stop(environmentId)).pipe(
            Effect.timeoutOption(input.timeoutMs),
          ),
        ),
        Effect.flatMap(
          Option.match({
            onNone: () => report({ state: "timedOut" }),
            onSome: (answer) => {
              if (!answer.ok) return report({ state: "failed", message: answer.message });
              const failures = answer.report.failures.length;
              return report(failures > 0 ? { state: "partial", failures } : { state: "stopped" });
            },
          }),
        ),
      );
    },
    { concurrency: "unbounded", discard: true },
  );

export const everythingStopped = (outcomes: ReadonlyArray<StopOutcome>): boolean =>
  outcomes.every((outcome) => outcome.state === "stopped");

/** What a stop ended, or null while the server has not reported. */
export function runStopCounts(stop: RunStop) {
  const { report } = stop;
  return report === undefined
    ? null
    : {
        threads: report.stoppedThreadIds.length,
        heldMessages: report.heldMessages,
        workflows: report.pausedWorkflows ?? 0,
        failures: report.failures.length,
      };
}
