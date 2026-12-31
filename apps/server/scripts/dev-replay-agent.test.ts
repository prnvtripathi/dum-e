// Drives the agent process over raw stdio.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import { afterEach, assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@dume/contracts/baseSchemas";
import { ProviderInstanceId } from "@dume/contracts/providerInstance";
import * as AcpRegistryRuntimeCoordinator from "@dume/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@dume/provider-acp-registry/server/AcpRegistrySupport";
import { AcpRegistryDriver } from "@dume/provider-acp-registry/server/driver";
import { makeAcpRegistryAdapter } from "@dume/provider-acp-registry/testing";
import * as AdapterHarness from "@dume/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@dume/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as DocumentText from "../src/provider/DocumentText.ts";

// The v2 scenarios exist to show subagents and background work in a dev server, which only
// the real adapter decides; this runs the agent process through it.
const layer = Layer.mergeAll(
  DocumentText.layer,
  AcpRegistryRuntimeCoordinator.layer,
  AcpRegistrySupport.layerFromHost.pipe(Layer.provide(FetchHttpClient.layer)),
).pipe(Layer.provideMerge(AdapterHarness.testLayer()));

const decodeSettings = Schema.decodeEffect(AcpRegistryDriver.configSchema);

const openReplayV2 = Effect.fn("openReplayV2")(function* (scenario: string) {
  const path = yield* Path.Path;
  const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
    prefix: "dume-dev-replay-",
  });
  const instanceId = ProviderInstanceId.make("devReplayV2");
  const settings = yield* decodeSettings({
    source: "local",
    commandPath: process.execPath,
    commandArgs: [
      yield* path.fromFileUrl(new URL("./dev-replay-agent.ts", import.meta.url)),
      "--acp-v2",
    ],
  });
  const adapter = yield* makeAcpRegistryAdapter({
    selfInvocation: yield* resolveSelfInvocation(),
    instanceId,
    settings,
    environment: { DUME_DEV_REPLAY_MAX_DELAY_MS: "20" },
    continuationRequests: { offer: () => Effect.void },
  });
  const harness = yield* AdapterHarness.open(adapter, {
    threadId: ThreadId.make(`thread-dev-replay-${scenario}`),
    providerSessionId: ProviderSessionId.make(`session-dev-replay-${scenario}`),
    modelSelection: { instanceId, model: scenario },
    runtimeMode: "full-access",
    cwd,
  });
  return { harness, thread: yield* harness.ensureThread() };
});

describe("dev-replay-agent --acp-v2", () => {
  it.live("shows subagents, one of them outliving the turn", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openReplayV2("subagents");
      assert.equal((yield* thread.turn("Split the review")).terminal.status, "completed");
      const statuses = harness.subagents().map((subagent) => subagent.status);
      assert.lengthOf(statuses, 5);
      assert.isTrue(statuses.includes("running"));
      yield* harness.awaitEventOf("subagent.updated", () =>
        harness.subagents().every((subagent) => subagent.status === "completed"),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("leaves a background shell pending after the turn until it exits", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openReplayV2("background-shell");
      assert.equal((yield* thread.turn("Start the dev server")).terminal.status, "completed");
      const pending = yield* harness.awaitEventOf(
        "provider_thread.updated",
        (event) => (event.providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
      );
      assert.equal(
        pending.providerThread.pendingBackgroundTasks?.[0]?.description,
        "pnpm dev --port 4173",
      );
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (event) => event.providerThread.pendingBackgroundTasks?.length === 0,
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

// Stands in for the `dume` MCP server: records each tool call, or never answers one.
const FAKE_MCP = `
const fs = require("node:fs");
const [log, mode] = process.argv.slice(1);
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "tools/call") {
    fs.appendFileSync(log, JSON.stringify({ pid: process.pid, ...message.params }) + "\\n");
    if (mode === "hang") return setInterval(() => {}, 1000);
  }
  if (message.id !== undefined) {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { content: [] } }));
  }
});
`;

interface AgentMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: any;
  readonly result?: any;
  readonly error?: { readonly code: number; readonly message: string };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function makeRepo(script: unknown) {
  const base = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "dume-replay-worker-")),
  );
  cleanups.push(() => NodeFS.rmSync(base, { recursive: true, force: true }));
  const repo = NodePath.join(base, "repo");
  const outside = NodePath.join(base, "outside");
  NodeFS.mkdirSync(repo);
  NodeFS.mkdirSync(outside);
  git(repo, "init", "--quiet");
  if (script !== undefined) {
    NodeFS.writeFileSync(NodePath.join(repo, ".dume-worker.json"), JSON.stringify(script));
  }
  git(repo, "add", "-A");
  git(
    repo,
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@test.invalid",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    "start",
  );
  const log = NodePath.join(base, "calls.ndjson");
  const calls = () =>
    NodeFS.existsSync(log)
      ? NodeFS.readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  return { repo, outside, log, calls };
}

/** One agent process with one Worker session, spoken to over raw ACP. */
async function openWorker(
  files: { readonly repo: string; readonly log: string },
  options: { readonly sessionId?: string; readonly mcpMode?: string } = {},
) {
  const child = NodeChildProcess.spawn(
    process.execPath,
    [NodeURL.fileURLToPath(new URL("./dev-replay-agent.ts", import.meta.url))],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  cleanups.push(() => child.kill("SIGKILL"));
  const messages: Array<AgentMessage> = [];
  const waiters: Array<() => void> = [];
  NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
    messages.push(JSON.parse(line) as AgentMessage);
    for (const wake of waiters.splice(0)) wake();
  });
  const next = async (matches: (message: AgentMessage) => boolean) => {
    for (;;) {
      const found = messages.find(matches);
      if (found !== undefined) return found;
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  const send = (message: Record<string, unknown>) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  let nextId = 0;
  const request = (method: string, params: Record<string, unknown>) => {
    const id = ++nextId;
    send({ id, method, params });
    return next((message) => message.method === undefined && message.id === id);
  };
  await request("initialize", { protocolVersion: 1 });
  const setup = {
    cwd: files.repo,
    mcpServers: [
      {
        name: "dume",
        command: process.execPath,
        args: ["-e", FAKE_MCP, files.log, options.mcpMode ?? "answer"],
        env: [],
      },
    ],
  };
  const opened =
    options.sessionId === undefined
      ? await request("session/new", setup)
      : await request("session/load", { sessionId: options.sessionId, ...setup });
  const sessionId: string = options.sessionId ?? opened.result.sessionId;
  await request("session/set_model", { sessionId, modelId: "worker" });
  return {
    sessionId,
    next,
    send,
    prompt: (text: string) =>
      request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
    cancel: () => send({ method: "session/cancel", params: { sessionId } }),
    said: () =>
      messages.flatMap((message) =>
        message.method === "session/update" ? [message.params.update.content.text] : [],
      ),
  };
}

const read = (repo: string, file: string) => NodeFS.readFileSync(NodePath.join(repo, file), "utf8");

describe("dev-replay-agent Worker", () => {
  it("follows the rule of its thread, turn by turn, across a restart", async () => {
    const files = makeRepo({
      rules: [
        { when: "Review", turns: [{ result: { findings: [{ file: "a.txt", line: 1 }] } }] },
        {
          when: "Greet",
          turns: [
            {
              write: { "src/a.txt": "wrong", "key.txt": "key={{fake-key}}" },
              commit: "first",
              result: { status: "done", commit: "{{commit}}" },
            },
            { write: { "src/a.txt": "right" }, commit: "fix", result: { commit: "{{commit}}" } },
          ],
        },
      ],
    });
    const builder = await openWorker(files);
    // As Dum-E sends it: its own instructions must not pick the rule.
    const request = "<user_request>\nGreet the user\n</user_request>\n\nReview your work.";
    assert.equal((await builder.prompt(request)).result.stopReason, "end_turn");
    assert.equal(read(files.repo, "src/a.txt"), "wrong");
    assert.match(read(files.repo, "key.txt"), /^key=AKIA[A-Z2-7]{16}$/);
    const first = git(files.repo, "rev-parse", "HEAD");
    assert.equal(files.calls()[0].name, "dume_submit_output");
    assert.deepEqual(JSON.parse(files.calls()[0].arguments.json), {
      status: "done",
      commit: first,
    });

    // A new process, as after an idle restart, carries on with the thread's next turn.
    const resumed = await openWorker(files, { sessionId: builder.sessionId });
    await resumed.prompt("The checks failed. Review the output.");
    assert.equal(read(files.repo, "src/a.txt"), "right");
    assert.equal(git(files.repo, "log", "--format=%s", "-2"), "fix\nfirst");
    assert.equal(git(files.repo, "status", "--porcelain"), "");

    const reviewer = await openWorker(files);
    await reviewer.prompt("Review this change");
    assert.deepEqual(JSON.parse(files.calls()[2].arguments.json), {
      findings: [{ file: "a.txt", line: 1 }],
    });
  });

  it("refuses paths that leave the working folder, and a repo without a script", async () => {
    const paths = ["../outside/x", "/tmp/x", ".GIT/config", "link/x", "dangling"];
    const files = makeRepo({
      rules: paths.map((file) => ({
        when: `[${file}]`,
        turns: [{ write: { "ok.txt": "no", [file]: "escaped" } }],
      })),
    });
    NodeFS.symlinkSync(files.outside, NodePath.join(files.repo, "link"));
    NodeFS.symlinkSync(NodePath.join(files.outside, "new"), NodePath.join(files.repo, "dangling"));
    for (const file of paths) {
      const worker = await openWorker(files);
      const reply = await worker.prompt(`[${file}]`);
      assert.include(reply.error?.message ?? "", "Refused", file);
    }
    assert.deepEqual(NodeFS.readdirSync(files.outside), []);
    assert.isFalse(NodeFS.existsSync(NodePath.join(files.repo, "ok.txt")));

    const bare = await openWorker(makeRepo(undefined));
    assert.include((await bare.prompt("Go")).error?.message ?? "", ".dume-worker.json");
  });

  it("asks a question and waits for the answer", async () => {
    const files = makeRepo({
      rules: [{ turns: [{ ask: { question: "Which?", choices: ["One", "Two"] }, result: 1 }] }],
    });
    const worker = await openWorker(files);
    const turn = worker.prompt("Go");
    const asked = await worker.next((message) => message.method === "elicitation/create");
    assert.equal(asked.params.message, "Which?");
    assert.lengthOf(files.calls(), 0);
    worker.send({ id: asked.id, result: { action: "accept", content: { answer: "One" } } });
    assert.equal((await turn).result.stopReason, "end_turn");
    assert.lengthOf(files.calls(), 1);
  });

  it("hits a usage limit, then ends a hanging turn and its processes on interrupt", async () => {
    const files = makeRepo({
      rules: [{ turns: [{ usageLimit: true }, { hang: true }, { result: { status: "done" } }] }],
    });
    const worker = await openWorker(files, { mcpMode: "hang" });
    assert.equal((await worker.prompt("Go")).error?.code, -32003);

    const hanging = worker.prompt("Continue where you left off");
    await worker.next((message) => message.method === "session/update");
    worker.cancel();
    assert.equal((await hanging).result.stopReason, "cancelled");

    const submitting = worker.prompt("Go on");
    await new Promise<void>((resolve) => {
      const onCall = () => {
        if (files.calls().length === 0) return;
        watcher.close();
        resolve();
      };
      const watcher = NodeFS.watch(NodePath.dirname(files.log), onCall);
      onCall();
    });
    worker.cancel();
    assert.equal((await submitting).result.stopReason, "cancelled");
    assert.throws(() => process.kill(files.calls()[0].pid, 0), /ESRCH/);
  });
});
