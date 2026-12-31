#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date
// oxlint-disable-next-line dume/no-low-value-comments -- the Worker's script format is documented here and nowhere else
/**
 * A free ACP agent for dev servers. It plays recorded ACP transcripts with simulated
 * streaming, so the real adapter, orchestration, and UI run without a paid model.
 * Each scenario is a "model"; each prompt plays the next recorded turn.
 * Unlike acp-replay-agent.ts, it does not assert the client's frames.
 *
 * The "Worker" model is not a recording: it does small real jobs, scripted by
 * `.dume-worker.json` at the root of the git repo the session runs in.
 *
 *   { "rules": [ { "when": "text", "turns": [ turn, ... ] } ] }
 *
 * A thread takes the first rule whose `when` occurs in its first prompt (no `when`
 * matches any), so put a reviewer's rule above a builder's when the review prompt
 * quotes the task. Each later prompt plays the next turn; the last one repeats.
 * A turn has any of these, run in this order:
 *
 *   "usageLimit": true      refuse the prompt with a reset two minutes ahead
 *   "write": {path: text}   write files; `{{fake-key}}` becomes a made-up access key
 *   "commit": "message"     commit the files this turn wrote
 *   "ask": {"question": "text", "choices": ["a", "b"]}   ask the user and wait
 *   "result": any JSON      submit with `dume_submit_output`; `{{commit}}` becomes HEAD
 *   "hang": true            never end, until interrupted
 *
 * Paths are relative to the repo; `..`, `.git` and symlinks are refused. Which turn a
 * thread is on is kept in `.dume-worker-state/`, which ignores itself.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

interface LogicalFrame {
  readonly kind: "notification" | "request" | "response";
  readonly method: string;
  readonly params?: unknown;
  readonly result?: unknown;
}

interface ReplayEntry {
  readonly type: "emit_inbound" | "expect_outbound" | "runtime_exit" | "transcript_start";
  readonly frame?: LogicalFrame;
  readonly afterMs?: number;
}

interface JsonRpcMessage {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: unknown;
  readonly error?: unknown;
}

type ReplayFrame = { readonly frame: LogicalFrame; readonly afterMs?: number };

export interface ReplayTurn {
  /** Frames the agent sends: session updates and agent-to-client requests. */
  readonly frames: ReadonlyArray<ReplayFrame>;
  readonly stopReason: string;
  /** Frames recorded after the prompt's response: work that outlived the turn. Played on v2. */
  readonly after: ReadonlyArray<ReplayFrame>;
}

const FIXTURES = "../testkit/fixtures";

// Recorded fixtures the replay tests already pin, plus a hand-written UI showcase.
// Use acpRegistry transcripts: vendor transcripts carry state in frames this agent drops.
export const SCENARIOS = [
  { id: "showcase", name: "Showcase", file: "./dev-replay/showcase_transcript.ndjson" },
  {
    id: "todo-list",
    name: "Plan and reads",
    file: `${FIXTURES}/todo_list/registry_transcript.ndjson`,
  },
  {
    id: "approval",
    name: "Write approval",
    file: `${FIXTURES}/tool_call_read_only_on_request/registry_transcript.ndjson`,
  },
  {
    id: "question",
    name: "Question",
    file: `${FIXTURES}/acp_elicitation/registry_transcript.ndjson`,
  },
  {
    id: "multi-turn",
    name: "Multi turn",
    file: `${FIXTURES}/multi_turn/registry_transcript.ndjson`,
  },
  {
    id: "command-output",
    name: "Command output",
    file: "./dev-replay/command_output_transcript.ndjson",
  },
  // Refused with a reset two minutes ahead until it is told to continue.
  { id: "usage-limit", name: "Usage limit", file: "./dev-replay/showcase_transcript.ndjson" },
  // scripts/metrics/web/client-metrics.ts: a heavy timeline that seeds fast, and a turn that streams for minutes.
  { id: "bench-heavy", name: "Heavy turn", file: "./dev-replay/bench_heavy_transcript.ndjson" },
  { id: "bench-stream", name: "Long stream", file: "./dev-replay/bench_stream_transcript.ndjson" },
] as const;

// `--acp-v2` offers these instead: subagents and background terminals exist only on v2 state
// updates. `<child:name>` names a subagent session; frames after the response outlive the turn.
export const V2_SCENARIOS = [
  { id: "subagents", name: "Subagents", file: "./dev-replay/v2_subagents_transcript.ndjson" },
  {
    id: "background-shell",
    name: "Background shell",
    file: "./dev-replay/v2_background_shell_transcript.ndjson",
  },
] as const;

const PROTOCOL_V2 = process.argv.includes("--acp-v2");

// Session setup and vendor state stay out: they would replace the replay agent's own models.
const REPLAYED_UPDATES = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
  "plan_update",
  "plan_removed",
  "session_info_update",
  "usage_update",
]);

// Only requests that ask the user. A replayed terminal/create would run a real command.
const REPLAYED_REQUESTS = new Set(["session/request_permission", "elicitation/create"]);

const CHUNK_DELAY_MS = 30;
const FRAME_DELAY_MS = 250;
// Tests shorten every wait with DUME_DEV_REPLAY_MAX_DELAY_MS.
const delayCapSetting = Number(process.env.DUME_DEV_REPLAY_MAX_DELAY_MS);
const DELAY_CAP_MS = delayCapSetting >= 0 ? delayCapSetting : Infinity;
const MAX_RECORDED_DELAY_MS = Math.min(2_000, DELAY_CAP_MS);
const MAX_BACKGROUND_DELAY_MS = Math.min(60_000, DELAY_CAP_MS);
const WORDS_PER_CHUNK = 3;

function isReplayedFrame(frame: LogicalFrame, protocolV2: boolean): boolean {
  if (frame.kind === "request") return REPLAYED_REQUESTS.has(frame.method);
  if (frame.kind !== "notification" || frame.method !== "session/update") return false;
  // v2 transcripts are hand-written for this agent, so every update in them is meant to play.
  if (protocolV2) return true;
  const update = (frame.params as { update?: { sessionUpdate?: unknown } } | undefined)?.update;
  return typeof update?.sessionUpdate === "string" && REPLAYED_UPDATES.has(update.sessionUpdate);
}

/** Splits a recorded transcript into the turns that follow each `session/prompt`. */
export function parseReplayTurns(ndjson: string, protocolV2 = false): ReadonlyArray<ReplayTurn> {
  const turns: Array<{
    frames: Array<ReplayFrame>;
    stopReason: string;
    after: Array<ReplayFrame>;
  }> = [];
  // Frames after a prompt's response belong to background work, not to that turn.
  let turn: (typeof turns)[number] | undefined;
  let ended: (typeof turns)[number] | undefined;
  for (const line of ndjson.split("\n")) {
    if (line.trim().length === 0) continue;
    const entry = JSON.parse(line) as ReplayEntry;
    const frame = entry.frame;
    if (frame === undefined) continue;
    if (
      entry.type === "expect_outbound" &&
      frame.kind === "request" &&
      frame.method === "session/prompt"
    ) {
      turn = { frames: [], stopReason: "end_turn", after: [] };
      turns.push(turn);
      ended = undefined;
      continue;
    }
    if (entry.type !== "emit_inbound") continue;
    if (turn !== undefined && frame.kind === "response" && frame.method === "session/prompt") {
      const stopReason = (frame.result as { stopReason?: unknown } | undefined)?.stopReason;
      if (typeof stopReason === "string") turn.stopReason = stopReason;
      ended = turn;
      turn = undefined;
      continue;
    }
    const target = turn?.frames ?? ended?.after;
    if (target !== undefined && isReplayedFrame(frame, protocolV2)) {
      target.push(entry.afterMs === undefined ? { frame } : { frame, afterMs: entry.afterMs });
    }
  }
  return turns;
}

/** Splits streamed text into small chunks so the client sees real deltas. */
export function streamChunks(text: string): ReadonlyArray<string> {
  const words = text.match(/\S+\s*|\s+/g) ?? [];
  const chunks: Array<string> = [];
  for (let index = 0; index < words.length; index += WORDS_PER_CHUNK) {
    chunks.push(words.slice(index, index + WORDS_PER_CHUNK).join(""));
  }
  return chunks.length === 0 ? [text] : chunks;
}

// v2 transcripts also key messages and terminals per prompt: the client keys rows by them.
const PER_TURN_KEYS = new Set(
  PROTOCOL_V2 ? ["toolCallId", "messageId", "terminalId"] : ["toolCallId"],
);

/** Fills the live session, workspace, and per-prompt ids, so repeated turns add rows. */
function materialize(
  value: unknown,
  live: { readonly sessionId: string; readonly workspace: string; readonly turnKey: string },
): unknown {
  if (typeof value === "string") {
    return value
      .replaceAll("<workspace>", () => live.workspace)
      .replaceAll("<session-id>", () => live.sessionId)
      .replaceAll(/<child:([^>]+)>/g, (_, name: string) => `${live.turnKey}-${name}`);
  }
  if (Array.isArray(value)) return value.map((entry) => materialize(entry, live));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      key === "sessionId" && !String(entry).startsWith("<child:")
        ? live.sessionId
        : PER_TURN_KEYS.has(key)
          ? `${live.turnKey}-${String(entry)}`
          : materialize(entry, live),
    ]),
  );
}

/** The tool call a permission answer rejected, if the user declined or cancelled. */
function permissionRejectedToolCallId(request: LogicalFrame, answer: unknown): string | undefined {
  if (request.method !== "session/request_permission") return undefined;
  const params = request.params as {
    toolCall?: { toolCallId?: string };
    options?: ReadonlyArray<{ optionId: string; kind: string }>;
  };
  const outcome = (answer as { outcome?: { outcome?: string; optionId?: string } } | undefined)
    ?.outcome;
  const chosen = params.options?.find((option) => option.optionId === outcome?.optionId);
  const rejected = outcome?.outcome !== "selected" || chosen?.kind.startsWith("reject") === true;
  return rejected ? params.toolCall?.toolCallId : undefined;
}

const WORKER = { id: "worker", name: "Worker" };
// The Worker under another name, for a workflow that wants a second model to review.
const REVIEWER = { id: "reviewer", name: "Reviewer" };
const WORKER_SCRIPT = ".dume-worker.json";
const WORKER_STATE = ".dume-worker-state";

interface WorkerTurn {
  readonly usageLimit?: boolean;
  readonly write?: Readonly<Record<string, string>>;
  readonly commit?: string;
  readonly ask?: { readonly question: string; readonly choices: ReadonlyArray<string> };
  readonly result?: unknown;
  readonly hang?: boolean;
}

const WORKER_TURN_KEYS = new Set(["usageLimit", "write", "commit", "ask", "result", "hang"]);

interface WorkerScript {
  readonly rules: ReadonlyArray<{
    readonly when?: string;
    readonly turns: ReadonlyArray<WorkerTurn>;
  }>;
}

interface McpStdioServer {
  readonly name: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

/** The absolute path of `relative` under `root`, or an error if it could land elsewhere. */
function workerPath(root: string, relative: string): string {
  const refuse = () => new Error(`Refused path outside the working folder: ${relative}`);
  if (NodePath.isAbsolute(relative)) throw refuse();
  let current = root;
  for (const segment of relative.split(/[\\/]/)) {
    // `.git` in any case, and its Windows short name, would reach the repo's own settings.
    if (["", ".", ".."].includes(segment) || /^(\.git|git~\d+)$/i.test(segment)) throw refuse();
    current = NodePath.join(current, segment);
    if (NodeFS.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw refuse();
  }
  return current;
}

function workerGit(
  cwd: string,
  signal: AbortSignal,
  ...args: ReadonlyArray<string>
): Promise<string> {
  // Inherited GIT_DIR and friends would point git at another repo.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  const settings = [
    "user.name=Replay Worker",
    "user.email=worker@replay.invalid",
    "commit.gpgsign=false",
    "core.hooksPath=/dev/null",
    "core.fsmonitor=false",
  ].flatMap((setting) => ["-c", setting]);
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      "git",
      ["--literal-pathspecs", ...settings, ...args],
      { cwd, env, signal, killSignal: "SIGKILL" },
      (error, stdout) => (error ? reject(error) : resolve(stdout.trim())),
    );
  });
}

/** Calls `dume_submit_output` on the session's `dume` MCP server. Resolves to its refusal, if any. */
function submitWorkerResult(
  server: McpStdioServer,
  json: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(server.command, [...server.args], {
      env: {
        ...process.env,
        ...Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
      },
      stdio: ["pipe", "pipe", "inherit"],
      signal,
      killSignal: "SIGKILL",
    });
    let answer: { readonly refusal: string | undefined } | undefined;
    let failure: Error | undefined;
    const send = (message: Record<string, unknown>) =>
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    child.on("error", (error) => (failure = error));
    child.stdin.on("error", () => {});
    NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
      const message = JSON.parse(line) as JsonRpcMessage;
      if (message.id === 1) {
        send({ method: "notifications/initialized" });
        send({
          id: 2,
          method: "tools/call",
          params: { name: "dume_submit_output", arguments: { json } },
        });
      } else if (message.id === 2) {
        const result = message.result as
          | { isError?: boolean; content?: ReadonlyArray<{ text?: string }> }
          | undefined;
        answer = {
          refusal:
            message.error !== undefined
              ? JSON.stringify(message.error)
              : result?.isError === true
                ? (result.content?.map((part) => part.text).join("\n") ?? "")
                : undefined,
        };
        child.kill("SIGKILL");
      }
    });
    // Settled only once the process is gone, so an interrupted turn leaves nothing behind.
    child.on("close", () => {
      if (answer !== undefined) resolve(answer.refusal);
      else reject(failure ?? new Error("The dume MCP server exited without answering"));
    });
    send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "dume-replay-worker", version: "1" },
      },
    });
  });
}

/** The script turn this prompt plays, remembered on disk so a restarted agent carries on. */
function nextWorkerTurn(root: string, sessionId: string, prompt: string): WorkerTurn {
  const scriptPath = workerPath(root, WORKER_SCRIPT);
  if (!NodeFS.existsSync(scriptPath)) {
    throw new Error(`The Worker model needs ${WORKER_SCRIPT} in ${root}`);
  }
  const script = JSON.parse(NodeFS.readFileSync(scriptPath, "utf8")) as WorkerScript;
  const name = NodeCrypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
  const statePath = workerPath(root, `${WORKER_STATE}/${name}.json`);
  const state = NodeFS.existsSync(statePath)
    ? (JSON.parse(NodeFS.readFileSync(statePath, "utf8")) as { rule: number; turn: number })
    : {
        rule: script.rules.findIndex(
          (rule) => rule.when === undefined || prompt.includes(rule.when),
        ),
        turn: 0,
      };
  const turns = script.rules[state.rule]?.turns;
  const turn = turns?.[Math.min(state.turn, turns.length - 1)];
  if (turn === undefined) throw new Error(`No turn in ${WORKER_SCRIPT} for this thread`);
  const unknown = Object.keys(turn).find((key) => !WORKER_TURN_KEYS.has(key));
  if (unknown !== undefined) throw new Error(`Unknown key in ${WORKER_SCRIPT}: ${unknown}`);
  NodeFS.mkdirSync(NodePath.dirname(statePath), { recursive: true });
  NodeFS.writeFileSync(workerPath(root, `${WORKER_STATE}/.gitignore`), "*\n");
  NodeFS.writeFileSync(statePath, JSON.stringify({ rule: state.rule, turn: state.turn + 1 }));
  return turn;
}

// Built at run time so the repo never holds anything a secret scanner would flag.
function fakeKey(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const body = Array.from({ length: 16 }, () => alphabet[NodeCrypto.randomInt(alphabet.length)]);
  return ["AK", "IA", ...body].join("");
}

async function runWorkerTurn(input: {
  readonly cwd: string;
  readonly sessionId: string;
  readonly prompt: string;
  readonly mcpServers: ReadonlyArray<McpStdioServer>;
  readonly signal: AbortSignal;
  readonly say: (text: string) => void;
  /** Resolves to false when the user stopped the turn instead of answering. */
  readonly ask: (ask: NonNullable<WorkerTurn["ask"]>) => Promise<boolean>;
}): Promise<void> {
  const { signal, say } = input;
  const root = NodeFS.realpathSync(input.cwd);
  const git = (...args: ReadonlyArray<string>) => workerGit(root, signal, ...args);
  // In a subfolder of a repo, a commit would reach outside the working folder.
  if (NodeFS.realpathSync(await git("rev-parse", "--show-toplevel")) !== root) {
    throw new Error(`Refused: ${root} is not the root of a git repo`);
  }
  const turn = nextWorkerTurn(root, input.sessionId, input.prompt);
  if (turn.usageLimit === true) {
    throw Object.assign(new Error("Replay usage limit reached"), {
      code: -32003,
      data: { resetsAt: new Date(Date.now() + 2 * 60_000).toISOString() },
    });
  }
  const writes = Object.entries(turn.write ?? {});
  // Every path is checked before the first write.
  const targets = writes.map(([file, text]) => [workerPath(root, file), text] as const);
  for (const [target, text] of targets) {
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, text.replaceAll("{{fake-key}}", fakeKey));
  }
  const files = writes.map(([file]) => file);
  if (files.length > 0) say(`Wrote ${files.join(", ")}. `);
  if (turn.commit !== undefined && files.length > 0) {
    await git("add", "--", ...files);
    // A repeated turn may write what is already there.
    if ((await git("status", "--porcelain", "--", ...files)) !== "") {
      await git("commit", "--quiet", "-m", turn.commit, "--", ...files);
      say(`Committed "${turn.commit}". `);
    }
  }
  if (turn.ask !== undefined && !(await input.ask(turn.ask))) return;
  if (turn.result !== undefined && !signal.aborted) {
    const server = input.mcpServers.find((candidate) => candidate.name === "dume");
    if (server === undefined) throw new Error("The session has no dume MCP server");
    const head = await git("rev-parse", "HEAD");
    const json = JSON.stringify(turn.result).replaceAll("{{commit}}", head);
    const refusal = await submitWorkerResult(server, json, signal);
    say(refusal === undefined ? "Submitted the result." : `Result refused: ${refusal}`);
  }
  if (turn.hang === true) {
    say("Working until interrupted.");
    await new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  }
}

function runAgent(): void {
  const scenarios: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly file: string;
  }> = PROTOCOL_V2 ? V2_SCENARIOS : SCENARIOS;
  const defaultScenario = scenarios[0]!;
  const models: ReadonlyArray<{ readonly id: string; readonly name: string }> = PROTOCOL_V2
    ? scenarios
    : [...scenarios, WORKER, REVIEWER];
  const turnsByScenario = new Map<string, ReadonlyArray<ReplayTurn>>();
  const loadTurns = (scenarioId: string) => {
    const cached = turnsByScenario.get(scenarioId);
    if (cached !== undefined) return cached;
    const scenario = scenarios.find((candidate) => candidate.id === scenarioId) ?? defaultScenario;
    const turns = parseReplayTurns(
      NodeFS.readFileSync(new URL(scenario.file, import.meta.url), "utf8"),
      PROTOCOL_V2,
    );
    turnsByScenario.set(scenarioId, turns);
    return turns;
  };

  const sessions = new Map<
    string,
    {
      cwd: string;
      model: string;
      promptCount: number;
      cancel: (() => void) | undefined;
      mcpServers: ReadonlyArray<McpStdioServer>;
      /** Stops work a v2 turn left running. */
      readonly background: AbortController;
    }
  >();
  const pendingAgentRequests = new Map<string, (result: unknown) => void>();
  let nextAgentRequestId = 1;

  const send = (message: JsonRpcMessage) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const sendUpdate = (sessionId: string, update: Record<string, unknown>) =>
    send({ method: "session/update", params: { sessionId, update } });
  // Resolves when `promise` settles or the turn is cancelled, whichever comes first.
  const untilAbort = (promise: Promise<unknown>, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const onAbort = () => resolve();
      signal.addEventListener("abort", onAbort, { once: true });
      void promise.then(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      });
    });
  const sleep = (ms: number, signal: AbortSignal, maxMs = MAX_RECORDED_DELAY_MS) =>
    untilAbort(new Promise((resolve) => setTimeout(resolve, Math.min(ms, maxMs))), signal);

  // Asks the client and resolves with its answer, or undefined when the turn is cancelled.
  const askClient = async (
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ) => {
    const id = nextAgentRequestId++;
    let answer: unknown;
    const response = new Promise((resolve) =>
      pendingAgentRequests.set(String(id), (result) => resolve((answer = result))),
    );
    send({ id, method, params });
    await untilAbort(response, signal);
    pendingAgentRequests.delete(String(id));
    return answer;
  };

  const playTurn = async (
    sessionId: string,
    frames: ReadonlyArray<ReplayFrame>,
    signal: AbortSignal,
    live: { readonly sessionId: string; readonly workspace: string; readonly turnKey: string },
    maxDelayMs = MAX_RECORDED_DELAY_MS,
  ): Promise<"cancelled" | undefined> => {
    for (const recorded of frames) {
      const frame = materialize(recorded.frame, live) as LogicalFrame;
      if (frame.kind === "request") {
        await sleep(recorded.afterMs ?? FRAME_DELAY_MS, signal, maxDelayMs);
        if (signal.aborted) return;
        const answer = await askClient(
          frame.method,
          frame.params as Record<string, unknown>,
          signal,
        );
        // The client answers "cancelled" when the user stops the turn mid-request.
        const outcome = (answer as { outcome?: { outcome?: string } } | undefined)?.outcome;
        if (signal.aborted || outcome?.outcome === "cancelled") return "cancelled";
        const toolCallId = permissionRejectedToolCallId(frame, answer);
        if (toolCallId === undefined) continue;
        // The recording only has the approved path, so a rejection ends the turn here.
        send({
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "tool_call_update", toolCallId, status: "failed" },
          },
        });
        return;
      }
      const params = frame.params as { update: { sessionUpdate: string; content?: unknown } };
      const content = params.update.content as { type?: string; text?: string } | undefined;
      const text =
        (params.update.sessionUpdate === "agent_message_chunk" ||
          params.update.sessionUpdate === "agent_thought_chunk") &&
        content?.type === "text"
          ? content.text
          : undefined;
      // Live recordings hold one frame per token, so text defaults to the chunk pace.
      const firstDelay = recorded.afterMs ?? (text === undefined ? FRAME_DELAY_MS : CHUNK_DELAY_MS);
      const chunks = text === undefined ? [undefined] : streamChunks(text);
      for (const [index, chunk] of chunks.entries()) {
        await sleep(index === 0 ? firstDelay : CHUNK_DELAY_MS, signal, maxDelayMs);
        if (signal.aborted) return;
        send({
          method: frame.method,
          params:
            chunk === undefined
              ? params
              : { ...params, update: { ...params.update, content: { ...content, text: chunk } } },
        });
      }
    }
  };

  const modelConfigOptions = (currentValue: string) => [
    {
      configId: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue,
      options: scenarios.map((scenario) => ({ value: scenario.id, name: scenario.name })),
    },
  ];
  const openSession = (sessionId: string, cwd: unknown, mcpServers: unknown) =>
    sessions.set(sessionId, {
      mcpServers: Array.isArray(mcpServers) ? (mcpServers as Array<McpStdioServer>) : [],
      cwd: typeof cwd === "string" ? cwd : process.cwd(),
      model: defaultScenario.id,
      promptCount: 0,
      cancel: undefined,
      background: new AbortController(),
    });
  const selectScenario = (sessionId: unknown, scenarioId: unknown) => {
    if (!models.some((model) => model.id === scenarioId)) {
      throw Object.assign(new Error(`Unknown replay scenario ${String(scenarioId)}`), {
        code: -32602,
      });
    }
    const session = sessions.get(String(sessionId));
    if (session !== undefined && session.model !== scenarioId) {
      session.model = String(scenarioId);
      session.promptCount = 0;
    }
  };

  const handleRequest = async (message: JsonRpcMessage): Promise<unknown> => {
    const params = message.params ?? {};
    switch (message.method) {
      case "initialize":
        return PROTOCOL_V2
          ? {
              protocolVersion: 2,
              info: { name: "dume-dev-replay", version: "1" },
              capabilities: { session: { prompt: { audio: {}, embeddedContext: {} } } },
            }
          : {
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: true,
                // Lets voice notes send raw audio in dev; replayed turns ignore the prompt.
                promptCapabilities: { image: false, audio: true, embeddedContext: true },
              },
              authMethods: [],
              agentInfo: { name: "dume-dev-replay", version: "1" },
            };
      case "session/new":
      case "session/load":
      case "session/resume": {
        // Dum-E starts one agent process per thread, so ids must be unique across processes.
        // Loading after a restart keeps the thread usable; Dum-E already holds its history.
        const sessionId =
          message.method === "session/new" ? NodeCrypto.randomUUID() : String(params.sessionId);
        openSession(sessionId, params.cwd, params.mcpServers);
        const setup = PROTOCOL_V2
          ? { configOptions: modelConfigOptions(defaultScenario.id) }
          : {
              models: {
                currentModelId: defaultScenario.id,
                availableModels: models.map((model) => ({ modelId: model.id, name: model.name })),
              },
            };
        return { ...(message.method === "session/new" ? { sessionId } : {}), ...setup };
      }
      case "session/set_model":
        selectScenario(params.sessionId, params.modelId);
        return {};
      case "session/set_config_option": {
        if (params.configId === "model") selectScenario(params.sessionId, params.value);
        const session = sessions.get(String(params.sessionId));
        return { configOptions: modelConfigOptions(session?.model ?? defaultScenario.id) };
      }
      case "session/prompt": {
        const sessionId = String(params.sessionId);
        const session = sessions.get(sessionId);
        if (session === undefined) throw new Error(`Unknown session ${sessionId}`);
        if (
          session.model === "usage-limit" &&
          !JSON.stringify(params.prompt).includes("Continue where you left off")
        ) {
          throw Object.assign(new Error("Replay usage limit reached"), {
            // ACP's quota error, with the reset the adapter reads.
            code: -32003,
            data: { resetsAt: new Date(Date.now() + 2 * 60_000).toISOString() },
          });
        }
        if (
          (session.model === WORKER.id || session.model === REVIEWER.id) &&
          // The overnight report's one line, asked for outside any repository: a fixed answer.
          JSON.stringify(params.prompt).includes("Write one line about an overnight coding run.")
        ) {
          sendUpdate(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: JSON.stringify({ line: "Replay wrote this line about the night." }),
            },
          });
          return { stopReason: "end_turn" };
        }
        if (session.model === WORKER.id || session.model === REVIEWER.id) {
          const controller = new AbortController();
          session.cancel = () => controller.abort();
          try {
            await runWorkerTurn({
              cwd: session.cwd,
              sessionId,
              // Dum-E adds its instructions after the request, and their words would match rules too.
              prompt: (params.prompt as ReadonlyArray<{ text?: string }>)
                .map((block) => block.text ?? "")
                .join("\n")
                .split("</user_request>")[0]!,
              mcpServers: session.mcpServers,
              signal: controller.signal,
              say: (text) =>
                sendUpdate(sessionId, {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text },
                }),
              ask: async ({ question, choices }) => {
                const answer = (await askClient(
                  "elicitation/create",
                  {
                    sessionId,
                    mode: "form",
                    message: question,
                    requestedSchema: {
                      type: "object",
                      properties: { answer: { type: "string", title: "Answer", enum: choices } },
                      required: ["answer"],
                    },
                  },
                  controller.signal,
                )) as { action?: string } | undefined;
                return !controller.signal.aborted && answer?.action !== "cancel";
              },
            });
          } catch (error) {
            if (!controller.signal.aborted) throw error;
          } finally {
            session.cancel = undefined;
          }
          return {
            stopReason: controller.signal.aborted ? "cancelled" : "end_turn",
            // Made-up numbers, so what counts a run's use has something to count.
            usage: {
              inputTokens: 1_200,
              cachedReadTokens: 800,
              outputTokens: 150,
              totalTokens: 1_350,
            },
          };
        }
        const turns = loadTurns(session.model);
        const turn = turns[session.promptCount % Math.max(turns.length, 1)];
        session.promptCount += 1;
        const controller = new AbortController();
        session.cancel = () => controller.abort();
        // Random, so a session loaded after a restart cannot reuse earlier rows.
        const live = { sessionId, workspace: session.cwd, turnKey: NodeCrypto.randomUUID() };
        if (PROTOCOL_V2) {
          // v2 clients settle a turn on the agent's state: accept the prompt, then run.
          sendUpdate(sessionId, {
            sessionUpdate: "user_message",
            messageId: `${live.turnKey}-user`,
            content: params.prompt,
          });
          sendUpdate(sessionId, { sessionUpdate: "state_update", state: "running" });
        }
        let ended: "cancelled" | undefined;
        try {
          if (turn !== undefined) {
            ended = await playTurn(sessionId, turn.frames, controller.signal, live);
          }
        } finally {
          session.cancel = undefined;
        }
        const stopReason =
          controller.signal.aborted || ended === "cancelled"
            ? "cancelled"
            : (turn?.stopReason ?? "end_turn");
        if (!PROTOCOL_V2) return { stopReason };
        const last = turn?.frames.at(-1)?.frame.params as
          | { update?: { sessionUpdate?: unknown; state?: unknown } }
          | undefined;
        if (
          stopReason === "cancelled" ||
          last?.update?.sessionUpdate !== "state_update" ||
          last.update.state !== "idle"
        ) {
          sendUpdate(sessionId, { sessionUpdate: "state_update", state: "idle", stopReason });
        }
        if (stopReason !== "cancelled" && turn !== undefined && turn.after.length > 0) {
          // Work that outlives the turn reports on its own clock, so it may take a while. Its
          // recorded idle state would end whichever prompt is running by then, so it is dropped.
          void playTurn(
            sessionId,
            turn.after.filter(
              (recorded) =>
                (recorded.frame.params as { update?: { sessionUpdate?: unknown } } | undefined)
                  ?.update?.sessionUpdate !== "state_update",
            ),
            session.background.signal,
            live,
            MAX_BACKGROUND_DELAY_MS,
          );
        }
        return {};
      }
      case "session/close": {
        const session = sessions.get(String(params.sessionId));
        session?.cancel?.();
        session?.background.abort();
        sessions.delete(String(params.sessionId));
        return {};
      }
      case "authenticate":
      case "session/set_mode":
        return {};
      default:
        throw Object.assign(new Error(`Method not found: ${message.method}`), { code: -32601 });
    }
  };

  const input = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", (line) => {
    if (line.trim().length === 0) return;
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      process.stderr.write(`dev replay agent ignored a line that is not JSON\n`);
      return;
    }
    if (message.method === undefined) {
      const resolve = pendingAgentRequests.get(String(message.id));
      pendingAgentRequests.delete(String(message.id));
      resolve?.(message.result);
      return;
    }
    if (message.id === undefined || message.id === null) {
      if (message.method === "session/cancel") {
        sessions.get(String(message.params?.sessionId))?.cancel?.();
      }
      return;
    }
    const id = message.id;
    handleRequest(message).then(
      (result) => send({ id, result }),
      (error: Error & { code?: number; data?: unknown }) =>
        send({
          id,
          error: {
            code: error.code ?? -32603,
            message: error.message,
            ...(error.data === undefined ? {} : { data: error.data }),
          },
        }),
    );
  });
  // Dum-E closed the pipe: stop running turns so their processes do not outlive this one.
  input.on("close", () => {
    for (const session of sessions.values()) session.cancel?.();
  });
}

if (import.meta.main) runAgent();
