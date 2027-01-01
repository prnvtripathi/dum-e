// The server's side of what the phone does to one thread: each action is the app's own path.
import { CommandId, MessageId, PlanId, ProjectId, ThreadId } from "@dume/contracts/baseSchemas";
import { GitCommandError } from "@dume/contracts/git";
import { TelegramError } from "@dume/contracts/telegram";
import { normalizeGitRemoteUrl } from "@dume/shared/git";
import { MANUAL_CONTINUATION_FALLBACK_TEXT } from "@dume/shared/orchestrationV2ThreadError";
import { buildPlanImplementationPrompt } from "@dume/shared/proposedPlanText";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as DecisionLog from "../decisionLog/DecisionLog.ts";
import * as GitManager from "../git/GitManager.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import * as RunGate from "../orchestration-v2/RunGate.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { oneLine } from "./alertContent.ts";

const ACTIVE: ReadonlyArray<string> = ThreadManagementService.ACTIVE_RUN_STATUSES;
/** Run limits that hold a thread until a person goes on. The agents limit frees itself. */
const HELD_BY = ["time", "turns", "tokens"];
const PLANS_LOOKED_AT = 50;

const isGitCommandError = Schema.is(GitCommandError);
const isHooksUnapproved = Schema.is(GitVcsDriver.PushHooksUnapprovedError);
const isManagerHooksUnapproved = Schema.is(GitManager.GitPushHooksUnapprovedError);

/** Why a pull request did not open, without the paths and output an error can hold. */
const notOpened = (error: unknown): string => {
  for (let cause = error, depth = 0; depth < 6; depth += 1) {
    if (isHooksUnapproved(cause) || isManagerHooksUnapproved(cause)) {
      return "This repository has push hooks. Open the pull request in the app.";
    }
    if (isGitCommandError(cause) && cause.secretScan !== undefined) {
      return "The secret scan stopped the push. Nothing was published. Look in the app.";
    }
    if (typeof cause !== "object" || cause === null || !("cause" in cause)) break;
    cause = cause.cause;
  }
  return "The pull request could not be opened. Check the app.";
};

export interface ThreadState {
  readonly projectId: string;
  readonly title: string;
  readonly fullAccess: boolean;
  readonly running: boolean;
  /** Waiting on an approval or a question, which a message must not answer. */
  readonly waiting: boolean;
  /** Held by a run limit or the agent's quota. */
  readonly paused: boolean;
  /** The last turn failed, for something other than a limit, and nothing runs. */
  readonly failed: boolean;
  /** An agent of a night builds its task here. */
  readonly nightTask: boolean;
}

/** What a pull request would publish. The person confirms exactly this. */
export interface PullRequestTarget {
  readonly repository: string;
  readonly branch: string;
  readonly base: string;
  readonly title: string;
  /** What the branch held when it was shown, so nothing added since goes out with it. */
  readonly head: string;
  readonly commits: number;
}

export type PullRequestPreview =
  | { readonly type: "ready"; readonly target: PullRequestTarget; readonly uncommitted: boolean }
  | { readonly type: "open"; readonly url: string }
  | { readonly type: "refused"; readonly reason: string };

export interface ReadyPlan {
  readonly planId: string;
  readonly threadId: string;
  readonly markdown: string;
}

interface Command {
  readonly commandId: string;
  readonly threadId: string;
}

export class TelegramThreadWorld extends Context.Service<
  TelegramThreadWorld,
  {
    readonly state: (threadId: string) => Effect.Effect<ThreadState | undefined>;
    /** The thread has a branch of its own with commits a pull request would carry. */
    readonly hasChanges: (threadId: string) => Effect.Effect<boolean>;
    /** False when nothing was running. */
    readonly stop: (input: Command) => Effect.Effect<boolean, TelegramError>;
    readonly instruct: (
      input: Command & { readonly text: string },
    ) => Effect.Effect<void, TelegramError>;
    /** False when there was nothing held to go on with. */
    readonly resume: (input: Command) => Effect.Effect<boolean, TelegramError>;
    /** The app's Implement. Refused once the plan was built or replaced. */
    readonly implement: (
      input: Command & { readonly planId: string },
    ) => Effect.Effect<void, TelegramError>;
    /** The finished plans of these threads that still wait to be built. */
    readonly readyPlans: (
      threadIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<ReadyPlan>>;
    readonly pullRequest: (threadId: string) => Effect.Effect<PullRequestPreview>;
    /** Opens exactly what `pullRequest` showed, or fails if that is no longer what would go out. */
    readonly openPullRequest: (
      threadId: string,
      target: PullRequestTarget,
    ) => Effect.Effect<{ readonly url: string | undefined }, TelegramError>;
  }
>()("dume/telegram/TelegramThreadWorld") {}

const failed = (message: string) => new TelegramError({ message });

export const layer = Layer.effect(
  TelegramThreadWorld,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const gitManager = yield* GitManager.GitManager;
    const decisions = yield* DecisionLog.DecisionLog;

    const shellOf = (threadId: string) =>
      threads.getThreadShell(ThreadId.make(threadId)).pipe(
        Effect.map((shell) =>
          shell === null || shell.deletedAt !== null || shell.archivedAt !== null
            ? undefined
            : shell,
        ),
        Effect.orDie,
      );

    const recordsOf = (threadId: string) =>
      threads
        .getThreadRecords(ThreadId.make(threadId), ["runs", "attempts", "runtimeRequests"])
        .pipe(Effect.orDie);

    const holds = Effect.fn("TelegramThreadWorld.holds")(function* (threadId: string) {
      const shell = yield* shellOf(threadId);
      if (shell === undefined) return undefined;
      const records = yield* recordsOf(threadId);
      const active = records.runs.filter((run) => ACTIVE.includes(run.status));
      const [limit] = yield* sql<{ hit: string | null }>`
        SELECT hit FROM run_limits WHERE thread_id = ${threadId}
      `.pipe(Effect.orDie);
      const limited = HELD_BY.includes(limit?.hit ?? "");
      const outOfQuota = shell.lastErrorClass === "usage_limit";
      const paused = active.length === 0 && (limited || outOfQuota);
      const latest = records.runs
        .filter((run) => run.status !== "queued")
        .toSorted((left, right) => right.ordinal - left.ordinal)[0];
      const origin = shell.workflowRun;
      const state: ThreadState = {
        projectId: shell.projectId,
        title: shell.title,
        fullAccess:
          shell.runtimeMode === "full-access" ||
          records.attempts.some(
            (attempt) =>
              attempt.startedModes?.runtimeMode === "full-access" &&
              active.some((run) => run.activeAttemptId === attempt.id),
          ),
        running: active.length > 0,
        waiting: records.runtimeRequests.some((request) => request.status === "pending"),
        paused,
        failed: active.length === 0 && !paused && latest?.status === "failed",
        // The names that workflows/overnight/buildTask.ts gives its building turns.
        nightTask: origin?.workflow === "overnight" && /^(build|fix)-/.test(origin.step),
      };
      return { shell, records, state, latest, limited, outOfQuota };
    });

    /** Runs one command as this thread's modes allow, never above Auto. */
    const withinAuto = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: "auto",
          interactionMode: "default",
        }),
      );

    /** A refusal is the server's own words; anything else may hold paths. */
    const told = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("A Telegram thread action failed", cause).pipe(
                Effect.andThen(
                  Effect.fail(
                    failed(
                      RunGate.findRunRefusal(Cause.squash(cause))?.detail ??
                        "That did not go through. Check the app.",
                    ),
                  ),
                ),
              ),
        ),
      );

    const record = (action: string, projectId: string, threadId: string) =>
      decisions.record({
        kind: "approval",
        outcome: "allowed_once",
        action,
        projectId: ProjectId.make(projectId),
        threadId: ThreadId.make(threadId),
      });

    const message = (input: Command, text: string) => ({
      type: "message.dispatch" as const,
      commandId: CommandId.make(input.commandId),
      threadId: ThreadId.make(input.threadId),
      messageId: MessageId.make(`${input.commandId}:message`),
      text,
      attachments: [],
      createdBy: "user" as const,
      creationSource: "server" as const,
    });

    const stop = Effect.fn("TelegramThreadWorld.stop")(function* (input: Command) {
      const shell = yield* shellOf(input.threadId);
      if (shell === undefined) return false;
      const run = (yield* recordsOf(input.threadId)).runs
        .filter((candidate) => ACTIVE.includes(candidate.status))
        .toSorted((left, right) => right.ordinal - left.ordinal)[0];
      if (run === undefined) return false;
      // The app's Stop: what is queued waits rather than starting at once.
      const stopped = yield* threads
        .dispatch({
          type: "run.interrupt",
          commandId: CommandId.make(input.commandId),
          threadId: shell.id,
          runId: run.id,
          holdQueue: true,
        })
        .pipe(told);
      if (stopped.replayed !== true) {
        yield* record(`Stop: ${oneLine(shell.title)}`, shell.projectId, input.threadId);
      }
      return true;
    });

    const instruct = Effect.fn("TelegramThreadWorld.instruct")(function* (
      input: Command & { readonly text: string },
    ) {
      const held = yield* holds(input.threadId);
      if (held === undefined) return yield* failed("That thread is gone.");
      const sent = yield* threads
        .sendToThread({
          projectId: held.shell.projectId,
          commandId: CommandId.make(input.commandId),
          threadId: held.shell.id,
          messageId: MessageId.make(`${input.commandId}:message`),
          text: input.text,
          attachments: [],
          // Queued behind what waits on a person, so it is never taken as the answer.
          mode: held.state.waiting ? "queue" : "auto",
          createdBy: "user",
          creationSource: "server",
        })
        .pipe(withinAuto, told);
      if (sent.dispatch.replayed !== true) {
        yield* record(
          `Send to ${oneLine(held.shell.title)}: ${oneLine(input.text, 200)}`,
          held.shell.projectId,
          input.threadId,
        );
      }
    });

    const resume = Effect.fn("TelegramThreadWorld.resume")(function* (input: Command) {
      const held = yield* holds(input.threadId);
      if (held === undefined || !held.state.paused) return false;
      const { latest } = held;
      // The run the app's Resume would continue.
      const resumable =
        (latest?.status === "interrupted" && held.limited) ||
        (latest?.status === "failed" && held.outOfQuota)
          ? latest
          : undefined;
      const queueHeld = held.records.runs.some(
        (run) => run.status === "queued" && run.queueHeld === true,
      );
      if (resumable === undefined && !queueHeld) return false;
      let replayed = false;
      if (resumable !== undefined) {
        const sent = yield* threads
          .dispatch({
            ...message(input, MANUAL_CONTINUATION_FALLBACK_TEXT),
            manualContinuationOfRunId: resumable.id,
            dispatchMode: { type: "start_immediately" },
          })
          .pipe(withinAuto, told);
        replayed = sent.replayed === true;
      }
      if (queueHeld) {
        yield* threads
          .dispatch({
            type: "queue.resume",
            commandId: CommandId.make(`${input.commandId}:queue`),
            threadId: held.shell.id,
          })
          .pipe(withinAuto, told);
      }
      if (!replayed) {
        yield* record(`Resume: ${oneLine(held.shell.title)}`, held.shell.projectId, input.threadId);
      }
      return true;
    });

    const implement = Effect.fn("TelegramThreadWorld.implement")(function* (
      input: Command & { readonly planId: string },
    ) {
      const shell = yield* shellOf(input.threadId);
      const [plan] = yield* sql<{ markdown: string; status: string }>`
        SELECT json_extract(payload_json, '$.markdown') AS "markdown", status
        FROM orchestration_v2_projection_plans
        WHERE plan_id = ${input.planId} AND thread_id = ${input.threadId}
          AND kind = 'proposed_plan'
      `.pipe(Effect.orDie);
      if (shell === undefined || plan === undefined) return yield* failed("That plan is gone.");
      const sent = yield* threads
        .dispatch({
          ...message(input, buildPlanImplementationPrompt(plan.markdown)),
          sourcePlanRef: { threadId: shell.id, planId: PlanId.make(input.planId) },
          dispatchMode: { type: "start_immediately" },
        })
        .pipe(
          withinAuto,
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.fail(
                  failed(
                    plan.status === "active"
                      ? "The plan could not be built now. Check the app."
                      : "That plan was already built or replaced.",
                  ),
                ),
          ),
        );
      if (sent.replayed !== true) {
        yield* record(`Implement the plan: ${oneLine(shell.title)}`, shell.projectId, shell.id);
      }
    });

    const readyPlans = Effect.fn("TelegramThreadWorld.readyPlans")(function* (
      threadIds: ReadonlyArray<string>,
    ) {
      if (threadIds.length === 0) return [];
      return yield* sql<ReadyPlan>`
        SELECT plan.plan_id AS "planId", plan.thread_id AS "threadId",
          json_extract(plan.payload_json, '$.markdown') AS "markdown"
        FROM orchestration_v2_projection_plans AS plan
        WHERE ${sql.in("plan.thread_id", threadIds)}
          AND plan.kind = 'proposed_plan' AND plan.status = 'active'
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs AS run
            WHERE run.thread_id = plan.thread_id
              AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          )
        LIMIT ${PLANS_LOOKED_AT}
      `.pipe(Effect.orDie);
    });

    const runGit = (cwd: string, args: ReadonlyArray<string>) =>
      git
        .execute({ operation: "TelegramThreadWorld", cwd, args, allowNonZeroExit: true })
        .pipe(Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : undefined)));

    /** The thread's own branch in its own worktree, against the default branch of `origin`. */
    const ownBranch = Effect.fn("TelegramThreadWorld.ownBranch")(function* (threadId: string) {
      const shell = yield* shellOf(threadId);
      const cwd = shell?.worktreePath ?? null;
      const branch = shell?.branch ?? null;
      if (shell === undefined || cwd === null || branch === null) {
        return { refused: "This thread has no branch of its own." } as const;
      }
      const base = yield* git.resolveDefaultBranchName(cwd, "origin");
      if (base === null) return { refused: "The default branch is unknown." } as const;
      if (branch === base || branch === "main" || branch === "master") {
        return { refused: `${branch} is the default branch.` } as const;
      }
      const commits = yield* runGit(cwd, ["rev-list", `origin/${base}..refs/heads/${branch}`]);
      const ahead = commits ? commits.split("\n") : [];
      return { shell, cwd, branch, base, head: ahead[0], ahead: ahead.length } as const;
    });

    const preview = Effect.fn("TelegramThreadWorld.preview")(function* (threadId: string) {
      const own = yield* ownBranch(threadId);
      if ("refused" in own) return { type: "refused" as const, reason: own.refused };
      const listed = yield* runGit(own.cwd, ["config", "--get-regexp", "^remote\\..*url$"]);
      const remotes = (listed ?? "").split("\n").map((line) => {
        const [key, ...url] = line.split(" ");
        return { key, repository: normalizeGitRemoteUrl(url.join(" ")) };
      });
      const origin = remotes.find((remote) => remote.key === "remote.origin.url")?.repository;
      // A second repository may be a fork's upstream, which the host would pick over the fork.
      if (origin === undefined || remotes.some((remote) => remote.repository !== origin)) {
        return {
          type: "refused" as const,
          reason: "This checkout has more than one repository to publish to.",
        };
      }
      // The listed address can be rewritten by `insteadOf`; this is the one Git pushes to.
      const pushedTo = yield* runGit(own.cwd, ["remote", "get-url", "--push", "--all", "origin"]);
      if (pushedTo === undefined || normalizeGitRemoteUrl(pushedTo) !== origin) {
        return {
          type: "refused" as const,
          reason: "This checkout pushes somewhere else than it reads from.",
        };
      }
      const existing = yield* gitManager.branchPullRequest(
        { cwd: own.cwd, branch: own.branch },
        { refresh: true, freshGitState: true },
      );
      if (existing?.state === "open") return { type: "open" as const, url: existing.url };
      if (own.head === undefined)
        return { type: "refused" as const, reason: "There is nothing to open." };
      const target: PullRequestTarget = {
        repository: origin,
        branch: own.branch,
        base: own.base,
        title: oneLine(own.shell.title),
        head: own.head,
        commits: own.ahead,
      };
      const dirty = yield* runGit(own.cwd, ["status", "--porcelain"]);
      return { type: "ready" as const, target, uncommitted: dirty !== "" };
    });

    const pullRequest = (threadId: string) =>
      preview(threadId).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Could not read a branch for Telegram", cause).pipe(
                Effect.as({ type: "refused" as const, reason: "The branch could not be read." }),
              ),
        ),
      );

    const openPullRequest = Effect.fn("TelegramThreadWorld.openPullRequest")(function* (
      threadId: string,
      target: PullRequestTarget,
    ) {
      const current = yield* pullRequest(threadId);
      if (current.type === "open") return { url: current.url };
      if (current.type === "refused") return yield* failed(current.reason);
      const shown = current.target;
      if (
        shown.repository !== target.repository ||
        shown.branch !== target.branch ||
        shown.base !== target.base ||
        shown.title !== target.title ||
        shown.head !== target.head
      ) {
        return yield* failed("The branch changed since you were asked. Ask again.");
      }
      const shell = yield* shellOf(threadId);
      if (shell?.worktreePath == null) return yield* failed("That thread is gone.");
      const opened = yield* gitManager
        .createPullRequest({
          cwd: shell.worktreePath,
          headBranch: target.branch,
          projectId: shell.projectId,
          title: target.title,
          body: `Opened from Telegram for the Dum-E thread “${target.title}”.`,
          baseBranch: target.base,
          // No hook of the repository's runs without a person reading it in the app.
          pushHooks: { approvedDigest: null },
        })
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Could not open a pull request from Telegram", cause).pipe(
                  Effect.andThen(
                    Effect.fail(
                      failed(notOpened(Option.getOrUndefined(Cause.findErrorOption(cause)))),
                    ),
                  ),
                ),
          ),
        );
      if (opened.status === "created") {
        yield* record(
          `Open a pull request: ${target.repository} ${target.branch} into ${target.base}`,
          shell.projectId,
          threadId,
        );
      }
      return { url: opened.url };
    });

    const state = Effect.fn("TelegramThreadWorld.state")(function* (threadId: string) {
      return (yield* holds(threadId))?.state;
    });

    const hasChanges = Effect.fn("TelegramThreadWorld.hasChanges")(
      function* (threadId: string) {
        const own = yield* ownBranch(threadId);
        return !("refused" in own) && own.ahead > 0;
      },
      Effect.orElseSucceed(() => false),
    );

    return TelegramThreadWorld.of({
      state,
      hasChanges,
      stop,
      instruct,
      resume,
      implement,
      readyPlans,
      pullRequest,
      openPullRequest,
    });
  }),
);
