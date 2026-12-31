// The night's branch and the look at the default branch. Nothing here checks out, fetches or
// pushes: a merge is made as objects only, and one ref of the night's own is moved.
import { commitOf, git, type GitError, worktreeOf } from "./git.ts";

const SUBJECT_LENGTH = 200;

/** A thread id the server made by hashing, which holds no text an agent chose. */
const WORKFLOW_THREAD = /^workflow:[0-9a-f]{64}$/;

/**
 * The merge commit's message. The title is kept on the subject line, which Git never reads a
 * trailer from, so the only `Dume-Thread` line is the one added here.
 */
export function mergeMessage(number: number, title: string, threadId: string | undefined) {
  const flat = title.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
  const subject = `Overnight task ${number}: ${flat}`.slice(0, SUBJECT_LENGTH);
  return threadId !== undefined && WORKFLOW_THREAD.test(threadId)
    ? `${subject}\n\nDume-Thread: ${threadId}`
    : subject;
}

/** A merge commit of `commit` onto `onto`, or the files that conflict. No branch is touched. */
export async function mergeCommit(input: {
  readonly cwd: string;
  readonly onto: string;
  readonly commit: string;
  readonly message: string;
}): Promise<{ readonly commit: string } | { readonly conflicts: ReadonlyArray<string> }> {
  const { cwd, onto, commit } = input;
  const args = ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", onto, commit];
  let tree: string;
  try {
    tree = (await git(cwd, ...args)).split("\0", 1)[0]!;
  } catch (error) {
    const { code, stdout } = error as GitError;
    // Exit code 1 is a conflict: the tree, then the files.
    if (code !== 1) throw error;
    return { conflicts: stdout.split("\0").slice(1).filter(Boolean) };
  }
  const made = await git(cwd, "commit-tree", tree, "-p", onto, "-p", commit, "-m", input.message);
  return { commit: made.trim() };
}

/**
 * Moves the night's branch from `from` (undefined: not made yet) to `to`, only if it is still
 * there. Returns why it did not. Asked again after it moved, it answers that it did.
 */
export async function moveBranch(input: {
  readonly cwd: string;
  readonly branch: string;
  readonly from: string | undefined;
  readonly to: string;
}): Promise<string | undefined> {
  const { cwd, branch, from, to } = input;
  const ref = `refs/heads/${branch}`;
  const at = await commitOf(cwd, ref);
  if (at === to) return undefined;
  if (at !== from) return movedBySomeone(branch, at, from);
  const held = await worktreeOf(cwd, branch);
  if (held !== undefined) return `${branch} is checked out in ${held}, so it was not moved.`;
  // An empty old value means the ref must not be there yet.
  await git(cwd, "update-ref", ref, to, from ?? "");
  return undefined;
}

export const movedBySomeone = (branch: string, at: string | undefined, from: string | undefined) =>
  `${branch} was moved by someone else, from ${from ?? "not there"} to ${at ?? "not there"}.`;

/** Where the default branch is. `null`: no such branch. `remote` left out: it could not be read. */
export interface MainAt {
  readonly branch: string;
  readonly local: string | null;
  readonly remote?: string | null | undefined;
}

const lsRemote = (cwd: string, ...args: ReadonlyArray<string>) =>
  git(cwd, "ls-remote", ...args).catch(() => undefined);

/** The default branch by the remote's word, then by what was last fetched, then by its name. */
async function defaultBranch(cwd: string, remote: string) {
  const head = await lsRemote(cwd, "--symref", "--end-of-options", remote, "HEAD");
  const named = head?.match(/^ref: refs\/heads\/(\S+)\tHEAD$/m)?.[1];
  if (named !== undefined) return named;
  const prefix = `refs/remotes/${remote}/`;
  const fetched = await git(cwd, "symbolic-ref", "--quiet", `${prefix}HEAD`).catch(() => "");
  if (fetched.startsWith(prefix)) return fetched.slice(prefix.length).trim();
  return (await commitOf(cwd, "refs/heads/master")) !== undefined &&
    (await commitOf(cwd, "refs/heads/main")) === undefined
    ? "master"
    : "main";
}

export async function mainAt(cwd: string, remote: string, branch?: string): Promise<MainAt> {
  const name = branch ?? (await defaultBranch(cwd, remote));
  const ref = `refs/heads/${name}`;
  const local = (await commitOf(cwd, ref)) ?? null;
  const listed = await lsRemote(cwd, "--end-of-options", remote, ref);
  if (listed === undefined) return { branch: name, local };
  const found = listed.split("\n").find((line) => line.endsWith(`\t${ref}`));
  return { branch: name, local, remote: found?.split("\t")[0] ?? null };
}

/** Which of the two moved and from where to where, or undefined. An unread remote is no move. */
export function mainMoved(before: MainAt, now: MainAt, remote: string): string | undefined {
  const moves = [
    { where: "here", from: before.local, to: now.local },
    { where: `on ${remote}`, from: before.remote, to: now.remote },
  ].flatMap(({ where, from, to }) =>
    from === undefined || to === undefined || from === to
      ? []
      : [`${before.branch} moved ${where}, from ${from ?? "not there"} to ${to ?? "not there"}`],
  );
  return moves.length === 0 ? undefined : `${moves.join("; ")}.`;
}
