/**
 * Looks for keys in the commits a push is about to send, before Git is started. A finding holds
 * the type, file, line and commit; the key itself is never copied out of Git's output, so it
 * cannot reach an error, a log or a message.
 */
import type { GitPushSecretMatch, GitPushSecretScan } from "@dume/contracts/git";
import { findSecrets } from "@dume/shared/secretPatterns";
import * as Effect from "effect/Effect";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** More than this and nothing can be approved, since not every match can be shown. */
const MAX_MATCHES = 100;
/** A longer line is searched in pieces that overlap by more than any key is long. */
const LINE_PIECE = 64 * 1024;
const LINE_OVERLAP = 1024;
const MATCHES_IN_MESSAGE = 20;

export class PushScanFailed extends Schema.TaggedError<PushScanFailed>()("PushScanFailed", {
  why: Schema.String,
}) {
  override get message(): string {
    return this.why;
  }
}

export type PushScanResult =
  | { readonly _tag: "push"; readonly args: ReadonlyArray<string> }
  | { readonly _tag: "stop"; readonly scan: GitPushSecretScan };

type Spawn = (
  args: ReadonlyArray<string>,
) => Effect.Effect<
  ChildProcessSpawner.ChildProcessHandle,
  PlatformError.PlatformError,
  Scope.Scope
>;

interface Match extends GitPushSecretMatch {
  readonly fullCommit: string;
}

// Git quotes a path holding a quote, a backslash or a control character, C style.
function unquotePath(quoted: string) {
  if (!quoted.startsWith('"')) return quoted;
  const bytes: Array<number> = [];
  const body = quoted.slice(1, -1);
  const escapes: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11 };
  const encoder = new TextEncoder();
  for (let at = 0; at < body.length;) {
    if (body[at] !== "\\") {
      const character = String.fromCodePoint(body.codePointAt(at)!);
      bytes.push(...encoder.encode(character));
      at += character.length;
      continue;
    }
    const octal = /^[0-7]{3}/.exec(body.slice(at + 1))?.[0];
    if (octal) {
      bytes.push(Number.parseInt(octal, 8));
      at += 4;
    } else {
      const escaped = body[at + 1] ?? "";
      bytes.push(escapes[escaped] ?? escaped.charCodeAt(0));
      at += 2;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** A file can be named after a key, and a name can hold line breaks that would forge a message. */
function displayPath(path: string) {
  let shown = path;
  for (const span of findSecrets(path).toSorted((a, b) => b.start - a.start)) {
    shown = `${shown.slice(0, span.start)}<redacted>${shown.slice(span.end)}`;
  }
  return shown.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?");
}

/**
 * Reads `git log --format=%x00%H%x00%B%x00 -p --cc --unified=0` one piece of a line at a time.
 * Only a header starts with NUL: every line of a diff has a prefix of its own.
 */
function makeLogReader() {
  const matches = new Map<string, Match>();
  let truncated = false;
  let commit = "";
  let inMessage = false;
  let messageLine = 0;
  let path = "";
  // Columns of +/- before a hunk line's content: one per parent. 0 outside a hunk.
  let parents = 0;
  let nextLine = 0;
  // The line being read, kept across the pieces of a long one.
  let lineIsNew = false;
  let lineNumber = 0;

  const search = (text: string, file: string | null, line: number) => {
    for (const { label } of findSecrets(text)) {
      const key = JSON.stringify([commit, file, line, label]);
      if (matches.has(key)) continue;
      if (matches.size >= MAX_MATCHES) {
        truncated = true;
        return;
      }
      matches.set(key, {
        kind: label,
        path: file,
        line,
        commit: commit.slice(0, 7),
        fullCommit: commit,
      });
    }
  };

  const readMessage = (text: string) => {
    const end = text.indexOf("\0");
    search(end === -1 ? text : text.slice(0, end), null, messageLine);
    if (end !== -1) inMessage = false;
  };

  const read = (text: string, continued: boolean) => {
    if (inMessage) {
      if (!continued) messageLine += 1;
      readMessage(text);
      return;
    }
    if (continued) {
      if (lineIsNew) search(text, path, lineNumber);
      return;
    }
    lineIsNew = false;
    if (text.startsWith("\0")) {
      const end = text.indexOf("\0", 1);
      commit = text.slice(1, end);
      parents = 0;
      path = "";
      inMessage = true;
      messageLine = 1;
      readMessage(text.slice(end + 1));
      return;
    }
    if (text.startsWith("diff ")) {
      parents = 0;
      path = "";
      return;
    }
    if (text.startsWith("@@")) {
      const hunk = /^(@{2,}) .*?\+(\d+)(?:,\d+)? @@/.exec(text);
      if (!hunk) return;
      parents = hunk[1]!.length - 1;
      nextLine = Number(hunk[2]);
      return;
    }
    if (parents === 0) {
      // A path with a space in it is followed by a tab.
      if (text.startsWith("+++ ") && text !== "+++ /dev/null") {
        path = unquotePath(text.slice(4).replace(/\t$/, "")).slice(2);
      }
      return;
    }
    const prefix = text.slice(0, parents);
    if (prefix.includes("-") || prefix.startsWith("\\")) return;
    lineNumber = nextLine;
    nextLine += 1;
    // In a merge, only a line no parent had: the others are in the commits that brought them.
    lineIsNew = prefix === "+".repeat(parents);
    if (lineIsNew) search(text.slice(parents), path, lineNumber);
  };

  return { read, matches, truncated: () => truncated };
}

/** Splits Git's output into lines without ever holding more than one piece of a long one. */
function makeLineSplitter(emit: (text: string, continued: boolean) => void) {
  let held = "";
  let continued = false;
  return {
    write(chunk: string) {
      let from = 0;
      while (from < chunk.length) {
        const newline = chunk.indexOf("\n", from);
        const to = newline === -1 ? chunk.length : newline;
        const room = LINE_PIECE - held.length;
        if (to - from > room) {
          held += chunk.slice(from, from + room);
          from += room;
          emit(held, continued);
          held = held.slice(-LINE_OVERLAP);
          continued = true;
          continue;
        }
        held += chunk.slice(from, to);
        from = to;
        if (newline !== -1) {
          emit(held, continued);
          held = "";
          continued = false;
          from += 1;
        }
      }
    },
    end() {
      if (held !== "") emit(held, continued);
      held = "";
    },
  };
}

/** Runs one Git command, feeding its output through; gives how it ended. */
const runGit = Effect.fn("pushSecretScan.runGit")(function* (
  spawn: Spawn,
  args: ReadonlyArray<string>,
  onText: (text: string) => void,
) {
  const child = yield* spawn(args);
  const [, , exitCode] = yield* Effect.all(
    [
      child.stdout.pipe(
        Stream.decodeText(),
        Stream.runForEach((text) => Effect.sync(() => onText(text))),
      ),
      // Read so Git cannot block on it, and dropped: it can quote what is being scanned.
      Stream.runDrain(child.stderr),
      child.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  return exitCode;
}, Effect.scoped);

/** A short answer from Git, such as a commit ID or a setting. */
const readGit = Effect.fn("pushSecretScan.readGit")(function* (
  spawn: Spawn,
  args: ReadonlyArray<string>,
) {
  let output = "";
  const exitCode = yield* runGit(spawn, args, (text) => {
    if (output.length < 4096) output += text;
  });
  return { exitCode, value: output.trim() };
});

/**
 * Scans what `args`, a `git push`, would add to its remote. The push to run names the scanned
 * commit itself, so a commit made meanwhile is not sent along unread. `approved` is the approval
 * of an earlier finding: it lets exactly those matches through, to the same destination.
 */
export const scanPush = Effect.fn("pushSecretScan.scanPush")(function* (input: {
  readonly args: ReadonlyArray<string>;
  readonly approved: string | undefined;
  readonly spawn: Spawn;
  readonly digest: (text: string) => Effect.Effect<string, PlatformError.PlatformError>;
}) {
  const { spawn } = input;
  const fail = (why: string) => new PushScanFailed({ why });
  const [command, ...rest] = input.args;
  const positionals = rest.filter((arg) => arg !== "--");
  if (
    command !== "push" ||
    (positionals.length !== 0 && positionals.length !== 2) ||
    positionals.some((arg) => arg.startsWith("-"))
  ) {
    return yield* fail("This kind of push cannot be scanned.");
  }
  const revParse = (rev: string) =>
    readGit(spawn, [
      "--no-replace-objects",
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${rev}^{commit}`,
    ]);
  const [remoteArg, refspec] = positionals;
  const separator = refspec?.lastIndexOf(":") ?? -1;
  const source =
    refspec === undefined ? "HEAD" : refspec.slice(0, separator === -1 ? undefined : separator);
  const resolved = yield* revParse(source);
  if (resolved.exitCode !== 0 || resolved.value === "") {
    return yield* fail("The commit to push could not be read.");
  }
  const sha = resolved.value;

  let remote = remoteArg;
  if (remote === undefined) {
    // A plain push goes where Git's settings say.
    const branch = (yield* readGit(spawn, ["symbolic-ref", "--quiet", "--short", "HEAD"])).value;
    for (const key of [
      `branch.${branch}.pushRemote`,
      "remote.pushDefault",
      `branch.${branch}.remote`,
    ]) {
      remote = (yield* readGit(spawn, ["config", "--get", key])).value || undefined;
      if (remote !== undefined) break;
    }
    remote ??= "origin";
  }
  // With no branch of this remote known, such as a new fork, what any remote has is skipped.
  const known = yield* readGit(spawn, [
    "for-each-ref",
    "--count=1",
    "--format=%(refname)",
    `refs/remotes/${remote}/`,
  ]);
  if (known.exitCode !== 0) return yield* fail("The remote's branches could not be read.");

  const reader = makeLogReader();
  const lines = makeLineSplitter(reader.read);
  const exitCode = yield* runGit(
    spawn,
    [
      "--no-replace-objects",
      "-c",
      "core.quotePath=false",
      "log",
      // Each of these overrides a setting that would otherwise hide or reshape what is read.
      "--patch",
      "--cc",
      "--root",
      "--unified=0",
      "--inter-hunk-context=0",
      "--find-renames",
      "--no-relative",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--no-notes",
      "--no-decorate",
      "--no-show-signature",
      "--submodule=short",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--encoding=UTF-8",
      "--format=%x00%H%x00%B%x00",
      sha,
      "--not",
      known.value === "" ? "--remotes" : `--remotes=${remote}`,
      "--",
    ],
    lines.write,
  );
  if (exitCode !== 0) return yield* fail("Git could not list the commits' changes.");
  lines.end();

  const destination =
    refspec === undefined ? undefined : separator === -1 ? refspec : refspec.slice(separator + 1);
  let args: ReadonlyArray<string> = input.args;
  if (destination !== undefined) {
    // A lone name also names the branch it goes to; with a commit for a source it must be whole.
    const full =
      separator === -1
        ? (yield* readGit(spawn, ["rev-parse", "--symbolic-full-name", destination])).value
        : destination;
    if (full === "") return yield* fail("The branch to push to could not be read.");
    args = ["push", "--", remoteArg!, `${sha}:${full}`];
  } else if ((yield* revParse("HEAD")).value !== sha) {
    return yield* fail("A commit was made while the push was being scanned.");
  }

  if (reader.matches.size === 0) return { _tag: "push" as const, args };
  const found = [...reader.matches.values()];
  const truncated = reader.truncated();
  const approval = truncated
    ? null
    : yield* input.digest(
        // NUL is in no ref, path or type, so the parts cannot run into each other.
        [
          remote,
          destination ?? "",
          ...found
            .map((match) => [match.fullCommit, match.path, match.line, match.kind].join("\0"))
            .toSorted(),
        ].join("\0\0"),
      );
  if (approval !== null && approval === input.approved) return { _tag: "push" as const, args };
  return {
    _tag: "stop" as const,
    scan: {
      matches: found.map(({ fullCommit: _, path, ...match }) => ({
        ...match,
        path: path === null ? null : displayPath(path),
      })),
      truncated,
      approval,
    },
  };
});

export function pushSecretsMessage(scan: GitPushSecretScan) {
  const rows = scan.matches
    .slice(0, MATCHES_IN_MESSAGE)
    .map(
      (match) =>
        `  ${match.kind}  ${match.path ?? "commit message"}:${match.line}  commit ${match.commit}`,
    );
  const more = scan.matches.length - rows.length;
  if (more > 0) rows.push(`  and ${scan.truncated ? "many" : more} more`);
  return [
    "Push stopped: possible secret. Nothing was pushed.",
    ...rows,
    "Remove it from the commit, not just the latest version. If it is real, replace the key.",
    scan.approval === null
      ? "There are too many matches to allow from the app."
      : "Only a person can allow a false match, with Push anyway in the Git menu.",
  ].join("\n");
}
