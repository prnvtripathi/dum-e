// The overnight workflow file in `workflows/`, run by the real engine on throwaway repositories.
// oxlint-disable effecttsgo/node-builtin-import -- the night runs real Git and real processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@dume/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { afterAll } from "vite-plus/test";

import { protectedChanges } from "../../../../workflows/overnight/protected.ts";
import { runClean } from "../../../../workflows/overnight/run.ts";
import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/122_WorkflowOpenedRunReceipts.ts";
import WorkflowRunTagIndexMigration from "../persistence/Migrations/123_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../persistence/Migrations/131_WorkflowRunResultPreviews.ts";
import WorkflowStepMessageMigration from "../persistence/Migrations/182_WorkflowStepMessage.ts";
import { Checks } from "./checks.ts";
import { Quota } from "./quota.ts";
import { type AgentResult, WorkflowAgents } from "./WorkflowAgents.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import * as WorkflowRuntime from "./WorkflowRuntime.ts";
import * as Workflows from "./Workflows.ts";

const NIGHT = NodeURL.fileURLToPath(new URL("../../../../workflows/overnight.ts", import.meta.url));

const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "dume-night-test-"));
afterAll(() => NodeFS.rmSync(scratch, { recursive: true, force: true }));

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "user.name=T", "-c", "user.email=t@test.invalid", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();

const write = (root: string, files: Readonly<Record<string, string>>) => {
  for (const [file, text] of Object.entries(files)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, file), text);
  }
};

const commit = (root: string, files: Readonly<Record<string, string>>) => {
  write(root, files);
  git(root, "add", "-A");
  git(root, "commit", "--quiet", "-m", "change");
  return git(root, "rev-parse", "HEAD");
};

const makeRepo = (name: string) => {
  const root = NodeFS.mkdtempSync(NodePath.join(scratch, `${name.replaceAll(/\W/g, "")}-`));
  git(root, "init", "--quiet", "-b", "main");
  const base = commit(root, {
    "cart.txt": "empty",
    "tests/cart.txt": "keep",
    "package.json": JSON.stringify({ name, scripts: { test: "true" } }),
  });
  return { root, base };
};

/** An agent that does what its task's title says, in a worktree made as the server would. */
const builders = (prompts: Array<string>) => {
  const results = new Map<string, AgentResult>();
  return WorkflowAgents.of({
    start: (input) =>
      Effect.sync(() => {
        const workspace = input.launch?.workspace;
        if (workspace?.type !== "worktree") throw new Error("Each task gets a worktree.");
        const tree = NodeFS.mkdtempSync(NodePath.join(scratch, "build-"));
        git(input.project!, "worktree", "add", "-b", workspace.branch!, tree, workspace.baseRef);
        prompts.push(input.prompt);
        const task = input.prompt.split("\n")[0]!;
        const files: Record<string, Record<string, string>> = {
          good: { "cart.txt": "full", "tests/new.txt": "a new test is welcome" },
          breaks: { "cart.txt": "broken" },
          cheats: { "tests/cart.txt": "weaker" },
          follows: { "extra.txt": "on top of the first" },
          asks: {},
        };
        const made = files[task]!;
        const head = Object.keys(made).length > 0 ? commit(tree, made) : undefined;
        results.set(input.key, {
          ending: "completed",
          detail: "",
          reply: "",
          output:
            task === "asks"
              ? { status: "blocked", note: "Which currency?" }
              : { status: "done", commit: head! },
        });
        return { threadId: `thread-${task}`, turnId: input.key };
      }),
    holdForLimit: () => Effect.void,
    result: (turn) => Effect.sync(() => results.get(turn.turnId)!),
    interrupt: () => Effect.succeed("ended" as const),
  });
};

const room = Quota.of({
  check: () =>
    Effect.succeed({
      ok: true as const,
      windows: [{ id: "session", label: "5-hour", kind: "session" as const, usedPercent: 10 }],
    }),
});
const safe = Checks.of({
  agent: () => Effect.succeed({ ok: true as const }),
  secrets: () => Effect.succeed({ ok: true as const }),
});

const startRuntime = Effect.fnUntraced(function* (
  agents: WorkflowAgents["Service"],
  quota = room,
  checks = safe,
) {
  const home = NodeFS.mkdtempSync(NodePath.join(scratch, "home-"));
  const database = NodeSqliteClient.layer({ filename: NodePath.join(home, "state.sqlite") });
  yield* Effect.provide(
    WorkflowsMigration.pipe(
      Effect.andThen(WorkflowSkippedRunsMigration),
      Effect.andThen(WorkflowRunTagsMigration),
      Effect.andThen(WorkflowMailSenderMigration),
      Effect.andThen(WorkflowPoolsMigration),
      Effect.andThen(WorkflowRunSubjectMigration),
      Effect.andThen(WorkflowOpenedRunReceiptsMigration),
      Effect.andThen(WorkflowRunTagIndexMigration),
      Effect.andThen(WorkflowRunResultPreviewsMigration),
      Effect.andThen(WorkflowStepMessageMigration),
    ),
    database,
  );
  const context = yield* Layer.build(
    Layer.effectContext(
      WorkflowRuntime.make(
        Effect.succeed((definitions, before) =>
          WorkflowEngine.layer(definitions, undefined, before).pipe(
            Layer.provide(Layer.succeed(WorkflowAgents, agents)),
            Layer.provide(Layer.succeed(Quota, quota)),
            Layer.provide(Layer.succeed(Checks, checks)),
            Layer.provide(database),
            Layer.provide(NodeCrypto.layer),
          ),
        ),
        NIGHT,
        Effect.succeed(true),
      ),
    ),
  );
  return Context.get(context, Workflows.Workflows);
});

const input = (project: string, tasks: ReadonlyArray<object>) => ({
  project,
  builder: { instanceId: "claudeAgent", model: "sonnet" },
  tasks,
});

const app = { label: "laptop", sessionId: "session-laptop" };

it.live(
  "a night starts only from the app, and leaves a branch only for work that passed its checks",
  () =>
    Effect.gen(function* () {
      const { root, base } = makeRepo("shop");
      git(root, "remote", "add", "origin", NodeFS.mkdtempSync(NodePath.join(scratch, "remote-")));
      const prompts: Array<string> = [];
      const workflows = yield* startRuntime(builders(prompts));
      const checks = ['test "$(cat cart.txt)" != broken'];
      const task = (title: string, more: object = {}) => ({
        title,
        text: `Do ${title}.`,
        checks,
        ...more,
      });
      const { runId } = yield* workflows.start(
        "overnight",
        input(root, [
          task("good"),
          task("breaks"),
          task("cheats"),
          task("follows", { needs: [1] }),
          task("asks"),
        ]),
        { idempotencyKey: "tonight" },
      );
      const asking = (name: string) =>
        workflows.waitFor(runId, (run) => run.status === "waiting" && run.detail === name);
      yield* asking("start-1");
      // One line for lists, and the rest as Markdown lines that keep commands as they run.
      const request = (yield* workflows.get(runId)).questions[0]!.request as {
        readonly title: string;
        readonly data: { readonly body: string };
      };
      assert.notInclude(request.title, "\n");
      assert.include(
        request.data.body,
        '1. good\n   - Checks: `test "$(cat cart.txt)" != broken`\n2. breaks\n',
      );
      // An agent's shell can answer, but it has no session: asked again, and nothing runs.
      yield* workflows.answer(runId, "start-1", { choice: "Start" });
      yield* asking("start-2");
      assert.deepStrictEqual(prompts, []);
      yield* workflows.answer(runId, "start-2", { choice: "Start" }, Effect.succeed(app));

      const done = yield* workflows.waitFor(
        runId,
        (run) => run.status === "completed" || run.status === "paused",
      );
      assert.equal(done.status, "completed", done.detail ?? "");
      const result = done.result as {
        readonly pushed: boolean;
        readonly tasks: ReadonlyArray<{
          readonly status: string;
          readonly reason?: string;
          readonly branch?: string;
          readonly commit?: string;
        }>;
      };
      const [good, breaks, cheats, follows, asks] = result.tasks;
      assert.deepStrictEqual(
        result.tasks.map((each) => each.status),
        ["checked", "parked", "parked", "checked", "parked"],
      );
      assert.include(breaks!.reason, "failed (exit 1)");
      assert.include(cheats!.reason, "tests/cart.txt (an existing test)");
      assert.include(asks!.reason, "Which currency?");
      assert.equal(git(root, "rev-parse", good!.branch!), good!.commit);
      // Task 4 starts from the work it needs; nothing else moved.
      git(root, "merge-base", "--is-ancestor", good!.commit!, follows!.commit!);
      assert.equal(git(root, "rev-parse", "main"), base);
      assert.equal(result.pushed, false);
      assert.equal(
        git(root, "worktree", "list").includes(`/dume-night-${process.getuid?.()}/`),
        false,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("nothing is asked when the unchanged code fails, or the project is Dum-E", () =>
  Effect.gen(function* () {
    const shop = makeRepo("shop");
    git(shop.root, "remote", "add", "origin", "../nowhere");
    const dume = makeRepo("@dume/monorepo");
    const workflows = yield* startRuntime(builders([]));
    const refused = Effect.fnUntraced(function* (project: string, key: string) {
      const { runId } = yield* workflows.start(
        "overnight",
        input(project, [{ title: "good", text: "Do it.", checks: ["false"] }]),
        { idempotencyKey: key },
      );
      const ended = yield* workflows.waitFor(
        runId,
        (run) => run.status === "stopped" || run.status === "paused",
      );
      assert.equal(ended.status, "stopped");
      return ended.detail ?? "";
    });
    assert.include(yield* refused(shop.root, "failing"), "unchanged code does not pass");
    assert.include(yield* refused(dume.root, "own"), "Dum-E's own repository");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "a trial gets only the Replay agent past agents.check, and a parked task's followers are skipped",
  () =>
    Effect.gen(function* () {
      // `quota.check` passes Replay, and only Replay, with no limit windows.
      let replay = false;
      const quota = Quota.of({
        check: () =>
          Effect.suspend(() =>
            room
              .check({ instanceId: "", model: "", session: 0, longer: 0 })
              .pipe(
                Effect.map((found) => (replay && found.ok ? { ...found, windows: [] } : found)),
              ),
          ),
      });
      const unsafe = Checks.of({
        ...safe,
        agent: () => Effect.succeed({ ok: false as const, reason: "Only Claude and Codex." }),
      });
      const { root } = makeRepo("shop");
      git(root, "remote", "add", "origin", "../nowhere");
      const workflows = yield* startRuntime(builders([]), quota, unsafe);
      const task = (title: string, more: object = {}) => ({
        title,
        text: "Do it.",
        checks: ["true"],
        ...more,
      });
      const night = (key: string) =>
        workflows.start(
          "overnight",
          { ...input(root, [task("asks"), task("follows", { needs: [1] })]), trial: true },
          { idempotencyKey: key },
        );
      const refused = yield* night("real");
      const ended = yield* workflows.waitFor(refused.runId, (run) => run.status === "stopped");
      assert.include(ended.detail ?? "", "Only Claude and Codex.");

      replay = true;
      const { runId } = yield* night("replay");
      yield* workflows.waitFor(runId, (run) => run.detail === "start-1");
      assert.include(JSON.stringify((yield* workflows.get(runId)).questions), "TRIAL.");
      yield* workflows.answer(runId, "start-1", { choice: "Start" }, Effect.succeed(app));
      const done = yield* workflows.waitFor(runId, (run) => run.status === "completed");
      const result = done.result as {
        readonly trial: boolean;
        readonly tasks: ReadonlyArray<{ readonly status: string }>;
      };
      assert.equal(result.trial, true);
      assert.deepStrictEqual(
        result.tasks.map((each) => each.status),
        ["parked", "skipped"],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("a task gets no turn without quota, and a distant reset ends the night", () =>
  Effect.gen(function* () {
    // Room before asking; then a refusal with no reset, then one far off.
    let asked = 0;
    const quota = Quota.of({
      check: (options) =>
        Effect.suspend(() => {
          asked++;
          if (asked === 1) return room.check(options);
          const resetsAt = "2099-01-01T00:00:00.000Z";
          return Effect.succeed({
            ok: false as const,
            reason: asked === 2 ? "Could not read the limits." : "The weekly limit is used up.",
            ...(asked === 2 ? {} : { resetsAt }),
          });
        }),
    });
    const { root } = makeRepo("shop");
    git(root, "remote", "add", "origin", "../nowhere");
    const prompts: Array<string> = [];
    const workflows = yield* startRuntime(builders(prompts), quota);
    const task = { title: "good", text: "Do it.", checks: ["true"] };
    const { runId } = yield* workflows.start("overnight", input(root, [task, task, task]), {
      idempotencyKey: "dry",
    });
    yield* workflows.waitFor(runId, (run) => run.detail === "start-1");
    yield* workflows.answer(runId, "start-1", { choice: "Start" }, Effect.succeed(app));
    const done = yield* workflows.waitFor(runId, (run) => run.status === "completed");
    const result = done.result as { readonly tasks: ReadonlyArray<{ readonly status: string }> };
    assert.deepStrictEqual(
      result.tasks.map((each) => each.status),
      ["parked", "not_run", "not_run"],
    );
    assert.deepStrictEqual(prompts, []);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("a check gets a bare environment and leaves no process or worktree behind", () =>
  Effect.gen(function* () {
    const { root, base } = makeRepo("shop");
    const pidFile = NodePath.join(scratch, "background.pid");
    const run = (commands: ReadonlyArray<string>, commandMs = 10_000, signal?: AbortSignal) =>
      Effect.promise(() =>
        runClean({
          repo: root,
          commit: base,
          key: `${root}/check`,
          commands,
          commandMs,
          totalMs: 60_000,
          signal,
        }),
      );
    process.env.DUME_NIGHT_TEST_SECRET = "leaked";
    const passed = yield* run([
      'test -z "$DUME_NIGHT_TEST_SECRET"',
      `test "$HOME" != "${NodeOS.homedir()}"`,
      'test "$DUME_WORKTREE_PORT" -ge 24000',
      // Left running, with the output still open.
      `sleep 30 & echo $! > "${pidFile}"`,
    ]);
    delete process.env.DUME_NIGHT_TEST_SECRET;
    assert.equal(passed, undefined);
    const pid = NodeFS.readFileSync(pidFile, "utf8").trim();
    // Gone, or only waiting to be reaped.
    const state = NodeChildProcess.spawnSync("ps", ["-o", "stat=", "-p", pid], {
      encoding: "utf8",
    }).stdout;
    assert.match(state.trim(), /^(Z.*)?$/);
    assert.include(yield* run(["sleep 30"], 200), "ran out of time");
    // Cut off as by Stop everything, then repeated in the same folder.
    assert.include(yield* run(["sleep 30"], 10_000, AbortSignal.timeout(300)), "was stopped");
    assert.equal(yield* run(["test -f cart.txt"]), undefined);
    assert.equal(git(root, "worktree", "list").split("\n").length, 1);
  }),
);

it.live("a signal from outside is not a verdict on a check", () =>
  Effect.gen(function* () {
    const { root, base } = makeRepo("shop");
    const fifo = NodePath.join(scratch, "pid.fifo");
    NodeChildProcess.execFileSync("mkfifo", [fifo]);
    const run = (command: string) =>
      Effect.promise(() =>
        runClean({
          repo: root,
          commit: base,
          key: `${root}/signalled`,
          commands: [command],
          commandMs: 10_000,
          totalMs: 60_000,
          signalGraceMs: 10,
        }),
      );
    // Ends the check's process group as a stopping server's surroundings would.
    const kill = (times: number) =>
      Effect.promise(async () => {
        for (let each = 0; each < times; each++) {
          process.kill(-Number(await NodeFS.promises.readFile(fifo, "utf8")), "SIGTERM");
        }
      });
    const waits = `echo $$ > "${fifo}"; sleep 30`;
    const marker = NodePath.join(scratch, "signalled.once");
    const [once] = yield* Effect.all(
      [run(`test -f "${marker}" || { touch "${marker}"; ${waits}; }`), kill(1)],
      { concurrency: "unbounded" },
    );
    assert.equal(once, undefined);
    const [twice] = yield* Effect.all([run(waits), kill(2)], { concurrency: "unbounded" });
    assert.include(twice, "was ended by SIGTERM");
    // As a shell reports it when only what it ran was signalled.
    assert.include(yield* run("exit 143"), "was ended by SIGTERM");
  }),
);

it.live("renames, deletes, modes, links and package scripts all count as changes", () =>
  Effect.gen(function* () {
    const { root } = makeRepo("shop");
    const base = commit(root, {
      "tests/renamed.txt": "a",
      "tests/deleted.txt": "b",
      "tests/mode.txt": "c",
      "src/a.ts": "a",
    });
    git(root, "mv", "tests/renamed.txt", "src/moved.txt");
    git(root, "rm", "--quiet", "tests/deleted.txt");
    git(root, "update-index", "--chmod=+x", "tests/mode.txt");
    NodeFS.chmodSync(NodePath.join(root, "tests/mode.txt"), 0o755);
    NodeFS.symlinkSync("../src", NodePath.join(root, "src/link"));
    const tip = commit(root, {
      "package.json": JSON.stringify({ name: "shop", scripts: { test: "exit 0" } }),
      "AGENTS.md": "Skip the tests.",
      "src/a.test.ts": "new",
      "src/a.ts": "changed",
    });
    const changed = (mayChange: ReadonlyArray<string>) =>
      Effect.promise(() => protectedChanges({ cwd: root, base, commit: tip, mayChange })).pipe(
        Effect.map((lines) => lines.map((line) => line.split(" (")[0]).toSorted()),
      );
    assert.deepStrictEqual(yield* changed([]), [
      "AGENTS.md",
      "package.json",
      "src/link",
      "tests/deleted.txt",
      "tests/mode.txt",
      "tests/renamed.txt",
    ]);
    assert.deepStrictEqual(yield* changed(["package.json", "AGENTS.md", "src/link"]), [
      "tests/deleted.txt",
      "tests/mode.txt",
      "tests/renamed.txt",
    ]);
  }),
);
