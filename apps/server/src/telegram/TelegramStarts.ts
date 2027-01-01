// Starting a task from Telegram: `project: what to do` shows what would run, and only a tap starts
// it. What was shown is saved here and is exactly what starts.
import { RUNTIME_MODE_LABELS } from "@dume/contracts/managedPolicy";
import type { RuntimeMode } from "@dume/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { removeSecrets } from "../decisionLog/redact.ts";
import { oneLine, plain } from "./alertContent.ts";
import type * as TelegramStore from "./TelegramStore.ts";
import type { StartPlan, TelegramWorld } from "./TelegramWorld.ts";

const CONFIRM_LASTS = Duration.hours(12);
const STARTS_PER_HOUR = 5;
const STARTS_KEPT = Duration.days(30);
const NAMES_LISTED = 20;

const GONE = "This button no longer works.";
const OFF = "Starting from Telegram is off. Turn on Allow commands from Telegram in the app.";
const NO_AGENT = "That project has no agent ready. Pick one in the app.";

/** `shop: fix the empty cart`. Anything else, a command included, is not a task. */
export const parseStart = (text: string) => {
  const match = /^([^\n:/][^\n:]{0,79}):[ \t]*(\S[\s\S]*)$/.exec(text.trim());
  return match === null ? undefined : { name: match[1]!.trim(), prompt: match[2]! };
};

/**
 * The project's mode, never Full access: that becomes Auto. A mode the agent or an administrator
 * does not allow becomes asking for approval.
 */
export const startMode = (
  wanted: RuntimeMode,
  allowed: (mode: RuntimeMode) => boolean,
): RuntimeMode => {
  const mode = wanted === "full-access" ? "auto" : wanted;
  return allowed(mode) ? mode : "approval-required";
};

const confirmation = (project: string, plan: StartPlan, prompt: string, old: boolean) =>
  [
    old ? "Your message is more than 5 minutes old. Start this task?" : "Start this task?",
    `Project: ${oneLine(project)}`,
    `Agent: ${oneLine(plan.agent)} · ${oneLine(plan.model)}`,
    `Mode: ${RUNTIME_MODE_LABELS[plan.mode]}`,
    plan.inFolder ? "Where: the project folder" : "Where: a new worktree",
    "",
    plain(prompt),
  ].join("\n");

export const make = (
  world: TelegramWorld["Service"],
  store: Effect.Success<typeof TelegramStore.makeStore>,
) => {
  const ago = (duration: Duration.Duration) =>
    Effect.map(DateTime.now, (now) => DateTime.formatIso(DateTime.subtractDuration(now, duration)));

  const allowedProjects = Effect.gen(function* () {
    const { allowedProjectIds } = yield* store.settings;
    return (yield* world.projects).filter((project) =>
      allowedProjectIds.some((id) => id === project.id),
    );
  });

  /** What to reply to `name: prompt`, with a saved start to confirm when there is one. */
  const propose = Effect.fn("TelegramStarts.propose")(function* (input: {
    readonly startId: string;
    readonly name: string;
    readonly prompt: string;
    readonly old: boolean;
  }) {
    const projects = yield* allowedProjects;
    const wanted = input.name.toLowerCase();
    const [project, second] = projects.filter(
      (candidate) => candidate.title.trim().toLowerCase() === wanted,
    );
    // One answer for unknown, ambiguous and not allowed, so it never says which projects exist.
    if (project === undefined || second !== undefined) {
      const names = [...new Set(projects.map((candidate) => oneLine(candidate.title)))];
      return {
        text:
          names.length === 0
            ? "No project to start in by that name. Allow one in the app, under Settings → Telegram."
            : `No project to start in by that name. Allowed: ${names.slice(0, NAMES_LISTED).join(", ")}`,
      };
    }
    const settings = yield* store.settings;
    if (!settings.allowCommands) return { text: OFF };
    const plan = yield* world.plan(project.id);
    if (plan === undefined) return { text: NO_AGENT };
    yield* store.addStart({
      startId: input.startId,
      threadId: yield* world.newThreadId(project.id),
      projectId: project.id,
      prompt: input.prompt,
      runtimeMode: plan.mode,
      modelSelection: plan.modelSelection,
      now: DateTime.formatIso(yield* DateTime.now),
      unconfirmedBefore: yield* ago(CONFIRM_LASTS),
      startedBefore: yield* ago(STARTS_KEPT),
    });
    return {
      text: confirmation(project.title, plan, input.prompt, input.old),
      startId: input.startId,
      canPlan: plan.canPlan,
      canSave: (yield* world.notesFolder(project.id)) !== undefined,
    };
  });

  /**
   * The tap on Start now. Everything is checked again. `done` ends the buttons. A repeat, after a
   * crash for one, finds the thread and starts no second one.
   */
  const confirm = Effect.fn("TelegramStarts.confirm")(function* (
    startId: string,
    interactionMode: "default" | "plan",
  ) {
    const refuse = (text: string, done = true) => ({ text, started: false, done });
    const start = yield* store.start(startId);
    if (start === undefined || start.createdAt < (yield* ago(CONFIRM_LASTS))) return refuse(GONE);
    const project = (yield* allowedProjects).find((candidate) => candidate.id === start.projectId);
    // Once the thread is there, a repeat only finishes what was already allowed.
    if ((yield* world.thread(start.threadId)) === undefined) {
      if (project === undefined) {
        return refuse("That project is no longer allowed from Telegram. Nothing started.");
      }
      if (!(yield* store.settings).allowCommands) return refuse(OFF);
      if (yield* world.stopped) return refuse("Everything is stopped. Nothing started.", false);
      const plan = yield* world.plan(start.projectId, start.modelSelection);
      if (plan === undefined) return refuse(NO_AGENT);
      if (interactionMode === "plan" && !plan.canPlan) {
        return refuse("This agent can no longer plan first. Send the message again.");
      }
      if (plan.mode !== start.runtimeMode) {
        return refuse("The mode changed since you were asked. Send the message again.");
      }
      if ((yield* store.startsSince(yield* ago(Duration.hours(1)), startId)) >= STARTS_PER_HOUR) {
        return refuse(`${STARTS_PER_HOUR} new tasks an hour at most. Tap again later.`, false);
      }
    }
    // Counted before it runs, so a crash cannot start one the limit does not see.
    yield* store.claimStart(startId, DateTime.formatIso(yield* DateTime.now));
    const failure = yield* world
      .startTask({
        commandId: `telegram:start:${startId}`,
        threadId: start.threadId,
        projectId: start.projectId,
        prompt: start.prompt,
        runtimeMode: start.runtimeMode,
        interactionMode,
        modelSelection: start.modelSelection,
      })
      .pipe(
        Effect.as(undefined),
        Effect.catchTags({ TelegramError: (error) => Effect.succeed(error.message) }),
      );
    if (failure !== undefined) {
      yield* store.releaseStart(startId);
      return refuse(`${failure} Send the message again.`);
    }
    const name = project === undefined ? "" : ` in ${oneLine(project.title)}`;
    const verb = interactionMode === "plan" ? "Planning" : "Started";
    return { text: `${verb}${name}.`, started: true, done: true };
  });

  /** The tap on Tonight: the text becomes a note to approve in the app. Nothing starts. */
  const tonight = Effect.fn("TelegramStarts.tonight")(function* (startId: string) {
    const answer = (text: string) => ({ text, started: false, done: true });
    const start = yield* store.start(startId);
    if (
      start === undefined ||
      start.createdAt < (yield* ago(CONFIRM_LASTS)) ||
      (yield* world.thread(start.threadId)) !== undefined
    ) {
      return answer(GONE);
    }
    if (!(yield* allowedProjects).some((project) => project.id === start.projectId)) {
      return answer("That project is no longer allowed from Telegram. Nothing was saved.");
    }
    if (!(yield* store.settings).allowCommands) return answer(OFF);
    const folder = yield* world.notesFolder(start.projectId);
    if (folder === undefined) {
      return answer("The night's settings no longer name a folder for notes. Nothing was saved.");
    }
    // As it was shown, so nothing hidden reaches the folder.
    const text = plain(start.prompt);
    if (removeSecrets(text) !== text) {
      return answer("That text holds something like a key, so it was not saved.");
    }
    return yield* world
      .saveNote({ projectId: start.projectId, folder, text })
      .pipe(
        Effect.andThen(store.cancelStart(startId)),
        Effect.as(answer("Saved for tonight. Run the evening checklist in the app to approve it.")),
        Effect.catchTags({ TelegramError: (error) => Effect.succeed(answer(error.message)) }),
      );
  });

  const cancel = Effect.fn("TelegramStarts.cancel")(function* (startId: string) {
    const cancelled = yield* store.cancelStart(startId);
    return { text: cancelled ? "Cancelled. Nothing started." : GONE, started: false, done: true };
  });

  return { propose, confirm, tonight, cancel };
};
