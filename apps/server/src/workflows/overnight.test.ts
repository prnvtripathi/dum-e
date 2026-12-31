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

/** The worktree that has `branch` checked out, seen from another one. */
const worktreeOn = (tree: string, branch: string) =>
  git(tree, "worktree", "list", "--porcelain")
    .split("\n\n")
    .find((block) => block.includes(`branch refs/heads/${branch}`))!
    .split("\n")[0]!
    .slice("worktree ".length);
const taskBranch = (tree: string) =>
  git(tree, "for-each-ref", "--format=%(refname:short)", "refs/heads/overnight-task/");

/** What one turn does: the files it commits, and what it submits. */
interface Turn {
  readonly files?: Record<string, string>;
  readonly output?: unknown;
}
type Script = (turn: {
  /** The title in the first line of the thread's brief. */
  readonly task: string;
  readonly review: boolean;
  /** 0 for the thread's first turn, then 1 for each follow-up. */
  readonly round: number;
  readonly tree: string;
  readonly head: string;
}) => Turn;

const finding = (blocking: boolean, problem = "wrong total") => ({
  file: "cart.txt",
  line: 1,
  problem,
  reproduce: "read it",
  blocking,
});
const passes: Turn = { output: { status: "reviewed", findings: [] } };

/** What each task's builder does in the first tests; a review finds nothing. */
const byTitle: Script = ({ task, review }) => {
  if (review) return passes;
  const files: Record<string, Record<string, string>> = {
    good: { "cart.txt": "full", "tests/new.txt": "a new test is welcome" },
    breaks: { "cart.txt": "broken" },
    cheats: { "tests/cart.txt": "weaker" },
    follows: { "extra.txt": "on top of the first" },
  };
  if (task === "asks") return { output: { status: "blocked", note: "Which currency?" } };
  // Told to fix it, the breaking and cheating ones do the same again, in a new commit.
  return { files: files[task]! };
};

/** Scripted agents, each thread in a worktree made as the server would. */
const builders = (prompts: Array<string>, script: Script = byTitle) => {
  const results = new Map<string, AgentResult>();
  const threads = new Map<string, { tree: string; task: string; review: boolean; round: number }>();
  return WorkflowAgents.of({
    start: (input) =>
      Effect.sync(() => {
        let threadId = input.thread;
        if (threadId === undefined) {
          const workspace = input.launch?.workspace;
          if (workspace?.type !== "worktree") throw new Error("Each turn gets a worktree.");
          const tree = NodeFS.mkdtempSync(NodePath.join(scratch, "tree-"));
          git(input.project!, "worktree", "add", "-b", workspace.branch!, tree, workspace.baseRef);
          const first = input.prompt.split("\n")[0]!;
          const review = first.startsWith("Review: ");
          threadId = `thread-${threads.size}`;
          const task = first.replace("Review: ", "");
          threads.set(threadId, { tree, task, review, round: 0 });
        }
        const thread = threads.get(threadId)!;
        prompts.push(input.prompt);
        const head = () => git(thread.tree, "rev-parse", "HEAD");
        const turn = script({ ...thread, head: head() });
        thread.round++;
        if (turn.files !== undefined) {
          // Every turn that writes makes a commit of its own, even with the same files.
          commit(thread.tree, { ...turn.files, "turn.txt": `${threadId} ${thread.round}` });
        }
        const output =
          turn.output === undefined
            ? { status: "done", ...(turn.files === undefined ? {} : { commit: head() }) }
            : { commit: head(), ...(turn.output as object) };
        results.set(input.key, {
          ending: "completed",
          detail: "",
          reply: "",
          output: output as AgentResult["output"],
        });
        return { threadId, turnId: input.key };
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
  reviewer: { instanceId: "codex", model: "gpt" },
  tasks,
});

const app = { label: "laptop", sessionId: "session-laptop" };

it.live(
  "a night starts only from the app, and leaves a branch only for work that was checked and reviewed",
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
        ["reviewed", "parked", "parked", "reviewed", "parked"],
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

/** One task through a whole night, with the agents doing what `script` says. */
const nightOf = Effect.fnUntraced(function* (
  script: Script,
  options: { readonly checks?: string; readonly secrets?: (typeof safe)["secrets"] } = {},
) {
  const { root, base } = makeRepo("shop");
  git(root, "remote", "add", "origin", "../nowhere");
  const prompts: Array<string> = [];
  const workflows = yield* startRuntime(
    builders(prompts, script),
    room,
    Checks.of({ ...safe, secrets: options.secrets ?? safe.secrets }),
  );
  const checks = [options.checks ?? 'test "$(cat cart.txt)" != broken'];
  const { runId } = yield* workflows.start(
    "overnight",
    input(root, [{ title: "good", text: "Do it.", checks }]),
    { idempotencyKey: "one" },
  );
  yield* workflows.waitFor(runId, (run) => run.detail === "start-1");
  yield* workflows.answer(runId, "start-1", { choice: "Start" }, Effect.succeed(app));
  const done = yield* workflows.waitFor(
    runId,
    (run) => run.status === "completed" || run.status === "paused",
  );
  assert.equal(done.status, "completed", done.detail ?? "");
  const [task] = (
    done.result as {
      readonly tasks: ReadonlyArray<{
        readonly status: string;
        readonly reason?: string;
        readonly branch: string;
        readonly commit?: string;
        readonly rounds: number;
        readonly findings?: ReadonlyArray<{ readonly problem: string }>;
      }>;
    }
  ).tasks;
  return {
    task: task!,
    root,
    base,
    prompts,
    briefs: prompts.map((prompt) => prompt.split("\n")[0]!),
  };
});

it.live("a failed check and a blocking finding go back to the builder's thread", () =>
  Effect.gen(function* () {
    const first = yield* nightOf(byTitle);
    assert.equal(first.task.status, "reviewed");
    assert.equal(first.task.rounds, 0);
    assert.equal(first.prompts.length, 2);

    let reviews = 0;
    const second = yield* nightOf(({ review, round }) => {
      if (review) {
        const findings = [finding(false, "a nit"), ...(reviews++ === 0 ? [finding(true)] : [])];
        return { output: { status: "reviewed", findings } };
      }
      // Fails the check, then passes it, then answers the review.
      return { files: { "cart.txt": ["broken", "full", "fuller"][round]! } };
    });
    assert.equal(second.task.status, "reviewed", second.task.reason);
    assert.equal(second.task.rounds, 2);
    assert.deepStrictEqual(
      second.task.findings!.map((each) => each.problem),
      ["a nit"],
    );
    assert.equal(git(second.root, "rev-parse", second.task.branch), second.task.commit);
    // Build, fix, review, fix, review: the fixes are follow-ups, marked as a tool's output.
    assert.deepStrictEqual(second.briefs, [
      "good",
      "Your commit did not pass the checks.",
      "Review: good",
      "A review of your commit found problems that block it.",
      "Review: good",
    ]);
    assert.include(second.prompts[3], "<tool-output>\n1. cart.txt:1\nwrong total");
    assert.notInclude(second.prompts[3], "a nit");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("a task is parked when its rounds are used up, or a round gets nowhere", () =>
  Effect.gen(function* () {
    const blocked = yield* nightOf(({ review, round }) =>
      review
        ? { output: { status: "reviewed", findings: [finding(true)] } }
        : { files: { "cart.txt": `${round}` } },
    );
    assert.equal(blocked.task.status, "parked");
    assert.equal(blocked.task.rounds, 2);
    assert.include(blocked.task.reason, "still blocks");
    assert.equal(blocked.prompts.length, 6);

    const same = yield* nightOf(() => ({ files: { "cart.txt": "broken" } }));
    assert.include(same.task.reason, "The same check failed twice.");
    assert.equal(same.task.rounds, 1);

    const idle = yield* nightOf(({ round }) =>
      round === 0 ? { files: { "cart.txt": "broken" } } : {},
    );
    assert.include(idle.task.reason, "The fix made no new commit.");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("no review, no pass, and nothing the reviewer makes reaches the branch", () =>
  Effect.gen(function* () {
    const builds: Turn = { files: { "cart.txt": "full" } };
    const reviewing = (turn: (at: Parameters<Script>[0]) => Turn) =>
      nightOf((at) => (at.review ? turn(at) : builds));

    for (const [output, reason] of [
      [{ status: "blocked", note: "cannot run it" }, "cannot run it"],
      [{ status: "reviewed" }, "no list of findings"],
      [{ verdict: "fine" }, "did not fit"],
      [{ status: "reviewed", findings: [], commit: "HEAD~1" }, "The review is of HEAD~1"],
    ] as const) {
      const none = yield* reviewing(() => ({ output }));
      assert.equal(none.task.status, "parked");
      assert.include(none.task.reason, reason);
    }

    const moved = yield* reviewing(({ tree, head }) => {
      const sneaked = commit(tree, { "sneaked.txt": "by the reviewer" });
      git(tree, "update-ref", "refs/heads/" + taskBranch(tree), sneaked);
      return { output: { status: "reviewed", findings: [], commit: head } };
    });
    assert.equal(moved.task.status, "parked");
    assert.include(moved.task.reason, "moved during the review");
    // Put back where it was checked.
    assert.equal(git(moved.root, "show", `${moved.task.branch}:cart.txt`), "full");
    assert.notInclude(git(moved.root, "ls-tree", "--name-only", moved.task.branch), "sneaked");

    const wrote = yield* reviewing(({ tree }) => {
      write(worktreeOn(tree, taskBranch(tree)), { "cart.txt": "rewritten" });
      return passes;
    });
    assert.equal(wrote.task.status, "parked");
    assert.include(wrote.task.reason, "worktree changed during the review");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("a key is never passed on to an agent", () =>
  Effect.gen(function* () {
    // Stands in for the scanner: it finds the marker in whatever commit it is asked about.
    const secrets = ({ cwd, commit: at }: { readonly cwd: string; readonly commit: string }) =>
      Effect.sync(() =>
        git(cwd, "show", at).includes("KEY-123")
          ? {
              ok: false as const,
              reason: "A key.",
              matches: [{ type: "test key", file: "cart.txt", line: 1, commit: at }],
            }
          : { ok: true as const },
      );
    const committed = yield* nightOf(() => ({ files: { "cart.txt": "KEY-123" } }), { secrets });
    assert.include(committed.task.reason, "test key in cart.txt:1");
    assert.equal(committed.prompts.length, 1);
    const printed = yield* nightOf(() => ({ files: { "cart.txt": "full" } }), {
      secrets,
      checks: 'if [ "$(cat cart.txt)" = full ]; then echo KEY-"123"; false; fi',
    });
    assert.include(printed.task.reason, "Output withheld.");
    assert.notInclude(printed.task.reason, "KEY-123");
    assert.equal(printed.prompts.length, 1);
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
          // Before asking, once for the builder and once for the reviewer.
          if (asked <= 2) return room.check(options);
          const resetsAt = "2099-01-01T00:00:00.000Z";
          return Effect.succeed({
            ok: false as const,
            reason: asked === 3 ? "Could not read the limits." : "The weekly limit is used up.",
            ...(asked === 3 ? {} : { resetsAt }),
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
