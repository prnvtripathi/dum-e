// oxlint-disable effecttsgo/node-builtin-import -- Fixtures are built with real Git.
import * as NodeChildProcess from "node:child_process";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** A real repository, its main folder, and linked worktrees made with Git as a user would. */
export const makeCheckouts = Effect.fn("WorktreePorts.makeCheckouts")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "dume-worktree-ports-" });
  const main = path.join(root, "main");
  yield* fileSystem.makeDirectory(main);
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    Effect.sync(() => {
      NodeChildProcess.execFileSync(
        "git",
        ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
        { cwd, stdio: "ignore" },
      );
    });
  yield* git(main, "init", "--quiet");
  yield* git(main, "commit", "--quiet", "--allow-empty", "--message", "init");

  const addWorktree = (name: string) => {
    const directory = path.join(root, name);
    return git(main, "worktree", "add", "--quiet", "--detach", directory).pipe(
      Effect.as(directory),
    );
  };

  return { root, main, git, addWorktree };
});
