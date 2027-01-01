// What the phone may do to a thread, and what it is told. Everything is checked when it happens,
// not when the button was sent. Unlike `/stop`, none of it is always allowed.
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { oneLine, plain } from "./alertContent.ts";
import type * as TelegramStore from "./TelegramStore.ts";
import {
  type PullRequestTarget,
  type TelegramThreadWorld,
  type ThreadState,
} from "./TelegramThreadWorld.ts";
import type { TelegramWorld } from "./TelegramWorld.ts";

const IN_APP = "That thread has Full access. Answer this in the app.";

/** What a button of a thread message carries, saved on the server. */
const Payload = Schema.fromJsonString(
  Schema.Struct({
    threadId: Schema.String,
    text: Schema.optionalKey(Schema.String),
    planId: Schema.optionalKey(Schema.String),
    target: Schema.optionalKey(
      Schema.Struct({
        repository: Schema.String,
        branch: Schema.String,
        base: Schema.String,
        title: Schema.String,
        head: Schema.String,
        commits: Schema.Number,
      }),
    ),
  }),
);
const decodePayload = Schema.decodeUnknownOption(Payload);
const encodePayload = Schema.encodeSync(Payload);

export const THREAD_LABELS = {
  "thread-stop": "Stop the agent",
  "thread-resume": "Resume",
  "thread-retry": "Try again",
  "thread-pr": "Open pull request",
  "thread-open": "Open",
  "thread-send": "Send",
  "thread-implement": "Implement",
  "thread-drop": "Cancel",
} as const;
export type ThreadAction = keyof typeof THREAD_LABELS;

export interface ThreadButton {
  readonly text: string;
  readonly action: string;
  readonly value: string;
}

export interface ThreadReply {
  readonly text: string;
  readonly buttons?: ReadonlyArray<ThreadButton> | undefined;
}

export const threadButton = (action: ThreadAction, payload: typeof Payload.Type): ThreadButton => ({
  text: THREAD_LABELS[action],
  action,
  value: encodePayload(payload),
});

const pullRequestQuestion = (target: PullRequestTarget, uncommitted: boolean) =>
  [
    "Open this pull request? It is published on the host.",
    `Repository: ${target.repository}`,
    `Branch: ${target.branch}`,
    `Into: ${target.base}`,
    `Title: ${target.title}`,
    `Commits: ${target.commits}, up to ${target.head.slice(0, 10)}`,
    ...(uncommitted ? ["Uncommitted changes are not included."] : []),
  ].join("\n");

export const make = (
  world: TelegramWorld["Service"],
  threads: TelegramThreadWorld["Service"],
  store: Effect.Success<typeof TelegramStore.makeStore>,
) => {
  /** The thread, or why the phone may not touch it. */
  const check = Effect.fnUntraced(function* (threadId: string, stopping: boolean) {
    const state = yield* threads.state(threadId);
    if (state === undefined) return "That thread is gone.";
    const settings = yield* store.settings;
    if (!settings.allowedProjectIds.some((id) => id === state.projectId)) {
      return "That project is no longer allowed from Telegram.";
    }
    if (!settings.allowCommands) {
      return "Requests from Telegram are off. Turn them on in the app.";
    }
    // Stopping only ever narrows what runs.
    if (stopping) return state;
    if (state.fullAccess) return IN_APP;
    if (yield* world.stopped) return "Everything is stopped. Release it in the app.";
    return state;
  });

  const named = (state: ThreadState) =>
    Effect.map(world.projects, (projects) => {
      const project = projects.find((candidate) => candidate.id === state.projectId);
      return `${oneLine(project?.title ?? "")} · ${oneLine(state.title)}`;
    });

  /** The buttons of a message about this thread, as it is now. */
  const buttons = Effect.fnUntraced(function* (threadId: string) {
    const state = yield* threads.state(threadId);
    if (state === undefined || !(yield* store.settings).allowCommands) return [];
    const offered: Array<ThreadButton> = [];
    if (state.running) {
      const stop = threadButton("thread-stop", { threadId });
      // Stopping the thread of a night's task leaves that task, and the night goes on.
      offered.push(state.nightTask ? { ...stop, text: "Skip this task" } : stop);
    }
    // Beside an open request, anything else reads as an answer to it.
    if (state.fullAccess || state.waiting) return offered;
    if (state.paused) offered.push(threadButton("thread-resume", { threadId }));
    if (state.failed) offered.push(threadButton("thread-retry", { threadId }));
    if (yield* threads.hasChanges(threadId)) {
      offered.push(threadButton("thread-pr", { threadId }));
    }
    return offered;
  });

  /** A reply to a message about a thread. An old one is shown back before it goes. */
  const instruct = Effect.fnUntraced(function* (input: {
    readonly threadId: string;
    readonly text: string;
    readonly commandId: string;
    readonly old: boolean;
  }) {
    const state = yield* check(input.threadId, false);
    if (typeof state === "string") return { text: state };
    if (input.old) {
      const payload = { threadId: input.threadId, text: input.text };
      return {
        text: `Your message is more than 5 minutes old. Send it to ${yield* named(state)}?\n\n${plain(input.text)}`,
        buttons: [threadButton("thread-send", payload), threadButton("thread-drop", payload)],
      };
    }
    yield* threads.instruct(input);
    return { text: state.waiting ? "Queued behind what waits in the app." : "Sent." };
  });

  /** A tap on a thread button. */
  const tap = Effect.fnUntraced(function* (action: ThreadAction, value: string, commandId: string) {
    const payload = decodePayload(value);
    if (payload._tag === "None") return { text: "This button no longer works." };
    const { threadId, text, planId, target } = payload.value;
    if (action === "thread-drop") return { text: "Cancelled." };
    const state = yield* check(threadId, action === "thread-stop");
    if (typeof state === "string") return { text: state };
    const command = { commandId, threadId };
    const reply: ThreadReply = yield* Effect.gen(function* () {
      switch (action) {
        case "thread-stop":
          if (!(yield* threads.stop(command))) return { text: "Nothing was running." };
          return { text: state.nightTask ? "Skipped." : "Stopped." };
        case "thread-resume":
          return {
            text: (yield* threads.resume(command)) ? "Resumed." : "There is nothing to resume.",
          };
        case "thread-retry":
          if (!state.failed) return { text: "There is nothing to try again." };
          yield* threads.instruct({ ...command, text: "Try that again." });
          return { text: "Trying again." };
        case "thread-send":
          if (text === undefined) return { text: "This button no longer works." };
          yield* threads.instruct({ ...command, text });
          return { text: "Sent." };
        case "thread-implement":
          if (planId === undefined) return { text: "This button no longer works." };
          yield* threads.implement({ ...command, planId });
          return { text: "Implementing the plan." };
        case "thread-pr": {
          const preview = yield* threads.pullRequest(threadId);
          if (preview.type === "refused") return { text: preview.reason };
          if (preview.type === "open") return { text: `Already open: ${preview.url}` };
          const confirm = { threadId, target: preview.target };
          return {
            text: pullRequestQuestion(preview.target, preview.uncommitted),
            buttons: [
              threadButton("thread-open", confirm),
              threadButton("thread-drop", { threadId }),
            ],
          };
        }
        case "thread-open": {
          if (target === undefined) return { text: "This button no longer works." };
          const { url } = yield* threads.openPullRequest(threadId, target);
          return { text: url === undefined ? "The pull request is open." : `Open: ${url}` };
        }
      }
    }).pipe(
      Effect.catchTags({
        TelegramError: (error) => Effect.succeed<ThreadReply>({ text: error.message }),
      }),
    );
    return reply;
  });

  return { buttons, instruct, tap };
};
