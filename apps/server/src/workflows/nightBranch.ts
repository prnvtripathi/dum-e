import { quoteGitPatchPath } from "@dume/shared/gitPatchPath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as VcsProcess from "../vcs/VcsProcess.ts";

const GIT_TIMEOUT_MS = 5_000;

type Git = (
  args: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv,
) => Effect.Effect<VcsProcess.VcsProcessOutput | undefined>;

/**
 * Whether merging `commit` into `ref` would change nothing, which is how a squash merge looks.
 * Undefined when Git cannot say: the two conflict now, or this Git is too old to try. The trial
 * merge writes objects, so they go to a folder of their own and the repository gets none.
 */
const addsNothing = Effect.fn("nightBranch.addsNothing")(
  function* (git: Git, ref: string, commit: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const tree = yield* git(["rev-parse", "--verify", "--quiet", `${ref}^{tree}`]);
    const objects = yield* git(["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
    if (tree?.exitCode !== 0 || objects?.exitCode !== 0) return undefined;
    const own = yield* fileSystem.makeTempDirectoryScoped({ prefix: "dume-night-merge-" });
    const path = quoteGitPatchPath(objects.stdout.replace(/\r?\n$/, ""));
    const trial = yield* git(["merge-tree", "--write-tree", ref, commit], {
      GIT_OBJECT_DIRECTORY: own,
      // Git reads a quoted path whole, also one that holds the list's separator.
      GIT_ALTERNATE_OBJECT_DIRECTORIES: path.startsWith('"') ? path : `"${path}"`,
    });
    if (trial?.exitCode !== 0) return undefined;
    return trial.stdout.split("\n", 1)[0]!.trim() === tree.stdout.trim();
  },
  Effect.scoped,
  Effect.orElseSucceed(() => undefined),
);

/**
 * Where the night's branch is and whether its commit reached the default branch, here or in what
 * was last fetched. It only reads: nothing is fetched and no ref moves, and a folder that is gone
 * or is no repository answers `unknown`.
 */
export const readBranch = Effect.fnUntraced(function* (input: {
  readonly cwd: string | undefined;
  /** What the card calls it. */
  readonly name: string;
  readonly branch: string;
  readonly commit: string;
  readonly main: string | undefined;
  readonly remote: string;
}) {
  const { cwd, commit, name } = input;
  if (cwd === undefined || !/^[0-9a-f]{40,64}$/.test(commit)) {
    return { name, at: "unknown" as const };
  }
  const process = yield* VcsProcess.VcsProcess;
  const git: Git = (args, env) =>
    process
      .run({
        operation: "NightReport.readBranch",
        command: "git",
        args: [
          "--no-replace-objects",
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.fsmonitor=false",
          ...args,
        ],
        cwd,
        // A partial clone would otherwise fetch a commit it does not hold.
        env: { GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", ...env },
        allowNonZeroExit: true,
        timeoutMs: GIT_TIMEOUT_MS,
        maxOutputBytes: 1_024,
      })
      .pipe(Effect.orElseSucceed(() => undefined));
  const tip = yield* git([
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `refs/heads/${input.branch}^{commit}`,
  ]);
  const at =
    tip?.exitCode === 0
      ? tip.stdout.trim() === commit
        ? ("there" as const)
        : ("changed" as const)
      : tip?.exitCode === 1
        ? ("gone" as const)
        : ("unknown" as const);
  const refs =
    tip === undefined || input.main === undefined
      ? []
      : [`refs/heads/${input.main}`, `refs/remotes/${input.remote}/${input.main}`];
  const found = yield* Effect.forEach(refs, (ref) =>
    Effect.gen(function* () {
      // 0 is yes and 1 is no; anything else is a ref or commit that is not there.
      const ancestor = yield* git(["merge-base", "--is-ancestor", commit, ref]);
      if (ancestor?.exitCode === 0) return "merged";
      if (ancestor?.exitCode !== 1) return undefined;
      const adds = yield* addsNothing(git, ref, commit);
      return adds === undefined ? "unsure" : adds ? "merged" : "not";
    }),
  );
  const merged = found.includes("merged")
    ? true
    : found.includes("unsure") || !found.includes("not")
      ? undefined
      : false;
  return { name, at, ...(merged === undefined ? {} : { merged }) };
});
