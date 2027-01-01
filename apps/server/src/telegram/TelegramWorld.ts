// What alerts read of the server, and the one thing they can do to it: answer a request.
import {
  CommandId,
  GitRefName,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@dume/contracts/baseSchemas";
import type { MilestoneEvent } from "@dume/contracts/milestones";
import type { ModelSelection } from "@dume/contracts/modelSelection";
import { isRuntimeModeAbove, type RuntimeMode } from "@dume/contracts/providerPolicy";
import { TelegramError } from "@dume/contracts/telegram";
import type { NightReport } from "@dume/contracts/workflow";
import * as IdAllocator from "@dume/provider-core/server/IdAllocator";
import { replaceHiddenModel } from "@dume/shared/listedModels";
import { resolveProjectSettings } from "@dume/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@dume/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as DecisionLog from "../decisionLog/DecisionLog.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import * as RunGate from "../orchestration-v2/RunGate.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectNotes from "../project/ProjectNotes.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as NightReportReader from "../workflows/NightReport.ts";
import * as Workflows from "../workflows/Workflows.ts";
import {
  type AlertRequest,
  localTime,
  oneLine,
  type WorkflowAsk,
  wholeCommand,
} from "./alertContent.ts";
import * as TelegramNotes from "./TelegramNotes.ts";
import * as TelegramProof from "./TelegramProof.ts";
import { startMode } from "./TelegramStarts.ts";

export interface AlertProject {
  readonly id: string;
  readonly title: string;
  readonly root: string;
}

/** What a task in a project would run with. */
export interface StartPlan {
  readonly modelSelection: ModelSelection;
  readonly agent: string;
  readonly model: string;
  readonly mode: RuntimeMode;
  /** The agent asks before it changes a file while planning. */
  readonly canPlan: boolean;
  /** The project has no repository to make a worktree from. */
  readonly inFolder: boolean;
}

export class TelegramWorld extends Context.Service<
  TelegramWorld,
  {
    readonly projects: Effect.Effect<ReadonlyArray<AlertProject>>;
    /** Requests still waiting on a person in these projects, oldest first, a bounded number. */
    readonly openRequests: (
      projectIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<{ readonly threadId: string; readonly requestId: string }>>;
    readonly request: (
      threadId: string,
      requestId: string,
    ) => Effect.Effect<AlertRequest | undefined>;
    /** The same command the app sends. Refused for a turn that has Full access. */
    readonly respond: (input: {
      readonly threadId: string;
      readonly requestId: string;
      readonly commandId: string;
      readonly decision?: "accept" | "decline" | undefined;
      readonly answers?: Readonly<Record<string, string | ReadonlyArray<string>>> | undefined;
    }) => Effect.Effect<void, TelegramError>;
    readonly thread: (
      threadId: string,
    ) => Effect.Effect<{ readonly projectId: string; readonly title: string } | undefined>;
    /** The newest night, without reading its report. */
    readonly newestNight: Effect.Effect<
      { readonly runId: string; readonly status: string; readonly ended: boolean } | undefined
    >;
    /** Of the newest night, or of this run. */
    readonly nightReport: (runId?: string) => Effect.Effect<NightReport | null>;
    /** Undefined unless it is a screenshot the night's browser saved. */
    readonly photo: (
      shot: TelegramProof.SavedShot,
    ) => Effect.Effect<TelegramProof.Photo | undefined>;
    /** Open workflow questions that name a thread. */
    readonly workflowQuestions: Effect.Effect<ReadonlyArray<WorkflowAsk>>;
    /** One of its choices, as the app sends it. Carries no session, so it never passes for the app. */
    readonly answerWorkflow: (input: {
      readonly runId: string;
      readonly name: string;
      readonly choice: string;
    }) => Effect.Effect<void, TelegramError>;
    readonly quota: Effect.Effect<
      ReadonlyArray<{ readonly key: string; readonly line: string; readonly usedPercent: number }>
    >;
    /** Someone is looking at a client of this server and using it. */
    readonly clientInUse: Effect.Effect<boolean>;
    readonly milestones: Effect.Effect<Stream.Stream<MilestoneEvent>, never, Scope.Scope>;
    /** Undefined when the project is gone or has no agent to run. */
    readonly plan: (
      projectId: string,
      modelSelection?: ModelSelection,
    ) => Effect.Effect<StartPlan | undefined>;
    readonly stopped: Effect.Effect<boolean>;
    readonly newThreadId: (projectId: string) => Effect.Effect<string>;
    /** The app's own launch. A repeat with the same command id starts nothing more. */
    readonly startTask: (input: {
      readonly commandId: string;
      readonly threadId: string;
      readonly projectId: string;
      readonly prompt: string;
      readonly modelSelection: ModelSelection;
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: "default" | "plan";
    }) => Effect.Effect<void, TelegramError>;
    /** Where the night looks for this project's notes, if its settings name a folder. */
    readonly notesFolder: (projectId: string) => Effect.Effect<string | undefined>;
    readonly saveNote: (input: {
      readonly projectId: string;
      readonly folder: string;
      readonly text: string;
    }) => Effect.Effect<void, TelegramError>;
    /** How the thread's last turn ended. Undefined while it has not. */
    readonly outcome: (
      threadId: string,
    ) => Effect.Effect<"completed" | "failed" | "ended" | undefined>;
  }
>()("dume/telegram/TelegramWorld") {}

const PENDING_LIMIT = 30;
const ACTIVE: ReadonlyArray<string> = ThreadManagementService.ACTIVE_RUN_STATUSES;
const KINDS = [
  "user_input",
  "mcp-elicitation",
  "command",
  "file-read",
  "file-change",
  "permission",
];

export const layer = Layer.effect(
  TelegramWorld,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const workflowFiles = Option.getOrElse(
      yield* ServerConfig.workflowsOverride,
      () => config.workflowsDir,
    );
    /** Beside the night's own files. The override may name one workflow file instead of a folder. */
    const nightSettings = path.join(
      path.extname(workflowFiles) === "" ? workflowFiles : path.dirname(workflowFiles),
      "overnight",
      "settings.json",
    );
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const hub = yield* MilestoneHub.MilestoneHub;
    const policy = yield* BackgroundPolicy.BackgroundPolicy;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const workflows = yield* Workflows.Workflows;
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const runGate = yield* RunGate.RunGate;
    const projectNotes = yield* ProjectNotes.ProjectNotes;
    const projectService = yield* ProjectService.ProjectService;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const launches = yield* ThreadLaunchService.ThreadLaunchService;
    const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const decisions = yield* DecisionLog.DecisionLog;

    const projects = sql<AlertProject>`
      SELECT project_id AS "id", title, workspace_root AS "root"
      FROM projection_projects WHERE deleted_at IS NULL
    `.pipe(Effect.orDie);

    const thread = (threadId: string) =>
      sql<{ projectId: string; title: string }>`
        SELECT project_id AS "projectId", title FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId} AND deleted_at IS NULL
      `.pipe(
        Effect.map(([row]) => row),
        Effect.orDie,
      );

    const request = Effect.fn("TelegramWorld.request")(function* (
      threadId: string,
      requestId: string,
    ) {
      const id = RuntimeRequestId.make(requestId);
      const records = yield* threads.getThreadRecords(
        ThreadId.make(threadId),
        ["runtimeRequests", "turnItems", "runs", "attempts"],
        { turnItemRequestIds: [id] },
      );
      const found = records.runtimeRequests.find((candidate) => candidate.id === id);
      if (found === undefined || !KINDS.includes(found.kind)) return undefined;
      const [project] = yield* sql<AlertProject>`
        SELECT project_id AS "id", title, workspace_root AS "root"
        FROM projection_projects
        WHERE project_id = ${records.thread.projectId} AND deleted_at IS NULL
      `;
      if (project === undefined || records.thread.deletedAt !== null) return undefined;
      const item = records.turnItems.find(
        (candidate) =>
          (candidate.type === "approval_request" || candidate.type === "user_input_request") &&
          candidate.requestId === id,
      );
      const approval = item?.type === "approval_request" ? item : undefined;
      // The tool call the request is about, which holds the command the agent will run.
      const nativeId = found.nativeRequestRef?.nativeId;
      const itemNativeId = approval?.nativeItemRef?.nativeId;
      const [tool] =
        approval?.requestKind === "command" && approval.pushHooks === undefined
          ? yield* sql<{ input: string }>`
              SELECT json_extract(payload_json, '$.input') AS "input"
              FROM orchestration_v2_projection_turn_items
              WHERE thread_id = ${threadId} AND type = 'command_execution'
                AND json_extract(payload_json, '$.nativeItemRef.nativeId')
                  IN (${itemNativeId ?? ""}, ${nativeId ?? ""})
              ORDER BY ordinal DESC LIMIT 1
            `
          : [];
      const startedModes = records.attempts.find((attempt) =>
        records.runs.some(
          (run) => run.activeAttemptId === attempt.id && ACTIVE.includes(run.status),
        ),
      )?.startedModes;
      const alert: AlertRequest = {
        pending: found.status === "pending",
        projectId: project.id,
        projectTitle: project.title,
        threadId,
        threadTitle: records.thread.title,
        folder: records.thread.worktreePath ?? project.root,
        fullAccess:
          records.thread.runtimeMode === "full-access" ||
          startedModes?.runtimeMode === "full-access" ||
          approval?.fullAccessOverride !== undefined,
        kind: found.kind === "user_input" ? "question" : "approval",
        command: approval === undefined ? undefined : wholeCommand(approval.prompt, tool?.input),
        withoutSandbox: approval?.withoutSandbox === true,
        change:
          approval?.subject?.type === "change" && approval.requestKind === "file-change"
            ? { files: approval.subject.files }
            : undefined,
        mcp: approval?.subject?.type === "mcp" ? approval.subject : undefined,
        pushesWithHooks: approval?.pushHooks !== undefined,
        questions: item?.type === "user_input_request" ? item.questions : undefined,
      };
      return alert;
    });

    const openRequests = Effect.fn("TelegramWorld.openRequests")(function* (
      projectIds: ReadonlyArray<string>,
    ) {
      if (projectIds.length === 0) return [];
      return yield* sql<{ threadId: string; requestId: string }>`
        SELECT request.thread_id AS "threadId", request.runtime_request_id AS "requestId"
        FROM orchestration_v2_projection_runtime_requests AS request
        JOIN orchestration_v2_projection_threads AS thread
          ON thread.thread_id = request.thread_id
        WHERE +request.status = 'pending' AND thread.deleted_at IS NULL
          AND ${sql.in("thread.project_id", projectIds)}
          AND ${sql.in("request.kind", KINDS)}
        ORDER BY request.created_at
        LIMIT ${PENDING_LIMIT}
      `.pipe(Effect.orDie);
    });

    const respond = Effect.fn("TelegramWorld.respond")(function* (
      input: Parameters<TelegramWorld["Service"]["respond"]>[0],
    ) {
      yield* threads
        .dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(input.commandId),
          threadId: ThreadId.make(input.threadId),
          requestId: RuntimeRequestId.make(input.requestId),
          ...(input.decision === undefined ? {} : { decision: input.decision }),
          ...(input.answers === undefined ? {} : { answers: input.answers }),
          createdBy: "user",
          creationSource: "server",
        })
        .pipe(
          // Checked by the orchestrator as it resolves, so no mode change can slip between.
          Effect.provideService(DispatchModeLimit, {
            runtimeMode: "auto",
            interactionMode: "default",
          }),
          Effect.mapError((error) => new TelegramError({ message: error.message })),
        );
    });

    const findRequest = (threadId: string, requestId: string) =>
      request(threadId, requestId).pipe(
        // A thread deleted since it was listed has nothing to answer.
        Effect.catch((error) =>
          Effect.logDebug("No request to alert", error).pipe(Effect.as(undefined)),
        ),
      );

    const findProject = (projectId: string) =>
      projectService
        .getById(ProjectId.make(projectId))
        .pipe(Effect.map(Option.getOrUndefined), Effect.orDie);

    const settingsFor = (
      projectId: string,
      project: Parameters<typeof resolveProjectSettings>[2],
    ) =>
      serverSettings.getSettings.pipe(
        Effect.map(
          (settings) =>
            resolveProjectSettings(settings, ProjectId.make(projectId), project).settings,
        ),
        Effect.orDie,
      );

    const plan = Effect.fn("TelegramWorld.plan")(function* (
      projectId: string,
      chosen?: ModelSelection,
    ) {
      const project = yield* findProject(projectId);
      if (project === undefined) return undefined;
      const settings = yield* settingsFor(projectId, project);
      const all = yield* providers.getProviders;
      const models = { settings, providers: all };
      const id = ProjectId.make(projectId);
      const modelSelection =
        chosen ??
        resolveNewThreadModelSelection({
          defaultSelection: replaceHiddenModel(models, id, settings.defaultModelSelection),
          fallbackSelection: replaceHiddenModel(models, id, settings.fallbackModelSelection),
          ...models,
          projectId: id,
          now: DateTime.toEpochMillis(yield* DateTime.now),
        }).selection;
      const provider = all.find(
        (candidate) => candidate.instanceId === modelSelection?.instanceId && candidate.enabled,
      );
      if (modelSelection === null || provider === undefined) return undefined;
      const limited = yield* providers.runtimeModeLimits({
        instanceId: provider.instanceId,
        scanCwd: yield* projectService.workspaceScanDirectory(project.workspaceRoot),
      });
      const ceiling = serverSettings.managedPolicy?.limits?.maxRuntimeMode;
      const supported = provider.supportedRuntimeModes ?? [];
      const start: StartPlan = {
        modelSelection,
        agent: provider.displayName ?? provider.driver,
        model:
          provider.models.find((candidate) => candidate.slug === modelSelection.model)?.name ??
          modelSelection.model,
        mode: startMode(
          settings.defaultRuntimeMode,
          (mode) =>
            (supported.length === 0 || supported.includes(mode)) &&
            !limited.some((limit) => limit.mode === mode) &&
            (ceiling === undefined || !isRuntimeModeAbove(mode, ceiling)),
        ),
        canPlan: provider.planFirst === "asks",
        inFolder:
          (yield* managedFolders.isScratchProject(id)) || (yield* launches.isNonGitProject(id)),
      };
      return start;
    });

    const startTask = Effect.fn("TelegramWorld.startTask")(function* (
      input: Parameters<TelegramWorld["Service"]["startTask"]>[0],
    ) {
      const projectId = ProjectId.make(input.projectId);
      const threadId = ThreadId.make(input.threadId);
      const commandId = CommandId.make(input.commandId);
      const project = yield* findProject(input.projectId);
      if (project === undefined) {
        return yield* new TelegramError({ message: "That project is gone." });
      }
      const existed = (yield* thread(input.threadId)) !== undefined;
      const { newWorktreesStartFromOrigin } = yield* settingsFor(input.projectId, project);
      const cwd = project.workspaceRoot;
      // The remote's default branch, as an agent's launch takes it, else what is checked out.
      const remoteDefault = yield* git.resolvePrimaryRemoteName(cwd).pipe(
        Effect.flatMap((remote) =>
          git
            .resolveDefaultBranchName(cwd, remote)
            .pipe(Effect.map((branch) => (branch === null ? null : `${remote}/${branch}`))),
        ),
        Effect.orElseSucceed(() => null),
      );
      yield* Effect.gen(function* () {
        const workspaceStrategy = (yield* managedFolders.isScratchProject(projectId))
          ? ({ type: "root" } as const)
          : yield* launches.resolveClientWorkspaceStrategy({
              projectId,
              commandId,
              threadId,
              workspaceStrategy: {
                type: "worktree",
                baseRef: GitRefName.make(remoteDefault ?? "HEAD"),
                startFromOrigin: newWorktreesStartFromOrigin,
              },
            });
        if (workspaceStrategy.type === "worktree") {
          yield* launches.checkWorktreeBase({ projectId, commandId, workspaceStrategy });
        }
        yield* launches.launch({
          commandId,
          threadId,
          projectId,
          title: oneLine(input.prompt),
          generateTitle: true,
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          workspaceStrategy,
          initialMessage: { text: input.prompt, attachments: [] },
          createdBy: "user",
          creationSource: "server",
        });
      }).pipe(
        // A refusal says why; anything else may hold paths or command output.
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Could not start a task from Telegram", cause).pipe(
                Effect.andThen(
                  Effect.fail(
                    new TelegramError({
                      message:
                        RunGate.findRunRefusal(Cause.squash(cause))?.detail ??
                        "Could not start the task. Check the app.",
                    }),
                  ),
                ),
              ),
        ),
      );
      if (!existed) {
        yield* decisions.record({
          kind: "approval",
          outcome: "allowed_once",
          action: `Start a task: ${oneLine(input.prompt, 200)}`,
          projectId,
          threadId,
        });
      }
    });

    const notes = Context.make(FileSystem.FileSystem, fileSystem).pipe(
      Context.add(Path.Path, path),
      Context.add(GitVcsDriver.GitVcsDriver, git),
    );
    const notesFolder = Effect.fn("TelegramWorld.notesFolder")(function* (projectId: string) {
      const project = yield* findProject(projectId);
      return project === undefined
        ? undefined
        : yield* TelegramNotes.findFolder(nightSettings, project.workspaceRoot).pipe(
            Effect.provideContext(notes),
          );
    });

    const saveNote = Effect.fn("TelegramWorld.saveNote")(function* (
      input: Parameters<TelegramWorld["Service"]["saveNote"]>[0],
    ) {
      const day = localTime(DateTime.toEpochMillis(yield* DateTime.now)).slice(0, 10);
      yield* TelegramNotes.saveNote({ ...input, day }).pipe(Effect.provideContext(notes));
      yield* decisions.record({
        kind: "approval",
        outcome: "allowed_once",
        action: `Save for tonight: ${oneLine(input.text, 200)}`,
        projectId: ProjectId.make(input.projectId),
      });
    });

    const outcome = Effect.fn("TelegramWorld.outcome")(function* (threadId: string) {
      if ((yield* thread(threadId)) === undefined) return "ended" as const;
      const [run] = yield* sql<{ status: string }>`
        SELECT status FROM orchestration_v2_projection_runs
        WHERE thread_id = ${threadId} ORDER BY ordinal DESC LIMIT 1
      `.pipe(Effect.orDie);
      if (run === undefined) return undefined;
      if (run.status === "completed" || run.status === "failed") return run.status;
      return ACTIVE.includes(run.status) || run.status === "queued"
        ? undefined
        : ("ended" as const);
    });

    const newThreadId = Effect.fn("TelegramWorld.newThreadId")((projectId: string) =>
      ids.allocate.thread({ projectId: ProjectId.make(projectId) }).pipe(Effect.orDie),
    );

    return TelegramWorld.of({
      plan,
      stopped: Effect.map(runGate.current, (stop) => stop !== null),
      newThreadId,
      startTask,
      notesFolder,
      saveNote,
      outcome,
      projects,
      thread,
      openRequests,
      request: findRequest,
      respond,
      newestNight: sql<{ runId: string; status: string; endedAt: string | null }>`
        SELECT run_id AS "runId", status, ended_at AS "endedAt" FROM workflow_runs
        WHERE workflow = 'overnight'
        ORDER BY started_at DESC LIMIT 1
      `.pipe(
        Effect.map(([row]) =>
          row === undefined
            ? undefined
            : { runId: row.runId, status: row.status, ended: row.endedAt !== null },
        ),
        Effect.orDie,
      ),
      nightReport: Effect.fn("TelegramWorld.nightReport")((runId?: string) =>
        NightReportReader.latest(runId).pipe(
          Effect.provideService(Workflows.Workflows, workflows),
          Effect.provideService(VcsProcess.VcsProcess, vcsProcess),
          Effect.provideService(RunGate.RunGate, runGate),
          Effect.provideService(ProjectNotes.ProjectNotes, projectNotes),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        ),
      ),
      photo: Effect.fn("TelegramWorld.photo")((shot) =>
        TelegramProof.readPhoto(config.browserArtifactsDir, shot).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      ),
      workflowQuestions: workflows.questions.pipe(
        Effect.map((questions) =>
          questions.flatMap((question) =>
            question.thread === null || question.thread.environmentId !== null
              ? []
              : [
                  {
                    runId: question.runId,
                    name: question.name,
                    threadId: question.thread.threadId,
                    askedAt: question.askedAt,
                    request: question.request,
                  },
                ],
          ),
        ),
        Effect.orElseSucceed(() => []),
      ),
      answerWorkflow: Effect.fn("TelegramWorld.answerWorkflow")(({ runId, name, choice }) =>
        workflows
          .answer(runId, name, { choice }, Effect.succeed({ label: "Telegram" }))
          .pipe(Effect.mapError((error) => new TelegramError({ message: error.message }))),
      ),
      quota: providers.getProviders.pipe(
        Effect.map((all) =>
          all.flatMap((provider) =>
            (provider.enabled ? (provider.usageLimits?.windows ?? []) : []).map((window) => ({
              key: `${provider.instanceId}:${window.label}:${window.resetsAt ?? ""}`,
              line: `${provider.driver} ${window.label}: ${Math.round(window.usedPercent)}% used`,
              usedPercent: window.usedPercent,
            })),
          ),
        ),
      ),
      clientInUse: Effect.gen(function* () {
        const { leases } = yield* policy.snapshot;
        const now = yield* DateTime.now;
        // Focus alone is not use: a window left open all night keeps it.
        return leases.some(
          (lease) =>
            lease.visible &&
            lease.recentlyInteracted &&
            DateTime.isGreaterThan(lease.expiresAt, now),
        );
      }),
      milestones: hub.subscribe(),
    });
  }),
);
