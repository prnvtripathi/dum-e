// Git as the night reads it. Agents and checks share the repository, so hooks, the file system
// monitor and replace refs are all off: none of them may run code here or change what a diff says.
// oxlint-disable effecttsgo/node-builtin-import -- plain Node: a workflow file may import nothing from Dum-E.
import * as NodeChildProcess from "node:child_process";

export type GitError = Error & { readonly code: unknown; readonly stdout: string };

export function git(cwd: string, ...args: ReadonlyArray<string>): Promise<string> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      "git",
      [
        "--no-replace-objects",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        ...args,
      ],
      {
        cwd,
        env: { ...env, GIT_TERMINAL_PROMPT: "0" },
        maxBuffer: 64 * 1024 * 1024,
        // Only a remote can take this long, or ask for a password nobody will type.
        timeout: args[0] === "ls-remote" ? 30_000 : 0,
      },
      (error, stdout, stderr) =>
        error
          ? reject(
              Object.assign(new Error(`git ${args[0]} failed: ${stderr.trim()}`), {
                code: error.code,
                stdout,
              }),
            )
          : resolve(stdout),
    );
  });
}

/** The commit `ref` names, or undefined when it names none. */
export const commitOf = (cwd: string, ref: string) =>
  git(cwd, "rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`).then(
    (out) => out.trim(),
    () => undefined,
  );

export const descendsFrom = (cwd: string, commit: string, ancestor: string) =>
  git(cwd, "merge-base", "--is-ancestor", ancestor, commit).then(
    () => true,
    () => false,
  );

/** The folder where `branch` is checked out, when one is. */
export async function worktreeOf(cwd: string, branch: string): Promise<string | undefined> {
  const listed = await git(cwd, "worktree", "list", "--porcelain");
  for (const block of listed.split("\n\n")) {
    const lines = block.split("\n");
    if (lines.includes(`branch refs/heads/${branch}`)) {
      return lines[0]?.slice("worktree ".length);
    }
  }
  return undefined;
}

/** What `commit` changes from `from`: files and lines, a binary file counting as no lines. */
export async function changedSize(cwd: string, from: string, commit: string) {
  const listed = await git(
    cwd,
    "diff",
    "--numstat",
    "-z",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--end-of-options",
    from,
    commit,
  );
  const size = { files: 0, added: 0, removed: 0 };
  for (const entry of listed.split("\0")) {
    const [added, removed] = entry.split("\t", 2);
    if (removed === undefined) continue;
    size.files++;
    size.added += Number(added) || 0;
    size.removed += Number(removed) || 0;
  }
  return size;
}
