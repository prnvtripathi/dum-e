// Decides what to tell the phone, and answers what the phone says. Each look starts from the
// database, so a restart, a reconnect or the end of quiet hours loses and repeats nothing.
import type { MilestoneEvent } from "@dume/contracts/milestones";
import type { TelegramError, TelegramSettings } from "@dume/contracts/telegram";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import {
  isQuiet,
  oneLine,
  plain,
  renderMorning,
  renderRequest,
  replyAnswer,
  requestFingerprint,
} from "./alertContent.ts";
import type * as TelegramStore from "./TelegramStore.ts";
import * as TelegramThreads from "./TelegramThreads.ts";
import type { ReadyPlan, TelegramThreadWorld } from "./TelegramThreadWorld.ts";
import type { AlertProject, TelegramWorld } from "./TelegramWorld.ts";

const KEEP_ROWS = Duration.days(30);
const LOW_QUOTA_PERCENT = 90;
const FINISHED_LISTED = 20;

export interface AlertMessage {
  readonly text: string;
  readonly silent?: boolean | undefined;
  readonly buttons?: ReadonlyArray<{
    readonly text: string;
    readonly action: string;
    readonly value?: string | undefined;
  }>;
}

export interface AlertTransport {
  /** Queues a message about these alerts, which are already claimed. */
  readonly deliver: (message: AlertMessage, keys: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly edit: (messageId: number, text: string) => Effect.Effect<void>;
}

/** What a tap or a reply asks for, on the alert it was made on. */
export interface AlertAnswer {
  readonly alertKey: string;
  readonly action: "accept" | "decline" | "option" | "send-reply";
  readonly value: string | undefined;
  /** The same for a repeat of the same tap or reply, so it counts once. */
  readonly commandId: string;
}

const ANSWERED: Record<AlertAnswer["action"], string> = {
  accept: "Allowed once from Telegram.",
  decline: "Denied from Telegram.",
  option: "Answered from Telegram.",
  "send-reply": "Answered from Telegram.",
};
const GONE = "That was already answered.";
const IN_APP = "Answer this in the app.";

interface Candidate {
  readonly key: string;
  readonly message: AlertMessage;
  readonly threadId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly fingerprint?: string | undefined;
}

export const make = (
  world: TelegramWorld["Service"],
  threadWorld: TelegramThreadWorld["Service"],
  threads: ReturnType<typeof TelegramThreads.make>,
  store: Effect.Success<typeof TelegramStore.makeStore>,
  transport: AlertTransport,
) => {
  /** Finished turns since the last look. Only news, so never kept. */
  let finished: Array<Extract<MilestoneEvent, { type: "thread.run_settled" }>> = [];

  const allowedProjects = (settings: TelegramSettings) =>
    Effect.map(
      world.projects,
      (projects) =>
        new Map<string, AlertProject>(
          projects.flatMap((project) =>
            settings.allowedProjectIds.some((id) => id === project.id)
              ? [[project.id, project] as const]
              : [],
          ),
        ),
    );

  const claim = Effect.fnUntraced(function* (candidate: Candidate, body: string) {
    if ((yield* store.alert(candidate.key)) !== undefined) return false;
    const now = yield* DateTime.now;
    yield* store.claimAlert({
      key: candidate.key,
      threadId: candidate.threadId,
      requestId: candidate.requestId,
      fingerprint: candidate.fingerprint,
      body,
      now: DateTime.formatIso(now),
      olderThan: DateTime.formatIso(DateTime.subtractDuration(now, KEEP_ROWS)),
    });
    return true;
  });

  /** Sends what was not sent yet. Messages with nothing to press are joined into one. */
  const send = Effect.fnUntraced(function* (candidates: ReadonlyArray<Candidate>) {
    const joined: Array<{ key: string; text: string }> = [];
    let silent = true;
    for (const candidate of candidates) {
      // A message about one thread goes alone, so a reply to it says which.
      const alone =
        candidate.threadId !== undefined || (candidate.message.buttons?.length ?? 0) > 0;
      if (!(yield* claim(candidate, candidate.message.text))) continue;
      if (alone) {
        yield* transport.deliver(candidate.message, [candidate.key]);
      } else {
        joined.push({ key: candidate.key, text: candidate.message.text });
        silent &&= candidate.message.silent === true;
      }
    }
    if (joined.length > 0) {
      yield* transport.deliver(
        { text: joined.map((entry) => entry.text).join("\n\n"), silent },
        joined.map((entry) => entry.key),
      );
    }
  });

  const requestCandidates = Effect.fnUntraced(function* (
    settings: TelegramSettings,
    projectIds: ReadonlyArray<string>,
  ) {
    const candidates: Array<Candidate> = [];
    for (const open of yield* world.openRequests(projectIds)) {
      const key = `request:${open.requestId}`;
      if ((yield* store.alert(key)) !== undefined) continue;
      const request = yield* world.request(open.threadId, open.requestId);
      if (request === undefined || !request.pending) continue;
      const rendered = renderRequest(request, settings.allowCommands);
      const answerable = rendered.replyable || rendered.buttons.length > 0;
      candidates.push({
        key,
        threadId: open.threadId,
        message: {
          text: rendered.text,
          buttons: [...rendered.buttons, ...(yield* threads.buttons(open.threadId))],
        },
        // Only a message that can be answered from here is followed up.
        ...(answerable
          ? { requestId: open.requestId, fingerprint: requestFingerprint(request) }
          : {}),
      });
    }
    return candidates;
  });

  const nightCandidates = Effect.fnUntraced(function* (
    settings: TelegramSettings,
    projects: ReadonlyMap<string, AlertProject>,
  ) {
    const newest = yield* world.newestNight;
    if (newest === undefined || newest.status === "cancelled") return [];
    const morningKey = `night:${newest.runId}:morning`;
    const stoppedKey = `night:${newest.runId}:stopped`;
    if (newest.ended) {
      const done =
        newest.status === "stopped"
          ? stoppedKey
          : settings.alertLevel === "stuck"
            ? null
            : morningKey;
      if (done === null || (yield* store.alert(done)) !== undefined) return [];
    }
    const report = yield* world.nightReport;
    if (report === null || report.runId !== newest.runId) return [];
    const project = [...projects.values()].find((entry) => entry.root === report.projectPath);
    if (project === undefined) return [];
    const name = oneLine(project.title);
    const candidate = (key: string, text: string, silent = false): ReadonlyArray<Candidate> => [
      { key, message: { text, silent } },
    ];
    switch (report.state) {
      case "waiting_for_start":
        return candidate(
          `night:${report.runId}:start`,
          `${name}\nA night is ready. Waiting for Start in the app.`,
        );
      case "paused":
      case "stopped": {
        const reason = report.reason ?? report.needsDecision.find((d) => d.kind === "paused")?.text;
        return candidate(
          report.state === "paused" ? `night:${report.runId}:paused` : stoppedKey,
          [
            `${name}\nThe night stopped early. Open the app to see why.`,
            ...(reason === undefined ? [] : ["From the agent:", plain(reason)]),
          ].join("\n"),
        );
      }
      case "finished":
      case "ended": {
        if (settings.alertLevel === "stuck") return [];
        const quota = (yield* world.quota)
          .filter((window) => window.usedPercent >= LOW_QUOTA_PERCENT)
          .map((window) => window.line);
        return candidate(
          morningKey,
          renderMorning(report, project.title, quota),
          settings.alertLevel === "balanced",
        );
      }
      default:
        return [];
    }
  });

  const workflowCandidates = Effect.fnUntraced(function* (
    projects: ReadonlyMap<string, AlertProject>,
  ) {
    const candidates: Array<Candidate> = [];
    for (const question of yield* world.workflowQuestions) {
      // The night's Start is told from its report, which knows the project.
      if (question.name.startsWith("start-")) continue;
      const thread = yield* world.thread(question.threadId);
      const project = thread === undefined ? undefined : projects.get(thread.projectId);
      if (thread === undefined || project === undefined) continue;
      candidates.push({
        key: `workflow:${question.runId}:${question.name}`,
        message: {
          text: `${oneLine(project.title)} · ${oneLine(thread.title)}\nA workflow waits for an answer. ${IN_APP}`,
        },
      });
    }
    return candidates;
  });

  /** A message about one thread, with what can be done to it now. */
  const aboutThread = Effect.fnUntraced(function* (key: string, threadId: string, text: string) {
    return {
      key,
      threadId,
      message: { text, buttons: yield* threads.buttons(threadId) },
    } satisfies Candidate;
  });

  /** Plans of tasks started from here, which wait to be built. */
  const planCandidates = Effect.fnUntraced(function* (
    projects: ReadonlyMap<string, AlertProject>,
    plans: ReadonlyArray<ReadyPlan>,
  ) {
    const candidates: Array<Candidate> = [];
    for (const plan of plans) {
      const key = `plan:${plan.planId}`;
      if ((yield* store.alert(key)) !== undefined) continue;
      const thread = yield* world.thread(plan.threadId);
      const project = thread === undefined ? undefined : projects.get(thread.projectId);
      if (thread === undefined || project === undefined) continue;
      const about = yield* aboutThread(
        key,
        plan.threadId,
        [
          `The plan is ready: ${oneLine(project.title)} · ${oneLine(thread.title)}`,
          "Reply to this message to ask for changes.",
          "From the agent:",
          plain(plan.markdown),
        ].join("\n"),
      );
      const implement = (yield* store.settings).allowCommands
        ? [
            TelegramThreads.threadButton("thread-implement", {
              threadId: plan.threadId,
              planId: plan.planId,
            }),
          ]
        : [];
      candidates.push({
        ...about,
        message: { text: about.message.text, buttons: [...implement, ...about.message.buttons] },
      });
    }
    return candidates;
  });

  /** The end or pause of a task started from Telegram, kept until the phone has it. */
  const startCandidates = Effect.fnUntraced(function* (
    settings: TelegramSettings,
    projects: ReadonlyMap<string, AlertProject>,
    planned: ReadonlySet<string>,
  ) {
    const candidates: Array<Candidate> = [];
    for (const start of yield* store.untoldStarts) {
      const key = `start:${start.startId}`;
      const alert = yield* store.alert(key);
      if (alert !== undefined) {
        // Still on its way until Telegram gave it a number.
        if (alert.messageId !== null) yield* store.toldStart(start.startId);
        continue;
      }
      // A plan that waits is the news; the task has not finished.
      if (planned.has(start.threadId)) continue;
      const project = projects.get(start.projectId);
      const thread = yield* world.thread(start.threadId);
      const named =
        project === undefined || thread === undefined
          ? undefined
          : `${oneLine(project.title)} · ${oneLine(thread.title)}`;
      if (named !== undefined && (yield* threadWorld.state(start.threadId))?.paused === true) {
        const paused = `paused:${start.startId}`;
        if ((yield* store.alert(paused)) === undefined) {
          candidates.push(
            yield* aboutThread(paused, start.threadId, `Your task is paused: ${named}`),
          );
        }
        continue;
      }
      const outcome = yield* world.outcome(start.threadId);
      if (outcome === undefined) continue;
      if (outcome === "ended" || settings.alertLevel === "stuck" || named === undefined) {
        yield* store.toldStart(start.startId);
        continue;
      }
      candidates.push(
        yield* aboutThread(
          key,
          start.threadId,
          `Your task ${outcome === "failed" ? "failed" : "finished"}: ${named}`,
        ),
      );
    }
    return candidates;
  });

  /** At "Everything": turns that ended and quota that runs low. */
  const newsCandidates = Effect.fnUntraced(function* (
    projects: ReadonlyMap<string, AlertProject>,
    ended: typeof finished,
  ) {
    const candidates: Array<Candidate> = [];
    for (const event of ended.slice(-FINISHED_LISTED)) {
      const project = event.projectId === null ? undefined : projects.get(event.projectId);
      const thread = event.threadId === null ? undefined : yield* world.thread(event.threadId);
      const threadId = event.threadId;
      if (project === undefined || thread === undefined || threadId === null) continue;
      // A task started from here is told once, as itself.
      if (yield* store.startUntold(threadId)) continue;
      const key = `run:${event.runId}`;
      if ((yield* store.alert(key)) !== undefined) continue;
      const paused = (yield* threadWorld.state(threadId))?.paused === true;
      // A turn that was only stopped is not news.
      if (event.outcome === "interrupted" && !paused) continue;
      const word = paused ? "Paused" : event.outcome === "failed" ? "Failed" : "Finished";
      candidates.push(
        yield* aboutThread(
          key,
          threadId,
          `${word}: ${oneLine(project.title)} · ${oneLine(thread.title)}`,
        ),
      );
    }
    for (const window of yield* world.quota) {
      if (window.usedPercent < LOW_QUOTA_PERCENT) continue;
      candidates.push({
        key: `quota:${window.key}`,
        message: { text: `Quota is running low.\n${window.line}` },
      });
    }
    return candidates;
  });

  /** Ends the buttons of requests answered or gone somewhere else. */
  const settle = Effect.gen(function* () {
    for (const alert of yield* store.openAlerts) {
      if (alert.threadId === null || alert.requestId === null || alert.messageId === null) continue;
      const request = yield* world.request(alert.threadId, alert.requestId);
      if (request?.pending === true) continue;
      yield* store.closeAlert(alert.key);
      yield* store.endAlertButtons(alert.key);
      yield* transport.edit(alert.messageId, `${alert.body}\n\nNo longer waiting.`);
    }
  });

  const noteMilestone = (event: MilestoneEvent) => {
    if (
      event.type === "thread.run_settled" &&
      !event.isSubagentChild &&
      event.workflowRunId === undefined &&
      (event.outcome === "completed" ||
        event.outcome === "failed" ||
        event.outcome === "interrupted")
    ) {
      finished.push(event);
      if (finished.length > FINISHED_LISTED) finished.shift();
    }
  };

  const look = Effect.fn("TelegramAlerts.look")(function* () {
    const settings = yield* store.settings;
    const ended = finished;
    finished = [];
    yield* settle;
    const projects = yield* allowedProjects(settings);
    if (projects.size === 0) return;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    // Held back, not dropped: what is still open is found again at the next look.
    if (isQuiet(settings.quietHours, now) || (yield* world.clientInUse)) return;
    yield* send(yield* requestCandidates(settings, [...projects.keys()]));
    yield* send(yield* nightCandidates(settings, projects));
    yield* send(yield* workflowCandidates(projects));
    const plans = yield* threadWorld.readyPlans(
      (yield* store.recentStarts).map((start) => start.threadId),
    );
    yield* send(yield* planCandidates(projects, plans));
    yield* send(
      yield* startCandidates(settings, projects, new Set(plans.map((plan) => plan.threadId))),
    );
    if (settings.alertLevel === "everything") yield* send(yield* newsCandidates(projects, ended));
  });

  /**
   * Answers the request an alert is about, if it is still open and still what was shown. Returns
   * what to tell the sender.
   */
  const answer: (input: AlertAnswer) => Effect.Effect<string, TelegramError> = Effect.fn(
    "TelegramAlerts.answer",
  )(function* (input: AlertAnswer) {
    const alert = yield* store.alert(input.alertKey).pipe(Effect.orDie);
    if (alert === undefined || alert.threadId === null || alert.requestId === null) return IN_APP;
    const request = yield* world.request(alert.threadId, alert.requestId);
    if (alert.open === 0 || request === undefined || !request.pending) return GONE;
    const settings = yield* store.settings.pipe(Effect.orDie);
    if (!settings.allowedProjectIds.some((id) => id === request.projectId)) {
      return "That project is no longer allowed from Telegram.";
    }
    if (request.fullAccess) return `That thread has Full access. ${IN_APP}`;
    if (requestFingerprint(request) !== alert.fingerprint) {
      return `The request has changed. ${IN_APP}`;
    }
    if (input.action === "accept" && !settings.allowCommands) {
      return "Requests from Telegram are off. You can still press Deny.";
    }
    const rendered = renderRequest(request, settings.allowCommands);
    const question = request.questions?.[0];
    let respond: { decision?: "accept" | "decline"; answers?: Record<string, string> };
    if (input.action === "send-reply") {
      if (!rendered.replyable || question === undefined || input.value === undefined) return IN_APP;
      respond = { answers: { [question.id]: replyAnswer(input.value) } };
    } else {
      const offered = rendered.buttons.some(
        (button) => button.action === input.action && button.value === input.value,
      );
      if (!offered) return IN_APP;
      if (input.action !== "option") {
        respond = { decision: input.action };
      } else if (question !== undefined && input.value !== undefined) {
        respond = { answers: { [question.id]: input.value } };
      } else {
        return IN_APP;
      }
    }
    yield* world.respond({
      threadId: alert.threadId,
      requestId: alert.requestId,
      commandId: input.commandId,
      ...respond,
    });
    // Closed here, so the next look does not call it answered elsewhere.
    yield* store.closeAlert(alert.key).pipe(Effect.orDie);
    yield* store.endAlertButtons(alert.key).pipe(Effect.orDie);
    if (alert.messageId !== null) {
      yield* transport.edit(alert.messageId, `${alert.body}\n\n${ANSWERED[input.action]}`);
    }
    return ANSWERED[input.action];
  });

  return { look: look(), noteMilestone, answer };
};
