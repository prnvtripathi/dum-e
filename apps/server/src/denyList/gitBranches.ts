// The branch facts the matcher needs, read only for a push. No Effect: a hook process loads it too.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- loaded by a hook process with no Effect runtime.
import * as NodeChildProcess from "node:child_process";

const symbolicRef = (cwd: string, ref: string) =>
  new Promise<string | undefined>((resolve) => {
    NodeChildProcess.execFile(
      "git",
      ["-C", cwd, "symbolic-ref", "--quiet", "--short", ref],
      { timeout: 5_000 },
      (error, stdout) => resolve(error ? undefined : stdout.trim() || undefined),
    );
  });

export const gitBranches = {
  currentBranch: (cwd: string) => symbolicRef(cwd, "HEAD"),
  defaultBranch: async (cwd: string, remote: string) => {
    const head = await symbolicRef(cwd, `refs/remotes/${remote}/HEAD`);
    return head?.startsWith(`${remote}/`) ? head.slice(remote.length + 1) : undefined;
  },
};
