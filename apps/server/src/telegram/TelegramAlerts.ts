// Decides what to tell the phone, and answers what the phone says. Each look starts from the
// database, so a restart, a reconnect or the end of quiet hours loses and repeats nothing.
import type { MilestoneEvent } from "@dume/contracts/milestones";
import type { TelegramError, TelegramSettings } from "@dume/contracts/telegram";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlError from "effect/sql/SqlError";

import {
  type AlertRequest,
  isQuiet,
  oneLine,
  plain,
  renderMorning,
  renderRequest,
  replyAnswer,
  renderWorkflow,
  requestFingerprint,
  tickedAnswer,
  type WorkflowAsk,
  workflowFingerprint,
} from "./alertContent.ts";
import type * as TelegramStore from "./TelegramStore.ts";
import { pickShots, PROOF_LABEL } from "./TelegramProof.ts";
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
  /** Without `tapped`, the message's buttons go. */
  readonly edit: (
    messageId: number,
    text: string,
    /** What the buttons this alert already has should read now. */
    tapped?: { readonly alertKey: string; readonly buttons: AlertMessage["buttons"] },
  ) => Effect.Effect<void>;
}

/** What a tap or a reply asks for, on the alert it was made on. */
export interface AlertAnswer {
  readonly alertKey: string;
  readonly action: "accept" | "decline" | "option" | "toggle" | "done" | "skip" | "send-reply";
  readonly value: string | undefined;
  /** The same for a repeat of the same tap or reply, so it counts once. */
  readonly commandId: string;
}

const ANSWERED: Record<AlertAnswer["action"], string> = {
  accept: "Allowed once from Telegram.",
  decline: "Denied from Telegram.",
  option: "Answered from Telegram.",
  toggle: "Answered from Telegram.",
  done: "Answered from Telegram.",
  skip: "Skipped from Telegram.",
  "send-reply": "Answered from Telegram.",
};
const GONE = "That was already answered.";
const IN_APP = "Answer this in the app.";
const NOT_ALLOWED = "That project is no longer allowed from Telegram.";

/** One alert for each part of a question, so each is sent, kept and answered like any other. */
const partKey = (requestId: string, part: number) =>
  part === 0 ? `request:${requestId}` : `request:${requestId}:${part + 1}`;
const workflowKey = (ask: WorkflowAsk) => `workflow:${ask.runId}:${ask.name}`;

/** An answer to a part. Null for one that was skipped. */
const PartAnswer = Schema.fromJsonString(
  Schema.NullOr(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
);
type PartAnswer = typeof PartAnswer.Type;
const encodePart = Schema.encodeSync(PartAnswer);
const decodePart = Schema.decodeUnknownOption(PartAnswer);
const isGiven = (alert: TelegramStore.TelegramAlertRow | undefined) =>
  alert !== undefined && alert.open === 0 && alert.answerJson !== null;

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

  const requestCandidate = Effect.fnUntraced(function* (
    settings: TelegramSettings,
    requestId: string,
    request: AlertRequest,
    part: number,
  ) {
    const rendered = renderRequest(request, settings.allowCommands, part);
    const answerable = rendered.replyable || rendered.buttons.length > 0;
    return {
      key: partKey(requestId, part),
      threadId: request.threadId,
      message: {
        text: rendered.text,
        buttons: [...rendered.buttons, ...(yield* threads.buttons(request.threadId))],
      },
      // Only a message that can be answered from here is followed up.
      ...(answerable ? { requestId, fingerprint: requestFingerprint(request) } : {}),
    } satisfies Candidate;
  });

  const requestCandidates = Effect.fnUntraced(function* (
    settings: TelegramSettings,
    projectIds: ReadonlyArray<string>,
  ) {
    const candidates: Array<Candidate> = [];
    for (const open of yield* world.openRequests(projectIds)) {
      // The first part nobody was asked yet, once all before it are answered.
      let part = 0;
      let alert = yield* store.alert(partKey(open.requestId, part));
      while (isGiven(alert)) alert = yield* store.alert(partKey(open.requestId, (part += 1)));
      if (alert !== undefined) continue;
      const request = yield* world.request(open.threadId, open.requestId);
      if (request === undefined || !request.pending) continue;
      if (part > 0 && part >= (request.questions?.length ?? 0)) continue;
      candidates.push(yield* requestCandidate(settings, open.requestId, request, part));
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
    const report = yield* world.nightReport();
    if (report === null || report.runId !== newest.runId) return [];
    const project = [...projects.values()].find((entry) => entry.root === report.projectPath);
    if (project === undefined) return [];
    const name = oneLine(project.title);
    const candidate = (
      key: string,
      text: string,
      more?: Partial<AlertMessage>,
    ): ReadonlyArray<Candidate> => [{ key, message: { text, ...more } }];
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
        return candidate(morningKey, renderMorning(report, project.title, quota), {
          silent: settings.alertLevel === "balanced",
          buttons:
            settings.screenshots === true && pickShots(report).shots.length > 0
              ? [{ text: PROOF_LABEL, action: "night-proof", value: report.runId }]
              : [],
        });
      }
      default:
        return [];
    }
  });

  /** A workflow's question as it is sent, or undefined when its project is not one of `allowed`. */
  const aboutWorkflow = Effect.fnUntraced(function* (
    asked: WorkflowAsk,
    allowed: ReadonlyMap<string, AlertProject>,
  ) {
    const thread = yield* world.thread(asked.threadId);
    const project = thread === undefined ? undefined : allowed.get(thread.projectId);
    if (thread === undefined || project === undefined) return undefined;
    const state = yield* threadWorld.state(asked.threadId);
    return renderWorkflow(
      asked,
      `${oneLine(project.title)} · ${oneLine(thread.title)}`,
      (yield* store.settings).allowCommands && state?.fullAccess === false,
    );
  });

  const workflowCandidates = Effect.fnUntraced(function* (
    projects: ReadonlyMap<string, AlertProject>,
  ) {
    const candidates: Array<Candidate> = [];
    for (const question of yield* world.workflowQuestions) {
      // The night's Start is told from its report, which knows the project.
      if (question.name.startsWith("start-")) continue;
      const key = workflowKey(question);
      if ((yield* store.alert(key)) !== undefined) continue;
      const rendered = yield* aboutWorkflow(question, projects);
      if (rendered === undefined) continue;
      candidates.push({
        key,
        message: {
          text: rendered.text,
          buttons: rendered.choices.map((value, index) => ({
            text: `${index + 1}. ${oneLine(value, 60)}`,
            action: "option",
            value,
          })),
        },
        // No thread: a reply to this is not an instruction to one.
        ...(rendered.choices.length === 0
          ? {}
          : { requestId: key, fingerprint: workflowFingerprint(question) }),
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

  /** The question of a workflow an alert is about, while this asking of it is open. */
  const openWorkflow = (alert: TelegramStore.TelegramAlertRow) =>
    Effect.map(world.workflowQuestions, (questions) =>
      questions.find(
        (asked) =>
          workflowKey(asked) === alert.key && workflowFingerprint(asked) === alert.fingerprint,
      ),
    );

  /** Ends the buttons of requests answered or gone somewhere else. */
  const settle = Effect.gen(function* () {
    for (const alert of yield* store.openAlerts) {
      if (alert.requestId === null || alert.messageId === null) continue;
      const pending =
        alert.threadId === null
          ? (yield* openWorkflow(alert)) !== undefined
          : (yield* world.request(alert.threadId, alert.requestId))?.pending;
      if (pending === true) continue;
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

  /** Says on the message how it ended. Closed here, so the next look does not call it answered elsewhere. */
  const close = Effect.fnUntraced(function* (
    alert: TelegramStore.TelegramAlertRow,
    action: AlertAnswer["action"],
  ) {
    yield* store.closeAlert(alert.key);
    yield* store.endAlertButtons(alert.key);
    if (alert.messageId !== null) {
      yield* transport.edit(alert.messageId, `${alert.body}\n\n${ANSWERED[action]}`);
    }
    return ANSWERED[action];
  });

  const answerWorkflow = Effect.fnUntraced(function* (
    alert: TelegramStore.TelegramAlertRow,
    input: AlertAnswer,
  ) {
    const asked = yield* openWorkflow(alert);
    if (alert.open === 0 || asked === undefined) return GONE;
    const rendered = yield* aboutWorkflow(asked, yield* allowedProjects(yield* store.settings));
    if (rendered === undefined) return NOT_ALLOWED;
    const choice = input.action === "option" ? input.value : undefined;
    if (choice === undefined || !rendered.choices.includes(choice)) return IN_APP;
    yield* world.answerWorkflow({ runId: asked.runId, name: asked.name, choice });
    return yield* close(alert, input.action);
  });

  /** Keeps the answer to a part, or sends all of them with the last. */
  const answerPart = Effect.fnUntraced(function* (
    alert: TelegramStore.TelegramAlertRow,
    requestId: string,
    request: AlertRequest,
    input: AlertAnswer,
  ) {
    const settings = yield* store.settings;
    const questions = request.questions ?? [];
    const part = questions.findIndex((_, index) => partKey(requestId, index) === alert.key);
    const question = questions[part];
    if (question === undefined) return IN_APP;
    const saved = Option.getOrNull(decodePart(alert.answerJson));
    const ticked = Array.isArray(saved) ? saved : [];
    const rendered = renderRequest(request, settings.allowCommands, part);
    const offered = rendered.buttons.some(
      (button) => button.action === input.action && button.value === input.value,
    );
    if (input.action === "send-reply" ? !rendered.replyable : !offered) return IN_APP;

    let given: PartAnswer;
    switch (input.action) {
      case "toggle": {
        const value = input.value!;
        const next = ticked.includes(value)
          ? ticked.filter((other) => other !== value)
          : [...ticked, value];
        yield* store.savePart(alert.key, encodePart(next), true);
        if (alert.messageId !== null) {
          const { buttons } = renderRequest(request, settings.allowCommands, part, next);
          yield* transport.edit(alert.messageId, alert.body, {
            alertKey: alert.key,
            buttons: [...buttons, ...(yield* threads.buttons(request.threadId))],
          });
        }
        return next.includes(value) ? "Chosen. Press Done to send." : "No longer chosen.";
      }
      case "done": {
        const answer = tickedAnswer(question, ticked);
        if (answer.problem !== undefined) return answer.problem;
        given = answer.chosen;
        break;
      }
      case "skip":
        // As the app does: text left out is empty, a choice left out is not sent.
        given = question.options.length === 0 ? "" : null;
        break;
      case "send-reply":
        if (input.value === undefined) return IN_APP;
        given = replyAnswer(input.value);
        break;
      default:
        given = input.value ?? null;
    }

    if (part < questions.length - 1) {
      yield* store.savePart(alert.key, encodePart(given), false);
      const said = yield* close(alert, input.action);
      yield* send([yield* requestCandidate(settings, requestId, request, part + 1)]);
      return said;
    }
    const answers: Record<string, string | ReadonlyArray<string>> = {};
    for (const [index, { id }] of questions.entries()) {
      const earlier = index === part ? undefined : yield* store.alert(partKey(requestId, index));
      if (index !== part && !isGiven(earlier)) return IN_APP;
      const answer =
        earlier === undefined ? given : Option.getOrNull(decodePart(earlier.answerJson));
      if (answer !== null) answers[id] = answer;
    }
    yield* world.respond({
      threadId: request.threadId,
      requestId,
      commandId: input.commandId,
      answers,
    });
    return yield* close(alert, input.action);
  });

  /**
   * Answers the request an alert is about, if it is still open and still what was shown. Returns
   * what to tell the sender.
   */
  const answer: (input: AlertAnswer) => Effect.Effect<string, TelegramError | SqlError.SqlError> =
    Effect.fn("TelegramAlerts.answer")(function* (input: AlertAnswer) {
      const alert = yield* store.alert(input.alertKey);
      if (alert === undefined || alert.requestId === null) return IN_APP;
      if (alert.threadId === null) return yield* answerWorkflow(alert, input);
      const request = yield* world.request(alert.threadId, alert.requestId);
      if (alert.open === 0 || request === undefined || !request.pending) return GONE;
      const settings = yield* store.settings;
      if (!settings.allowedProjectIds.some((id) => id === request.projectId)) return NOT_ALLOWED;
      if (request.fullAccess) return `That thread has Full access. ${IN_APP}`;
      if (requestFingerprint(request) !== alert.fingerprint) {
        return `The request has changed. ${IN_APP}`;
      }
      if (request.kind === "question") {
        return yield* answerPart(alert, alert.requestId, request, input);
      }
      if (input.action === "accept" && !settings.allowCommands) {
        return "Requests from Telegram are off. You can still press Deny.";
      }
      const offered = renderRequest(request, settings.allowCommands).buttons.some(
        (button) => button.action === input.action,
      );
      if (!offered || (input.action !== "accept" && input.action !== "decline")) return IN_APP;
      yield* world.respond({
        threadId: alert.threadId,
        requestId: alert.requestId,
        commandId: input.commandId,
        decision: input.action,
      });
      return yield* close(alert, input.action);
    });

  return { look: look(), noteMilestone, answer };
};
