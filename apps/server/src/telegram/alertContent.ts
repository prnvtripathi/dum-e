// What Telegram is sent and what may be answered from it. Pure, so the rules can be tested alone.
import type { NightReport } from "@dume/contracts/workflow";
import type { TelegramQuietHours } from "@dume/contracts/telegram";
import * as DateTime from "effect/DateTime";

import { removeSecrets, shorten } from "../decisionLog/redact.ts";

const MESSAGE_MAX = 3_500;
const SUBJECT_MAX = 3_000;
const ANSWER_MAX = 2_000;
const LABEL_MAX = 60;
const FILES_LISTED = 10;

// Anything that draws nothing, reorders text or passes for a space.
const HIDDEN =
  /(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|(?! )\p{Zs}/u;
const HIDDEN_ALL = new RegExp(HIDDEN.source, "gu");

/** Agent text without what could disguise it. Secrets are removed where it is sent. */
export const plain = (text: string) => text.replace(/(?! )\p{Zs}/gu, " ").replace(HIDDEN_ALL, "");
/** A name, on one line: a title must not be able to add lines that read as Dum-E's. */
export const oneLine = (text: string, max = 80) =>
  shorten(removeSecrets(plain(text).replace(/\s+/g, " ").trim()), max).text;

const pad = (value: number) => String(value).padStart(2, "0");

/** The wall clock of this machine. */
const local = (at: number | string) => DateTime.toDate(DateTime.makeUnsafe(at));

/** In this machine's own time. */
export const localTime = (at: number | string) => {
  const date = local(at);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

/** Read from the wall clock each time, so midnight and a clock change need no care. */
export const isQuiet = (quiet: TelegramQuietHours, at: number) => {
  if (!quiet.enabled) return false;
  const date = local(at);
  const now = date.getHours() * 60 + date.getMinutes();
  const start = minutes(quiet.start);
  const end = minutes(quiet.end);
  return start <= end ? now >= start && now < end : now >= start || now < end;
};

export interface AlertQuestion {
  readonly id: string;
  readonly question: string;
  readonly options: ReadonlyArray<{
    readonly label: string;
    readonly description: string;
    readonly value?: string | undefined;
  }>;
  readonly multiSelect?: boolean | undefined;
  readonly allowCustomAnswer?: boolean | undefined;
}

/** A request an agent waits on, as it is now. */
export interface AlertRequest {
  readonly pending: boolean;
  readonly projectId: string;
  readonly projectTitle: string;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly folder: string;
  readonly fullAccess: boolean;
  readonly kind: "question" | "approval";
  /** Set only when the request is exactly this command, which the agent is about to run. */
  readonly command?: string | undefined;
  /** The command asks to run outside Claude's sandbox. */
  readonly withoutSandbox?: boolean | undefined;
  /** The files the agent asks to change. A diff that is missing was too long to keep. */
  readonly change?:
    | {
        readonly files: ReadonlyArray<{
          readonly path: string;
          readonly added: number;
          readonly removed: number;
          readonly diff?: string | undefined;
        }>;
      }
    | undefined;
  /** The tool the agent asks to use. An input that is missing was too long to keep. */
  readonly mcp?:
    | { readonly server: string; readonly tool: string; readonly input?: string | undefined }
    | undefined;
  /** Set only for a question from an agent. */
  readonly questions?: ReadonlyArray<AlertQuestion> | undefined;
  /** It asks to push a branch and run the hooks of its repository. */
  readonly pushesWithHooks?: boolean | undefined;
}

/**
 * The command a permission request runs, only if the request shows it whole: it must be what the
 * agent's tool call holds, plus at most the lines Codex adds about where it runs. A title or a
 * summary of a request is not the request.
 */
export const wholeCommand = (prompt: string | undefined, toolInput: string | undefined) => {
  if (prompt === undefined || toolInput === undefined || toolInput.trim() === "") return undefined;
  if (prompt === toolInput) return prompt;
  if (!prompt.startsWith(`${toolInput}\n`)) return undefined;
  const added = prompt.slice(toolInput.length + 1).split("\n");
  return added.every((line) => /^(cwd|network) /.test(line)) ? prompt : undefined;
};

const head = (request: AlertRequest) =>
  `${oneLine(request.projectTitle)} · ${oneLine(request.threadTitle)}`;

const appOnly = (request: AlertRequest, what: string) =>
  `${head(request)}\n${what} ${request.fullAccess ? "This thread has Full access. " : ""}Answer this in the app.`;

/** A message, and what can be done with it from Telegram. */
export interface RenderedRequest {
  readonly text: string;
  readonly buttons: ReadonlyArray<{
    readonly text: string;
    readonly action: "accept" | "decline" | "option";
    readonly value?: string | undefined;
  }>;
  readonly replyable: boolean;
}

/**
 * What an approval allows: `whole` is every character of it, and `short` names it when that cannot
 * be shown.
 */
const subjectOf = (
  request: AlertRequest,
): { readonly asks: string; readonly whole?: string | undefined; readonly short: string } => {
  const { command, change, mcp } = request;
  if (request.pushesWithHooks) {
    return { asks: "", short: "An agent asks to push a branch and run the repository's hooks." };
  }
  if (change !== undefined) {
    const { files } = change;
    const more = files.length - FILES_LISTED;
    return {
      asks: "The agent asks to change these files.",
      // A path with a line break could pass for a part of the message.
      whole: files.every((file) => file.diff !== undefined && !file.path.includes("\n"))
        ? files.map((file) => `${file.path}\n${file.diff}`).join("\n\n")
        : undefined,
      short: [
        "An agent asks to change files:",
        ...files
          .slice(0, FILES_LISTED)
          .map((file) => `- ${oneLine(file.path, 200)} (+${file.added} −${file.removed})`),
        ...(more > 0 ? [`and ${more} more`] : []),
      ].join("\n"),
    };
  }
  if (mcp !== undefined) {
    const named = `${oneLine(mcp.server)} · ${oneLine(mcp.tool)}`;
    return {
      asks: "The agent asks to use a tool.",
      whole:
        mcp.input === undefined || named !== `${mcp.server} · ${mcp.tool}`
          ? undefined
          : `${named}\n${mcp.input}`,
      short: `An agent asks to use a tool: ${named}.`,
    };
  }
  return {
    asks: `The agent asks to run this command.${request.withoutSandbox ? "\nIt asks to run without Claude's sandbox." : ""}`,
    whole: command,
    short: "An agent asks for permission.",
  };
};

export const renderRequest = (request: AlertRequest, allowCommands: boolean): RenderedRequest => {
  const none = { buttons: [], replyable: false } as const;
  if (request.kind === "approval") {
    const { asks, whole, short } = subjectOf(request);
    const text = `${head(request)}\nFolder: ${plain(request.folder)}\n${asks}\nFrom the agent:\n${whole ?? ""}`;
    const answerable =
      whole !== undefined &&
      !request.fullAccess &&
      whole.length < SUBJECT_MAX &&
      !HIDDEN.test(whole) &&
      !HIDDEN.test(request.folder) &&
      // Nothing of what is shown would be changed or cut on the way out.
      text.length <= MESSAGE_MAX &&
      removeSecrets(text) === text;
    if (!answerable) return { ...none, text: appOnly(request, short) };
    return {
      text,
      replyable: false,
      buttons: [
        ...(allowCommands ? [{ text: "Allow once", action: "accept" as const }] : []),
        { text: "Deny", action: "decline" },
      ],
    };
  }
  const [question, ...more] = request.questions ?? [];
  const choices = question?.options ?? [];
  const oneAnswer = question !== undefined && more.length === 0 && question.multiSelect !== true;
  if (request.fullAccess || !oneAnswer) {
    return { ...none, text: appOnly(request, "An agent needs an answer.") };
  }
  const replyable = choices.length === 0 || question.allowCustomAnswer !== false;
  const text = [
    head(request),
    "An agent needs an answer.",
    ...(replyable ? ["Reply to this message to answer in your own words."] : []),
    "From the agent:",
    plain(question.question),
    ...choices.map(
      (choice, index) => `${index + 1}. ${plain(choice.label)}: ${plain(choice.description)}`,
    ),
  ].join("\n");
  return {
    text,
    replyable,
    buttons: choices.map((choice, index) => ({
      text: `${index + 1}. ${oneLine(choice.label, LABEL_MAX)}`,
      action: "option",
      value: choice.value ?? choice.label,
    })),
  };
};

/** What must be unchanged between sending a request and answering it. */
export const requestFingerprint = (request: AlertRequest) =>
  JSON.stringify([
    request.projectId,
    request.threadId,
    request.folder,
    request.kind,
    request.command ?? null,
    request.questions ?? null,
    // Added only when set, so what was sent before an update still matches.
    ...(request.withoutSandbox ? ["without-sandbox"] : []),
    ...(request.change === undefined ? [] : [{ change: request.change }]),
    ...(request.mcp === undefined ? [] : [{ mcp: request.mcp }]),
  ]);

/** A reply as the agent gets it: cut, and saying where it came from. */
export const replyAnswer = (text: string) => `From Telegram: ${shorten(text, ANSWER_MAX).text}`;

const taskLines = (label: string, tasks: NightReport["ready"]) =>
  tasks.length === 0
    ? []
    : [
        `${label}: ${tasks.length}`,
        ...tasks.flatMap((task) => [
          `- ${oneLine(task.title) || "A task"}`,
          ...(task.pullRequest === undefined ? [] : [`  ${oneLine(task.pullRequest.url, 200)}`]),
        ]),
      ];

export const renderMorning = (
  report: NightReport,
  projectTitle: string,
  quota: ReadonlyArray<string>,
) => {
  const tested = report.tested ?? [];
  const tasks = [...report.ready, ...report.failed, ...report.didNotRun, ...report.unknown];
  const files = tasks.reduce((sum, task) => sum + (task.size?.files ?? 0), 0);
  const asking = report.needsDecision.flatMap((decision) =>
    decision.task === undefined ? [] : [decision.task],
  );
  return [
    `Morning report · ${oneLine(projectTitle)}`,
    report.state === "finished" ? "The night finished." : "The night ended.",
    ...(files === 0 ? [] : [`Files changed: ${files}`]),
    ...(quota.length === 0 ? [] : ["Quota:", ...quota]),
    "From the agent:",
    ...taskLines("Ready to review", report.ready),
    ...taskLines("Waiting for your decision", asking),
    ...taskLines("Failed", report.failed),
    ...(tested.length === 0
      ? []
      : [
          `Tested: ${tested.length}`,
          ...tested.map((task) => {
            const bugs = task.tests?.filter((test) => !test.ok).length ?? 0;
            return `- ${oneLine(task.title) || "A task"} (bugs found: ${bugs})`;
          }),
        ]),
    ...taskLines("Did not run", report.didNotRun),
    ...(report.written === undefined ? [] : [plain(report.written)]),
  ].join("\n");
};
