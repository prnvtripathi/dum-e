// Runs the approved commands on one commit, in a worktree of its own. This prevents accidents.
// It is not a sandbox: the code still runs as the person who runs the server.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- plain Node: a workflow file may import nothing from Dum-E.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { git } from "./git.ts";

const KEPT_OUTPUT = 2_000;
const PASSED_ON = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "SHELL", "USER", "LOGNAME"];
// Above the blocks Dum-E gives linked worktrees.
const FIRST_PORT = 24_000;
const PORT_BLOCKS = 400;
// How long a server that is shutting down has to stop the check before it is tried again.
const SIGNAL_GRACE_MS = 10_000;
// What a shell exits with when the command it ran was ended by one of these.
const SHELL_SIGNALS: Record<number, string> = {
  129: "SIGHUP",
  130: "SIGINT",
  131: "SIGQUIT",
  137: "SIGKILL",
  143: "SIGTERM",
};

const portFree = (port: number) =>
  new Promise<boolean>((resolve) => {
    const server = NodeNet.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });

async function freePorts(): Promise<number> {
  const start = NodeCrypto.randomInt(PORT_BLOCKS);
  for (let step = 0; step < PORT_BLOCKS; step++) {
    const base = FIRST_PORT + ((start + step) % PORT_BLOCKS) * 10;
    const free = await Promise.all(Array.from({ length: 10 }, (_, i) => portFree(base + i)));
    if (free.every(Boolean)) return base;
  }
  throw new Error("No block of ten ports is free.");
}

/** Short, since tools put sockets under the temporary folder and their paths have a limit. */
function privateFolder(): string {
  const uid = process.getuid?.() ?? 0;
  const folder = `/tmp/dume-night-${uid}`;
  NodeFS.mkdirSync(folder, { mode: 0o700, recursive: true });
  const found = NodeFS.lstatSync(folder);
  if (!found.isDirectory() || found.uid !== uid || (found.mode & 0o077) !== 0) {
    throw new Error(`${folder} is not a folder only you can use. Remove it.`);
  }
  return NodeFS.realpathSync(folder);
}

/**
 * A repository that holds only `text`, for `secrets.scan` to read before it is passed on. Made
 * apart from the project, so that a key never lands in it.
 */
export async function scratchRepo(key: string, text: string) {
  const name = NodeCrypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
  // A folder of its own each time: a step that was interrupted may still be at work in the last one.
  const cwd = NodeFS.mkdtempSync(NodePath.join(privateFolder(), `${name}-scan-`));
  const remove = () => NodeFS.rmSync(cwd, { recursive: true, force: true });
  await git(cwd, "init", "--quiet");
  NodeFS.writeFileSync(NodePath.join(cwd, "output.txt"), text);
  await git(cwd, "add", "--force", "output.txt");
  const author = ["-c", "user.name=Dum-E", "-c", "user.email=night@invalid"];
  await git(cwd, ...author, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "scan");
  // The scan asks what a push would add, so there has to be somewhere to push.
  await git(cwd, "remote", "add", "origin", "./none");
  return { cwd, remove };
}

const startOf = (pid: number) =>
  NodeChildProcess.spawnSync("ps", ["-o", "lstart=", "-p", `${pid}`], {
    encoding: "utf8",
  }).stdout.trim();

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Ends what a server that crashed during a check left running. */
function endOrphans(folder: string) {
  for (const name of NodeFS.readdirSync(folder)) {
    const record = NodePath.join(folder, name, "running");
    try {
      const { owner, group, started } = JSON.parse(NodeFS.readFileSync(record, "utf8"));
      // Not below 2: signalling group 1 or 0 would reach far more than a check.
      if (!Number.isInteger(group) || group < 2 || alive(owner)) continue;
      // A pid is not given out while its group has members, so a leader that started at another
      // time is someone else's process.
      const leader = startOf(group);
      if (leader === "" || leader === started) process.kill(-group, "SIGKILL");
      NodeFS.rmSync(record, { force: true });
    } catch {
      // No check was running there, or nothing of it is left.
    }
  }
}

function runCommand(input: {
  /** Where the running process group is noted, for a server that does not live to end it. */
  readonly record: string;
  readonly command: string;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly timeoutMs: number;
  readonly signal: AbortSignal | undefined;
}): Promise<{
  readonly ok: boolean;
  readonly why: string;
  readonly output: string;
  /** A signal that this did not send ended it, which says nothing about the code. */
  readonly endedBy?: string | undefined;
}> {
  return new Promise((resolve) => {
    if (input.signal?.aborted) return resolve({ ok: false, why: "was stopped", output: "" });
    // Its own process group, so that everything it starts can be ended with it.
    const child = NodeChildProcess.spawn("/bin/sh", ["-c", input.command], {
      cwd: input.cwd,
      env: input.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (child.pid !== undefined) {
      const running = { owner: process.pid, group: child.pid, started: startOf(child.pid) };
      NodeFS.writeFileSync(input.record, JSON.stringify(running));
    }
    let output = "";
    let why = "";
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-KEPT_OUTPUT);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Nothing of the group is left.
      }
    };
    const end = (reason: string) => {
      why ||= reason;
      killGroup();
    };
    const stopped = () => end("was stopped");
    const timer = setTimeout(() => end("ran out of time"), Math.max(0, input.timeoutMs));
    input.signal?.addEventListener("abort", stopped, { once: true });
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", stopped);
      const endedBy = why === "" ? (signal ?? SHELL_SIGNALS[code ?? 0]) : undefined;
      const failed = endedBy ? `was ended by ${endedBy}` : `failed (exit ${code})`;
      resolve({ ok: code === 0 && why === "", why: why || failed, output, endedBy });
    };
    child.once("error", (error) => {
      why ||= `could not start: ${error.message}`;
      finish(null, null);
    });
    child.once("exit", (code, signal) => {
      // Whatever it left running goes now, and with it what still holds its output open.
      killGroup();
      NodeFS.rmSync(input.record, { force: true });
      const giveUp = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, 1_000);
      child.once("close", () => {
        clearTimeout(giveUp);
        finish(code, signal);
      });
    });
  });
}

/** Resolves when `signal` aborts, or after `ms`. */
const abortedWithin = (signal: AbortSignal | undefined, ms: number) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });

/** Makes every folder in `folder` removable, as Go leaves its module cache read-only. */
function makeWritable(folder: string) {
  // A link is not a folder here, so nothing outside is touched.
  const stat = NodeFS.lstatSync(folder, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return;
  NodeFS.chmodSync(folder, stat.mode | 0o700);
  for (const entry of NodeFS.readdirSync(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) makeWritable(NodePath.join(folder, entry.name));
  }
}

/** The last run of each key, until that run ends. */
const running = new Map<string, Promise<unknown>>();

/**
 * One run of a key at a time. A run that was interrupted is still clearing its folder when the step
 * runs again, and would take the new checkout with it.
 */
export function runClean(input: Parameters<typeof checkOut>[0]) {
  const next = (running.get(input.key) ?? Promise.resolve())
    .catch(() => {})
    .then(() => checkOut(input));
  running.set(input.key, next);
  const clear = () => {
    if (running.get(input.key) === next) running.delete(input.key);
  };
  // Both ways, so that a failed run leaves no unhandled rejection here.
  next.then(clear, clear);
  return next;
}

/**
 * Runs `commands` in a clean checkout of `commit`, with a short environment, an empty home folder
 * and ports of its own. Resolves to undefined when all pass, and else says which did not. Safe to
 * run again after being cut off: `key` names the folder, which is cleared first.
 */
async function checkOut(input: {
  readonly repo: string;
  readonly commit: string;
  readonly key: string;
  readonly commands: ReadonlyArray<string>;
  /** What one command may take, and what all of them may. */
  readonly commandMs: number;
  readonly totalMs: number;
  readonly signal?: AbortSignal | undefined;
  readonly signalGraceMs?: number | undefined;
}): Promise<string | undefined> {
  const name = NodeCrypto.createHash("sha256").update(input.key).digest("hex").slice(0, 16);
  const root = NodePath.join(privateFolder(), name);
  const tree = NodePath.join(root, "tree");
  const clear = async () => {
    makeWritable(root);
    await git(input.repo, "worktree", "remove", "--force", "--force", tree).catch(() => {});
    NodeFS.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  };
  endOrphans(privateFolder());
  await clear();
  try {
    const home = NodePath.join(root, "home");
    const temp = NodePath.join(root, "tmp");
    NodeFS.mkdirSync(home, { recursive: true });
    NodeFS.mkdirSync(temp);
    // Forced, for a folder that went away while Git still lists it.
    await git(input.repo, "worktree", "add", "--force", "--detach", tree, input.commit);
    const env: Record<string, string> = {
      HOME: home,
      TMPDIR: temp,
      TERM: "dumb",
      CI: "1",
      DUME_WORKTREE_PORT: String(await freePorts()),
    };
    for (const key of PASSED_ON) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    const deadline = Date.now() + input.totalMs;
    for (const command of input.commands) {
      const attempt = () =>
        runCommand({
          record: NodePath.join(root, "running"),
          command,
          cwd: tree,
          env,
          timeoutMs: Math.min(input.commandMs, deadline - Date.now()),
          signal: input.signal,
        });
      let ran = await attempt();
      if (ran.endedBy !== undefined) {
        // A server shutting down may have signalled the check first. Its stop then comes, or
        // the server ends, and either way nothing is saved: the step runs again.
        await abortedWithin(input.signal, input.signalGraceMs ?? SIGNAL_GRACE_MS);
        ran = await attempt();
      }
      if (!ran.ok) return `\`${command}\` ${ran.why}\n${ran.output.trim()}`;
    }
    return undefined;
  } finally {
    // What is left is cleared at the next run. It says nothing about the commit.
    await clear().catch(() => {});
  }
}
