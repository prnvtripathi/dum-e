// All that must hold before anyone is asked to start the night.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date-in-effect
// oxlint-disable effecttsgo/global-error-in-effect-catch, effecttsgo/effect-fn-opportunity
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { commitOf, git } from "./git.ts";
import { agentCheck, keyIn, promised, quotaCheck } from "./guards.ts";
import { DEFAULT_CAPS } from "./prompts.ts";
import { runClean } from "./run.ts";
import {
  candidates,
  mergeCommands,
  mergeLimits,
  projectSettings,
  readSettings,
} from "./settings.ts";
import { branchOf, HOUR, Input, MINUTE, type Role } from "./types.ts";

const { secrets } = Dume;

/** Beside this file, so that copying a new version of the workflow leaves it alone. */
const SETTINGS = NodeURL.fileURLToPath(new URL("./settings.json", import.meta.url));

const DEFAULTS = {
  taskMinutes: 120,
  turnMinutes: 60,
  checkMinutes: 20,
  nightHours: 8,
  ...DEFAULT_CAPS,
};

const refuse = (reason: string) => ({ ok: false as const, reason });

/** Everything that must hold before anyone is asked. A reason here means nothing runs. */
export const prepare = (input: typeof Input.Type, runId: string) =>
  Effect.gen(function* () {
    // oxlint-disable-next-line dume/no-global-process-runtime -- a workflow file is handed no platform service.
    if (process.platform === "win32") return refuse("The night runs on macOS and Linux only.");
    const project = input.project;
    for (const [index, task] of input.tasks.entries()) {
      if (task.needs?.some((needed) => needed < 1 || needed > index)) {
        return refuse(`Task ${index + 1} can only need an earlier task.`);
      }
      if (task.kind !== "test" && task.checks.length === 0) {
        return refuse(`Task ${index + 1} needs at least one check.`);
      }
      if (task.needs?.some((needed) => input.tasks[needed - 1]!.kind === "test")) {
        return refuse(`Task ${index + 1} needs a test task, which leaves nothing to build on.`);
      }
    }
    const read = yield* Effect.try({
      try: () => ({ settings: readSettings(SETTINGS) }),
      catch: (error) => error as Error,
    }).pipe(Effect.catch((error) => Effect.succeed({ reason: error.message })));
    if ("reason" in read) return refuse(read.reason);
    const { settings } = read;
    const limits = mergeLimits(DEFAULTS, settings.limits, input.limits);
    const roles = {
      builder: candidates(input.builder, settings.builder),
      reviewer: candidates(input.reviewer, settings.reviewer),
    };
    for (const [role, models] of Object.entries(roles)) {
      if (models.length === 0) {
        return refuse(`No ${role} is named, in the input or in settings.json.`);
      }
    }
    if (limits.session > 100 || limits.longer > 100 || limits.points > 100) {
      return refuse("Quota caps are percents, up to 100.");
    }
    if (!NodePath.isAbsolute(project) || !NodeFS.existsSync(project)) {
      return refuse(`There is no folder at ${project}. Give the project's absolute path.`);
    }
    const root = yield* promised(() => git(project, "rev-parse", "--show-toplevel"));
    if (NodeFS.realpathSync(root.trim()) !== NodeFS.realpathSync(project)) {
      return refuse(`${project} is not the root of a Git repository.`);
    }
    const base = yield* promised(() => commitOf(project, input.base ?? "HEAD"));
    if (base === undefined) return refuse(`There is no commit "${input.base ?? "HEAD"}".`);
    // Git makes no merge commit without one, which would park every task at its last step.
    const named = yield* promised(() =>
      git(project, "var", "GIT_COMMITTER_IDENT").then(
        () => true,
        () => false,
      ),
    );
    if (!named) {
      return refuse("Git has no name and email for commits here. Set user.name and user.email.");
    }
    const own = yield* promised(() =>
      projectSettings(settings, project).then(
        (found) => ({ found }),
        (error: Error) => ({ reason: `${SETTINGS}: ${error.message}` }),
      ),
    );
    if ("reason" in own) return refuse(own.reason);
    const { setup, tasks } = mergeCommands(own.found, input);
    const { protect, never } = own.found;
    const now = new Date();
    const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
      .map((part) => String(part).padStart(2, "0"))
      .join("-");
    const combined = `overnight/${date}`;
    // `overnight` itself too: Git cannot hold it beside `overnight/<date>`.
    for (const branch of [
      "overnight",
      combined,
      ...tasks.map((_, index) => branchOf(date, index + 1)),
    ]) {
      if ((yield* promised(() => commitOf(project, `refs/heads/${branch}`))) !== undefined) {
        return refuse(`The branch ${branch} is already there. Rename or delete it first.`);
      }
    }
    const remote = input.remote ?? "origin";
    const scan = yield* secrets.scan({ cwd: project, commit: base, remote });
    if (!scan.ok) return refuse(scan.reason);
    const guarded = { limits, trial: input.trial ?? false };
    /** The first of a role's models that may work now, and why an earlier one was passed over. */
    const pick = Effect.fnUntraced(function* (models: ReadonlyArray<Role>, builds: boolean) {
      const reasons: Array<string> = [];
      for (const who of models) {
        // It asks before file edits even in Auto mode, which stalls a night.
        if (builds && /haiku/i.test(who.model)) {
          reasons.push("Claude Haiku asks before each file edit, so it cannot build unattended.");
          continue;
        }
        const allowed = yield* agentCheck(guarded, who, project);
        // Codex, and Claude after a restart, show the deny list only once they have had a turn.
        if (!allowed.ok && !("notCheckedYet" in allowed)) {
          reasons.push(allowed.reason);
          continue;
        }
        const room = yield* quotaCheck(guarded, who);
        if (!room.ok) {
          reasons.push(room.reason);
          continue;
        }
        return { ok: true as const, who, note: reasons[0] };
      }
      return refuse(reasons.join(" Its fallback: "));
    });
    const builder = yield* pick(roles.builder, true);
    if (!builder.ok) return builder;
    const reviewer = yield* pick(roles.reviewer, false);
    if (!reviewer.ok) return reviewer;
    if (reviewer.who.model === builder.who.model) {
      return refuse("The reviewer must be a different model from the builder.");
    }
    const night = {
      project,
      base,
      date,
      remote,
      builder: builder.who,
      reviewer: reviewer.who,
      setup,
      tasks,
      limits,
      trial: guarded.trial,
      askedAt: now.getTime(),
      branch: combined,
      threadLinks: input.threadLinks ?? true,
      // A trial is a rehearsal, so it publishes nothing unless asked to.
      pullRequests: input.pullRequests ?? !guarded.trial,
      writtenSummary: input.writtenSummary ?? true,
      ...(protect?.length ? { protect } : {}),
      ...(never?.length ? { never } : {}),
      ...(settings.mayAssume?.length ? { mayAssume: settings.mayAssume } : {}),
      ...(builder.note === undefined ? {} : { builderNote: builder.note }),
      ...(reviewer.note === undefined ? {} : { reviewerNote: reviewer.note }),
    };
    const failed = yield* Effect.interruptible(
      promised((signal) =>
        runClean({
          repo: project,
          commit: base,
          key: `${runId}/prepare`,
          commands: [...night.setup, ...new Set(night.tasks.flatMap((task) => task.checks))],
          commandMs: limits.checkMinutes * MINUTE,
          totalMs: limits.nightHours * HOUR,
          signal,
        }),
      ),
    );
    if (failed !== undefined) {
      const held = yield* keyIn(`${runId}/prepare`, failed);
      return refuse(
        `The unchanged code does not pass. ${held === undefined ? failed : `Output withheld. ${held}`}`,
      );
    }
    return { ok: true as const, night };
  });
