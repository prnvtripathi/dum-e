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
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

/** More than this and nothing can be approved, since not every match can be shown. */
const MAX_MATCHES = 100;
/** The most one hidden file may hold before a merge's parents are taken away from it. */
const MAX_FILE_CANDIDATES = 10_000;
/** A longer line is searched in pieces that overlap by more than any key is long. */
const LINE_PIECE = 64 * 1024;
const LINE_OVERLAP = 1024;
const MATCHES_IN_MESSAGE = 20;
const BINARY_CHECKS_AT_ONCE = 8;

export class PushScanFailed extends Schema.TaggedError<PushScanFailed>()("PushScanFailed", {
  why: Schema.String,
}) {
  override get message(): string {
    return this.why;
  }
}

export type PushScanResult =
  | {
      readonly _tag: "push";
      readonly args: ReadonlyArray<string>;
      /** The matches a person's approval let through. */
      readonly allowed?: GitPushSecretScan["matches"];
    }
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

/** The matches found, each once, up to the most that can be listed. */
function makeMatches() {
  const found = new Map<string, Match>();
  let truncated = false;
  return {
    add(commit: string, path: string | null, line: number, kind: string) {
      const key = [commit, path, line, kind].join("\0");
      if (found.has(key)) return;
      if (found.size >= MAX_MATCHES) {
        truncated = true;
        return;
      }
      found.set(key, { kind, path, line, commit: commit.slice(0, 7), fullCommit: commit });
    },
    found,
    truncated: () => truncated,
  };
}

/** A file Git called binary, whether because of its content or because it was told to. */
interface HiddenFile {
  readonly commit: string;
  readonly path: string;
  /** Its blob in each parent, and in the commit. All zeros where there is no file. */
  readonly parents: ReadonlyArray<string>;
  readonly blob: string;
}

const isNoBlob = (id: string) => /^0+$/.test(id);

/**
 * Reads `git log --format=%x00%H%x00%B%x00 --raw --full-index -p --cc --unified=0` one piece of a
 * line at a time. Only a header starts with NUL: every line of a diff has a prefix of its own.
 */
function makeLogReader(matches: ReturnType<typeof makeMatches>) {
  const hidden: Array<HiddenFile> = [];
  let commit = "";
  let inMessage = false;
  let messageLine = 0;
  let path = "";
  // The commit's files by new blob, and the blobs of the file whose header is being read.
  let paths = new Map<string, Array<string>>();
  let blobs: Omit<HiddenFile, "commit"> | undefined;
  // Columns of +/- before a hunk line's content: one per parent. 0 outside a hunk.
  let parents = 0;
  let nextLine = 0;
  // The line being read, kept across the pieces of a long one.
  let lineIsNew = false;
  let lineNumber = 0;

  const search = (text: string, file: string | null, line: number) => {
    for (const { label } of findSecrets(text)) matches.add(commit, file, line, label);
  };

  const readMessage = (text: string) => {
    const end = text.indexOf("\0");
    search(end === -1 ? text : text.slice(0, end), null, messageLine);
    if (end !== -1) inMessage = false;
  };

  const readHeader = (text: string) => {
    if (text.startsWith(":")) {
      // `:old-mode new-mode old new status<TAB>path`, with a colon, mode and blob per parent.
      const [meta = "", ...names] = text.split("\t");
      const columns = meta.lastIndexOf(":") + 1;
      const fields = meta.split(" ");
      const blob = fields[2 * columns + 1];
      // A rename or mode change alone has no `index` line to take its name.
      if (blob === undefined || (columns === 1 && fields[2] === blob)) return;
      const list = paths.get(blob) ?? [];
      list.push(unquotePath(names.at(-1) ?? ""));
      paths.set(blob, list);
    } else if (text.startsWith("index ")) {
      const ids = /^index ([0-9a-f,]+)\.\.([0-9a-f]+)/.exec(text);
      if (!ids) return;
      // Files with one blob are listed and printed in the same order.
      const list = paths.get(ids[2]!) ?? [];
      const name = list.length > 1 ? list.shift()! : (list[0] ?? "");
      blobs = { parents: ids[1]!.split(","), blob: ids[2]!, path: name };
    } else if (text.startsWith("Binary files ") && blobs && !isNoBlob(blobs.blob)) {
      hidden.push({ commit, ...blobs });
    } else if (text.startsWith("+++ ") && text !== "+++ /dev/null") {
      // A path with a space in it is followed by a tab.
      path = unquotePath(text.slice(4).replace(/\t$/, "")).slice(2);
    }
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
      paths = new Map();
      blobs = undefined;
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
      blobs = undefined;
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
      readHeader(text);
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

  return { read, hidden };
}

/** Numbers the lines of a whole file, or of one side of a diff between two blobs. */
function makeBlobReader(diff: boolean, onLine: (text: string, line: number) => void) {
  let inHunk = !diff;
  let line = 0;
  let added = !diff;
  return (text: string, continued: boolean) => {
    if (continued) {
      if (added) onLine(text, line);
      return;
    }
    if (diff) {
      added = false;
      const hunk = /^@@ .*?\+(\d+)(?:,\d+)? @@/.exec(text);
      if (hunk) {
        inHunk = true;
        line = Number(hunk[1]) - 1;
        return;
      }
      if (!inHunk || !text.startsWith("+")) return;
      added = true;
      text = text.slice(1);
    }
    line += 1;
    onLine(text, line);
  };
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

/** Git's own test for a binary file: a NUL in its first 8000 bytes. Reads no further. */
const isBinaryBlob = Effect.fn("pushSecretScan.isBinaryBlob")(function* (
  spawn: Spawn,
  blob: string,
) {
  const child = yield* spawn(["--no-replace-objects", "cat-file", "blob", blob]);
  yield* Effect.forkScoped(Effect.ignore(Stream.runDrain(child.stderr)));
  let seen = 0;
  let binary = false;
  yield* child.stdout.pipe(
    Stream.takeUntil((chunk) => {
      binary = chunk.subarray(0, 8000 - seen).includes(0);
      seen += chunk.length;
      return binary || seen >= 8000;
    }),
    Stream.runDrain,
  );
  // A short file was read to its end, so how Git finished says whether it was all of it.
  if (!binary && seen < 8000 && (yield* child.exitCode) !== 0) {
    return yield* new PushScanFailed({ why: "A file to push could not be read." });
  }
  return binary;
}, Effect.scoped);

/**
 * Searches the files Git would not print. What is binary by content stays unread; anything else
 * was hidden by an attribute or a setting, from any source and in any Git version.
 */
const scanHiddenFiles = Effect.fn("pushSecretScan.scanHiddenFiles")(function* (
  spawn: Spawn,
  hidden: ReadonlyArray<HiddenFile>,
  matches: ReturnType<typeof makeMatches>,
) {
  const binaryBlobs = new Map<string, boolean>();
  const readLines = Effect.fnUntraced(function* (
    args: ReadonlyArray<string>,
    diff: boolean,
    onLine: (text: string, line: number) => void,
  ) {
    const lines = makeLineSplitter(makeBlobReader(diff, onLine));
    if ((yield* runGit(spawn, args, lines.write)) !== 0) {
      return yield* new PushScanFailed({ why: "A file to push could not be read." });
    }
    lines.end();
  });
  for (const [position, file] of hidden.entries()) {
    if (matches.truncated()) return;
    // Most hidden files are binary, so they are told apart a few at a time, ahead of their turn.
    if (position % BINARY_CHECKS_AT_ONCE === 0) {
      const next = hidden.slice(position, position + BINARY_CHECKS_AT_ONCE);
      yield* Effect.forEach(
        new Set(next.map((each) => each.blob).filter((blob) => !binaryBlobs.has(blob))),
        (blob) =>
          isBinaryBlob(spawn, blob).pipe(Effect.map((binary) => binaryBlobs.set(blob, binary))),
        { concurrency: "unbounded", discard: true },
      );
    }
    if (binaryBlobs.get(file.blob)) continue;
    // Added against --text, which overrides every attribute and size limit.
    const diffAgainst = (parent: string) => [
      "--no-replace-objects",
      "diff",
      "--text",
      "--unified=0",
      "--inter-hunk-context=0",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      parent,
      file.blob,
    ];
    const [first, ...others] = file.parents.filter((parent) => !isNoBlob(parent));
    let found: Array<{ readonly line: number; readonly kind: string }> = [];
    let overflowed = false;
    const search = (text: string, line: number) => {
      for (const { label } of findSecrets(text)) {
        if (found.length < MAX_FILE_CANDIDATES) found.push({ line, kind: label });
        else overflowed = true;
      }
    };
    yield* first === undefined
      ? readLines(["--no-replace-objects", "cat-file", "blob", file.blob], false, search)
      : readLines(diffAgainst(first), true, search);
    // Any of them could be the new one, so none may be dropped unread.
    if (overflowed) {
      return yield* new PushScanFailed({ why: "A file holds too many matches to check." });
    }
    // In a merge, what any other parent already had is left to the commits that brought it.
    for (const parent of others) {
      if (found.length === 0) break;
      const wanted = new Set(found.map((match) => match.line));
      const added = new Set<number>();
      yield* readLines(diffAgainst(parent), true, (_, line) => {
        if (wanted.has(line)) added.add(line);
      });
      found = found.filter((match) => added.has(match.line));
    }
    for (const { line, kind } of found) matches.add(file.commit, file.path, line, kind);
  }
});

/** The address without a password or token, which must not reach the approval. */
const withoutCredentials = (url: string) =>
  url.replace(/^([a-z][a-z0-9+.-]*:\/\/)(?:[^/]*@)?([^?#]*).*$/i, "$1$2");

/** How `git push` treats submodules here; the setting read last wins, as in Git. */
function submoduleRecursion(config: string) {
  let mode = "off";
  for (const line of config.split("\n")) {
    const [key = "", value = "true"] = line.split(/ (.*)/);
    if (key === "submodule.recurse") {
      mode = /^(true|yes|on|1)$/i.test(value) ? "on-demand" : "off";
    } else if (key === "push.recursesubmodules") {
      mode = value;
    }
  }
  return mode;
}

/** Set on a remote that was published to and has yet to take a push. It goes with the remote. */
export const fullScanConfigKey = (remote: string) => `remote.${remote}.dume-scan-all`;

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
  // Every push names its remote and branch: a bare `git push` could send more than is scanned.
  if (
    command !== "push" ||
    positionals.length !== 2 ||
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
  const [remote, refspec] = positionals as [string, string];
  const separator = refspec.lastIndexOf(":");
  const source = separator === -1 ? refspec : refspec.slice(0, separator);
  const resolved = yield* revParse(source);
  if (resolved.exitCode !== 0 || resolved.value === "") {
    return yield* fail("The commit to push could not be read.");
  }
  const sha = resolved.value;

  // Git cannot push a commit ID and its submodules together, and would send their commits
  // unscanned. Have it check instead that they are already on their remotes.
  const recursion = submoduleRecursion(
    (yield* readGit(spawn, [
      "config",
      "--get-regexp",
      "^(push\\.recursesubmodules|submodule\\.recurse)$",
    ])).value,
  );
  if (recursion === "only") {
    return yield* fail(
      "Git is set to push only submodules (push.recurseSubmodules=only), which cannot be checked.",
    );
  }
  const flags = recursion === "on-demand" ? ["--recurse-submodules=check"] : [];

  // A push URL can differ from the fetch URL, change under the same name, and hold a token.
  const urls = yield* readGit(spawn, ["remote", "get-url", "--push", "--all", remote]);
  const addresses = (urls.exitCode === 0 ? urls.value : remote).split("\n").map(withoutCredentials);

  // A new repository holds nothing: everything sent there is read until a push to it succeeds.
  const fullScanKey = fullScanConfigKey(remote);
  const marked = yield* readGit(spawn, ["config", "--local", "--get", fullScanKey]);
  if (marked.exitCode !== 0 && marked.exitCode !== 1) {
    return yield* fail("The repository's settings could not be read.");
  }
  const fullScan = marked.exitCode === 0;

  // What this remote was seen to have says nothing about another repository it pushes to.
  const fetchUrl = yield* readGit(spawn, ["remote", "get-url", remote]);
  const fetchKey =
    fetchUrl.exitCode === 0
      ? sourceControlDefinitions.repositoryKeyFromRemote(fetchUrl.value)
      : null;
  const pushesElsewhere =
    fetchKey !== null &&
    addresses.some(
      (address) => sourceControlDefinitions.repositoryKeyFromRemote(address) !== fetchKey,
    );

  // With no branch of this remote known, such as a new fork, what any remote has is skipped.
  const known = yield* readGit(spawn, [
    "for-each-ref",
    "--count=1",
    "--format=%(refname)",
    `refs/remotes/${remote}/`,
  ]);
  if (known.exitCode !== 0) return yield* fail("The remote's branches could not be read.");
  const skipped =
    fullScan || (pushesElsewhere && known.value !== "")
      ? []
      : ["--not", known.value === "" ? "--remotes" : `--remotes=${remote}`];

  const matches = makeMatches();
  const reader = makeLogReader(matches);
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
      // Names each file's blobs, for the ones Git will not print.
      "--raw",
      "--no-abbrev",
      "--full-index",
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
      ...skipped,
      "--",
    ],
    lines.write,
  );
  if (exitCode !== 0) return yield* fail("Git could not list the commits' changes.");
  lines.end();
  yield* scanHiddenFiles(spawn, reader.hidden, matches);

  // A lone name also names the branch it goes to; with a commit for a source it must be whole.
  const destination = separator === -1 ? refspec : refspec.slice(separator + 1);
  const full =
    separator === -1
      ? (yield* readGit(spawn, ["rev-parse", "--symbolic-full-name", destination])).value
      : destination;
  if (full === "") return yield* fail("The branch to push to could not be read.");
  const args = ["push", ...flags, "--", remote, `${sha}:${full}`];
  const push: {
    readonly _tag: "push";
    readonly args: ReadonlyArray<string>;
    readonly fullScanKey: string | null;
    readonly allowed?: GitPushSecretScan["matches"];
  } = { _tag: "push", args, fullScanKey: fullScan ? fullScanKey : null };
  if (matches.found.size === 0) return push;
  const found = [...matches.found.values()];
  const truncated = matches.truncated();
  const approval = truncated
    ? null
    : yield* input.digest(
        // NUL is in no ref, path or type, so the parts cannot run into each other.
        [
          withoutCredentials(remote),
          ...addresses,
          destination,
          ...found
            .map((match) => [match.fullCommit, match.path, match.line, match.kind].join("\0"))
            .toSorted(),
        ].join("\0\0"),
      );
  const shown = found.map(({ fullCommit: _, path, ...match }) => ({
    ...match,
    path: path === null ? null : displayPath(path),
  }));
  // The matches the person allowed, for the decision log.
  if (approval !== null && approval === input.approved) return { ...push, allowed: shown };
  return { _tag: "stop" as const, scan: { matches: shown, truncated, approval } };
});

export function pushSecretsMessage(
  scan: GitPushSecretScan,
  /** What to do about a false match, where Push anyway would not be right. */
  advice = scan.approval === null
    ? "There are too many matches to allow from the app."
    : "Only a person can allow a false match, with Push anyway in the Git menu.",
) {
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
    advice,
  ].join("\n");
}
