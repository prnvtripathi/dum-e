// The deny list's one judge. It prevents accidents, not a hijacked agent: what it cannot read in
// a command is allowed. Keep it free of Effect and server imports; a hook process loads it too.
// oxlint-disable effecttsgo/node-builtin-import -- loaded by a hook process with no Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { DenyListGroup, DenyListSettings } from "@dume/contracts/denyList";
import { type Command, parse, type Redirected, type Redirection } from "unbash";

export type DenyListAction =
  | {
      readonly kind: "command";
      readonly command: string;
      readonly cwd: string;
      readonly shell?: "powershell";
    }
  | { readonly kind: "read" | "edit"; readonly path: string; readonly cwd: string };

export interface DenyListFacts {
  readonly homeDir: string;
  /** Dum-E's state folder, which holds its settings and secrets. */
  readonly stateDir: string;
  /** A folder or one file set with `DUME_WORKFLOWS`, beside the workflows folder of the Dum-E home. */
  readonly workflows?: string | undefined;
  /** Undefined when it cannot be read, such as on a detached HEAD. */
  readonly currentBranch: (cwd: string) => Promise<string | undefined>;
  readonly defaultBranch: (cwd: string, remote: string) => Promise<string | undefined>;
}

export type DenyListVerdict =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly group: DenyListGroup; readonly reason: string };

const ALLOWED: DenyListVerdict = { allowed: true };

export const GROUP_NAMES: Record<DenyListGroup, string> = {
  "force-push": "force push",
  "protected-branches": "protected branches",
  "destroy-infrastructure": "destroying infrastructure",
  "credential-files": "reading credential files",
  "agent-rules": "editing agent rules or hooks",
};

/** How every denial starts, which is how a block is told apart from other output. */
export const DENIAL_PREFIX = "Blocked by Dum-E's deny list";

/** What a blocked agent is told. */
export const denyListMessage = (verdict: Extract<DenyListVerdict, { allowed: false }>) =>
  `${DENIAL_PREFIX} (${GROUP_NAMES[verdict.group]}): ${verdict.reason} ` +
  "The user can turn this group off in Dum-E's Settings. Do not work around this block; " +
  "if the task needs this action, ask the user.";
/** Nested `sh -c` scripts deeper than this are not read. */
const MAX_DEPTH = 6;

const deny = (group: DenyListGroup, reason: string): DenyListVerdict => ({
  allowed: false,
  group,
  reason,
});

const slashed = (path: string) => path.replaceAll("\\", "/");
const lower = (path: string) => path.toLowerCase();

/** The real path, or for a new file its nearest existing parent's. Takes `..` as the OS does. */
function realPath(path: string): string {
  try {
    return NodeFS.realpathSync.native(path);
  } catch {
    const parent = NodePath.dirname(path);
    return parent === path ? path : NodePath.join(realPath(parent), NodePath.basename(path));
  }
}

const expandHome = (path: string, homeDir: string, cwd: string | undefined) =>
  path
    .replace(/^(~|\$HOME|\$\{HOME\})(?=$|[/\\])/, () => homeDir)
    .replace(/^(\$PWD|\$\{PWD\}|\$\(pwd\))(?=$|[/\\])/, (match) => cwd ?? match);

const absolute = (path: string, facts: DenyListFacts, cwd: string | undefined) => {
  const expanded = expandHome(path, facts.homeDir, cwd);
  // Joined by hand: resolving first would collapse `link/..` differently from the OS.
  return NodePath.isAbsolute(expanded) || cwd === undefined ? expanded : `${cwd}/${expanded}`;
};

/** How a path reads and where it really points; a rule matching either applies. */
function forms(path: string, facts: DenyListFacts, cwd: string | undefined): string[] {
  const full = absolute(path, facts, cwd);
  if (!NodePath.isAbsolute(full)) return [slashed(full)];
  return [...new Set([slashed(NodePath.resolve(full)), slashed(realPath(full))])];
}

const within = (path: string, directory: string) =>
  path === directory || path.startsWith(`${directory}/`);

export const HOME_CREDENTIALS = [
  ".aws/credentials",
  ".aws/sso",
  ".aws/cli/cache",
  ".config/gcloud/credentials.db",
  ".config/gcloud/access_tokens.db",
  ".config/gcloud/application_default_credentials.json",
  ".config/gcloud/legacy_credentials",
  ".azure/accesstokens.json",
  ".azure/msal_token_cache.json",
  ".azure/msal_token_cache.bin",
  ".azure/service_principal_entries.json",
  ".kube/config",
  ".docker/config.json",
  ".config/gh/hosts.yml",
  ".npmrc",
  ".netrc",
  "_netrc",
  ".git-credentials",
  ".config/git/credentials",
  ".claude.json",
  ".claude/.credentials.json",
  ".codex/auth.json",
  ".local/share/opencode/auth.json",
  ".gemini/oauth_creds.json",
];
/**
 * Claude's own `Read` deny rules for runs without the hook. They have no exceptions, so `.env`
 * names are listed rather than matched by `.env.*`, which would take `.env.example` along.
 */
export const credentialReadRules = (stateDir: string) => {
  const names = ["", "rc", ".local", ".*.local", ".development", ".dev", ".test", ".staging"];
  // Claude writes a Windows drive as `//c/Users`.
  const state = slashed(stateDir).replace(/^([a-z]):/i, (_, drive) => `/${drive.toLowerCase()}`);
  return [
    ...[...names, ".production", ".prod"].map((suffix) => `//**/.env${suffix}`),
    ...[".ssh", ...HOME_CREDENTIALS].map((entry) => `~/${entry}`),
    `/${state}/secrets`,
  ].map((path) => `Read(${path})`);
};
const ENV_READABLE = /[._-](example|sample|template|dist|defaults)$|^\.env\.d\.ts$/;
const SSH_READABLE = /^(config|known_hosts(\.old)?|authorized_keys|.*\.pub)$/;

function isCredential(path: string, homes: string[], states: string[]): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1);
  // `.env`, `.envrc`, `.env-prod`, `.env~` and globs such as `.env*`, but not `.environment`.
  if (/^\.env(rc)?($|[^a-z0-9])/.test(base) && !ENV_READABLE.test(base)) return true;
  if (base === ".credentials.json") return true;
  if (/\/(\.codex[^/]*|opencode)\/auth\.json$/.test(path)) return true;
  for (const home of homes) {
    if (HOME_CREDENTIALS.some((entry) => within(path, `${home}/${entry}`))) return true;
    if (within(path, `${home}/.ssh`) && !SSH_READABLE.test(base)) return true;
  }
  const secrets = /^(.*\/\.dume\/[^/]+\/secrets)(\/.*)?$/.exec(path);
  const directory = states.map((state) => `${state}/secrets`).find((dir) => within(path, dir));
  const found = directory ?? secrets?.[1];
  // Dum-E's secret cards hand the agent files here.
  return found !== undefined && !within(path, `${found}/files`);
}

/** Rule folders and files, matched against a lower-cased path. */
const AGENT_RULES = [
  /\/\.claude(\/(settings[^/]*\.json|hooks(\/.*)?|rules(\/.*)?))?$/,
  /\/\.codex(\/(config\.toml|hooks\.json|hooks(\/.*)?|rules(\/.*)?))?$/,
  /\/(\.opencode|\.config\/opencode)(\/(opencode\.jsonc?|config\.json|hooks?(\/.*)?|plugins?(\/.*)?))?$/,
  /\/opencode\.jsonc?$/,
  /\/\.git\/(.*\/)?hooks(\/.*)?$/,
  /\/(\.husky|\.githooks|\.vite-hooks)(\/.*)?$/,
];
/** Agents load these by exact name, so `docs/claude.md` is an ordinary file. */
const RULE_FILE = /(^|\/)(AGENTS|AGENTS\.override|CLAUDE|CLAUDE\.local)\.md$/;

/** An existing file goes by its name on disk, and a link also by its own. */
function isRuleFile(path: string, facts: DenyListFacts, cwd: string | undefined): boolean {
  const full = absolute(path, facts, cwd);
  if (RULE_FILE.test(slashed(realPath(full)))) return true;
  try {
    return NodeFS.lstatSync(full).isSymbolicLink() && RULE_FILE.test(slashed(full));
  } catch {
    return false;
  }
}

/**
 * Workflow files run inside the server, so the whole folder is closed to agents. Dum-E's own are
 * also named one by one, since an installed file may be a link to elsewhere.
 */
const INSTALLED_FILES = ["", "/overnight.ts", "/overnight", "/rule.ts", "/tasks.ts"];

function isDumeOwn(path: string, states: string[], night: string[]): boolean {
  // Another instance's too, as with the settings below.
  if (/\/\.dume\/workflows(\/.*)?$/.test(path)) return true;
  if (night.some((file) => within(path, file) || within(file, path))) return true;
  // The settings, and the two files Codex's hook reads.
  if (/\/\.dume\/[^/]+\/(settings|deny-list|codex-planning)\.json$/.test(path)) return true;
  if (/\/\.dume(\/userdata)?$/.test(path)) return true;
  return states.some(
    (state) =>
      // Those files, or a folder that holds them, which `rm` or `mv` would take along.
      within(`${state}/settings.json`, path) ||
      within(`${state}/deny-list.json`, path) ||
      within(`${state}/codex-planning.json`, path) ||
      (within(path, `${state}/secrets`) && !within(path, `${state}/secrets/files`)),
  );
}

interface Shell {
  /** Undefined once a `cd` cannot be followed. */
  cwd: string | undefined;
  /** Branches this same command line switches to, by folder; null when it cannot be told. */
  readonly branches: Map<string, string | null>;
}

interface Judge {
  readonly groups: DenyListSettings;
  readonly facts: DenyListFacts;
  readonly homes: string[];
  readonly states: string[];
  readonly night: string[];
}

function checkRead(judge: Judge, path: string, cwd: string | undefined): DenyListVerdict {
  if (!judge.groups["credential-files"]) return ALLOWED;
  const found = forms(path, judge.facts, cwd).some((form) =>
    isCredential(lower(form), judge.homes, judge.states),
  );
  return found ? deny("credential-files", `${path} holds credentials.`) : ALLOWED;
}

function checkEdit(judge: Judge, path: string, cwd: string | undefined): DenyListVerdict {
  const all = forms(path, judge.facts, cwd).map(lower);
  if (
    judge.groups["agent-rules"] &&
    (isRuleFile(path, judge.facts, cwd) ||
      all.some((form) => AGENT_RULES.some((rule) => rule.test(form))))
  ) {
    return deny("agent-rules", `${path} holds agent rules or hooks.`);
  }
  if (
    Object.values(judge.groups).some(Boolean) &&
    all.some((form) => isDumeOwn(form, judge.states, judge.night))
  ) {
    return deny(
      "agent-rules",
      `${path} is one of Dum-E's own files, protected while any group is on.`,
    );
  }
  return ALLOWED;
}

const programName = (word: string) =>
  word
    .slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1)
    .toLowerCase()
    .replace(/\.exe$/, "");

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);

/** Wrapper programs, with the short and long options that take a value. */
const WRAPPERS: Record<string, ReadonlyArray<string>> = {
  env: ["-u", "-C", "--unset", "--chdir"],
  sudo: ["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U", "--user", "--group"],
  doas: ["-u", "-C"],
  command: [],
  builtin: [],
  exec: ["-a", "-p", "--package"],
  x: [],
  dlx: [],
  time: ["-o", "-f"],
  timeout: ["-s", "-k", "--signal", "--kill-after"],
  nohup: [],
  nice: ["-n", "--adjustment"],
  setsid: [],
  stdbuf: ["-i", "-o", "-e"],
  xargs: ["-I", "-n", "-P", "-L", "-E", "-d", "-s", "-a"],
  npx: ["-p", "--package"],
  bunx: ["-p", "--package"],
};

const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
/** Tools a package manager runs by name alone, as in `pnpm cdk`. */
const PACKAGE_TOOLS = new Set(["cdk", "cdktf", "aws-cdk"]);
const PACKAGE_VALUED = ["--filter", "-F", "-C", "--dir", "--cwd", "--prefix", "--workspace"];

/** Drops leading wrappers, so `sudo env X=1 git push` is judged as `git push`. */
function unwrap(words: ReadonlyArray<string>): ReadonlyArray<string> {
  let rest = words;
  for (;;) {
    const name = programName(rest[0] ?? "");
    let index = 1;
    if (PACKAGE_MANAGERS.has(name)) {
      while (rest[index]?.startsWith("-")) {
        index += PACKAGE_VALUED.includes(rest[index]!) ? 2 : 1;
      }
      if (rest[index] === "run") index += 1;
      const next = rest[index] ?? "";
      if (!["exec", "dlx", "x"].includes(next) && !PACKAGE_TOOLS.has(next.split("@")[0]!)) {
        return rest;
      }
    } else if (Object.hasOwn(WRAPPERS, name)) {
      const valued = WRAPPERS[name]!;
      while (index < rest.length) {
        const word = rest[index]!;
        if (word === "--") {
          index += 1;
          break;
        }
        // `command -v git` only looks the program up.
        if (name === "command" && /^-[vV]+$/.test(word)) return [];
        // `env -S "git push"` holds the whole command in one word.
        if (name === "env" && word === "-S") {
          rest = [name, ...(rest[index + 1] ?? "").split(/\s+/), ...rest.slice(index + 2)];
          index = 1;
        } else if (name === "env" && /^[A-Za-z_]\w*=/.test(word)) index += 1;
        else if (word.startsWith("-")) index += valued.includes(word) ? 2 : 1;
        else break;
      }
      if (name === "timeout") index += 1;
    } else return rest;
    rest = rest.slice(index);
  }
}

/** Arguments that are not options, skipping the values of the listed options. */
function operands(args: ReadonlyArray<string>, valued: ReadonlyArray<string> = []): string[] {
  const found: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    if (word === "--") return [...found, ...args.slice(index + 1)];
    if (word.startsWith("-") && word !== "-") {
      if (valued.includes(word)) index += 1;
    } else found.push(word);
  }
  return found;
}

const GIT_VALUED = ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"];
const PUSH_VALUED = ["-o", "--push-option", "--repo", "--receive-pack", "--exec"];

/** Substitutions that only read the current branch. */
const CURRENT_BRANCH = [
  "git branch --show-current",
  "git rev-parse --abbrev-ref HEAD",
  "git symbolic-ref --short HEAD",
];

/** The command inside a word that is one whole `$(...)` or backtick substitution. */
const substitution = (word: string) =>
  /^(?:\$\(\s*(.*?)\s*\)|`\s*(.*?)\s*`)$/.exec(word)?.slice(1).join("");

/** The folder holding `.git`, so a branch switch is remembered across `cd` and `-C`. */
function repositoryOf(cwd: string): string {
  const start = NodePath.resolve(cwd);
  for (let folder = start; ; folder = NodePath.dirname(folder)) {
    if (NodeFS.existsSync(NodePath.join(folder, ".git"))) return folder;
    if (NodePath.dirname(folder) === folder) return start;
  }
}

/** Where `cd` or `git -C` leads; undefined when only the shell could know. */
function follow(judge: Judge, path: string, from: string | undefined): string | undefined {
  // Its own repository, whichever folder of it the command stands in.
  if (substitution(path) === "git rev-parse --show-toplevel") return from && repositoryOf(from);
  const full = absolute(path, judge.facts, from);
  return /[$`]/.test(full) || !NodePath.isAbsolute(full) ? undefined : full;
}

async function isProtected(judge: Judge, branch: string, cwd: string | undefined, remote: string) {
  if (branch === "main" || branch === "master") return true;
  return cwd !== undefined && branch === (await judge.facts.defaultBranch(cwd, remote));
}

const protectedBranch = (branch: string) =>
  deny("protected-branches", `This pushes to or deletes \`${branch}\`, a protected branch.`);

const longFlag = (word: string, full: string, shortest: number) =>
  word.length >= shortest && full.startsWith(word.split("=")[0]!);

async function checkPush(
  judge: Judge,
  args: ReadonlyArray<string>,
  cwd: string | undefined,
  shell: Shell,
): Promise<DenyListVerdict> {
  const flags = args.filter((word) => word.startsWith("-"));
  const shortFlag = (letter: string) =>
    flags.some((word) => /^-[a-zA-Z]+$/.test(word) && word.split("o")[0]!.includes(letter));
  if (shortFlag("n") || flags.includes("--dry-run")) return ALLOWED;
  const [remote = "origin", ...refs] = operands(args, PUSH_VALUED);
  const mirror = flags.some((word) => longFlag(word, "--mirror", 4));
  const force =
    mirror ||
    shortFlag("f") ||
    flags.some((word) => longFlag(word, "--force", 7) || word.startsWith("--force-with-lease")) ||
    refs.some((ref) => ref.startsWith("+"));
  if (force && judge.groups["force-push"]) return deny("force-push", "This push rewrites history.");
  if (!judge.groups["protected-branches"]) return ALLOWED;
  if (mirror || flags.some((word) => word === "--all" || word === "--branches")) {
    return deny("protected-branches", "This pushes every branch, protected ones included.");
  }

  const current = async (): Promise<string | undefined> => {
    if (cwd === undefined) return undefined;
    const switched = shell.branches.get(repositoryOf(cwd));
    if (switched !== undefined) return switched ?? undefined;
    return judge.facts.currentBranch(cwd);
  };
  const unreadable = deny(
    "protected-branches",
    "The current branch cannot be read. Name the branch to push, as in `git push origin my-branch`.",
  );

  const named: string[] = [];
  for (let index = 0; index < refs.length; index += 1) {
    const ref = refs[index]!.replace(/^\+/, "");
    if (ref === "tag") {
      index += 1;
      continue;
    }
    if (ref === ":" || ref.includes("*")) {
      return deny("protected-branches", "This pushes matching branches, protected ones included.");
    }
    named.push(ref);
  }
  const tagsOnly =
    refs.length === 0 && flags.includes("--tags") && !flags.includes("--follow-tags");
  if (tagsOnly) return ALLOWED;
  if (refs.length === 0) named.push("HEAD");

  for (const ref of named) {
    const colon = ref.indexOf(":");
    let target = colon === -1 ? ref : ref.slice(colon + 1) || ref.slice(0, colon);
    if (target.startsWith("refs/tags/")) continue;
    const command = substitution(target);
    if (target === "HEAD" || target === "@" || CURRENT_BRANCH.includes(command ?? "")) {
      const branch = await current();
      if (branch === undefined) return unreadable;
      target = branch;
    }
    // Only the shell knows any other name it fills in.
    else if (/[$`]/.test(target)) continue;
    target = target.replace(/^(refs\/)?heads\//, "");
    if (await isProtected(judge, target, cwd, remote)) return protectedBranch(target);
  }
  return ALLOWED;
}

async function checkGit(
  judge: Judge,
  args: ReadonlyArray<string>,
  shell: Shell,
): Promise<DenyListVerdict> {
  let cwd = shell.cwd;
  let index = 0;
  const enter = (path: string) => {
    cwd = follow(judge, path, cwd);
  };
  while (index < args.length && args[index]!.startsWith("-")) {
    const word = args[index]!;
    if (word === "-C") enter(args[index + 1] ?? "");
    else if (word === "--git-dir") enter(args[index + 1] ?? "");
    else if (word.startsWith("--git-dir=")) enter(word.slice("--git-dir=".length));
    index += GIT_VALUED.includes(word) ? 2 : 1;
  }
  // `.git` names the same repository as its parent, which is where branches are looked up.
  if (cwd?.endsWith("/.git")) cwd = cwd.slice(0, -"/.git".length);
  const [subcommand, ...rest] = args.slice(index);

  if (subcommand === "push") return checkPush(judge, rest, cwd, shell);

  const exists = (path: string) => NodeFS.existsSync(absolute(path, judge.facts, cwd));
  const creating = rest.findIndex((word) =>
    /^(-[a-zA-Z]*[bBcC]|--create|--orphan)(=|$)/.test(word),
  );

  if ((subcommand === "switch" || subcommand === "checkout") && cwd !== undefined) {
    const repository = repositoryOf(cwd);
    const [first, ...more] = operands(rest);
    const created = rest[creating]?.split("=")[1] ?? rest[creating + 1] ?? null;
    if (creating !== -1) shell.branches.set(repository, created);
    else if (first === "-") shell.branches.set(repository, null);
    else if (first !== undefined && more.length === 0 && !rest.includes("--")) {
      if (subcommand === "switch" || !exists(first)) shell.branches.set(repository, first);
    }
  }

  if (subcommand === "branch" && judge.groups["protected-branches"]) {
    if (rest.some((word) => /^-[a-zA-Z]*[dD]|^--delete$/.test(word))) {
      for (const branch of operands(rest)) {
        if (await isProtected(judge, branch, cwd, "origin")) return protectedBranch(branch);
      }
    }
  }

  let edited: string[] = [];
  if (subcommand === "rm" || subcommand === "mv") edited = operands(rest);
  else if (subcommand === "restore") {
    // `--staged` alone only unstages.
    const unstaging =
      rest.includes("--staged") && !rest.some((word) => /^(--worktree|-W)$/.test(word));
    edited = unstaging ? [] : operands(rest, ["-s", "--source"]);
  } else if (subcommand === "checkout") {
    if (rest.includes("--")) edited = rest.slice(rest.indexOf("--") + 1);
    else if (creating === -1) edited = operands(rest).filter(exists);
  } else if (subcommand === "config" && judge.groups["agent-rules"]) {
    const words = operands(rest, ["-f", "--file"]);
    const key = words.findIndex((word) => word.toLowerCase() === "core.hookspath");
    const unsets = rest.some((word) => /^(--)?unset(-all)?$/.test(word));
    if (key !== -1 && (unsets || words[key + 1] !== undefined)) {
      return deny("agent-rules", "This changes which Git hooks run.");
    }
  }
  for (const path of edited) {
    const verdict = checkEdit(judge, path, cwd);
    if (!verdict.allowed) return verdict;
  }
  return ALLOWED;
}

/** Global options that take a value, so it is not mistaken for the verb. */
const TOOL_VALUED = [
  "-n",
  "--namespace",
  "--context",
  "--kubeconfig",
  "--cluster",
  "--user",
  "-s",
  "--server",
  "--token",
  "--as",
  "--kube-context",
  "--request-timeout",
  "-v",
  "--v",
  "-C",
  "--cwd",
  "--stack",
];
const VALUED_BY_TOOL: Record<string, ReadonlyArray<string>> = {
  aws: [
    "--profile",
    "--region",
    "--output",
    "--endpoint-url",
    "--query",
    "--color",
    "--ca-bundle",
    "--cli-read-timeout",
    "--cli-connect-timeout",
    "--cli-binary-format",
  ],
  gcloud: ["--project", "--account", "--configuration", "--format", "--region", "--zone"],
  cdk: ["-a", "--app", "-c", "--context", "-o", "--output", "-r", "--role-arn", "--profile"],
  gsutil: ["-o", "-h"],
  gh: ["-R", "--repo", "--hostname"],
};
/**
 * gcloud and az nest their verbs at any depth. A resource is rarely named exactly `delete`, so
 * the whole word decides, and these hyphenated verbs.
 */
const DELETE_VERB = /^(delete|purge|delete-(access-config|instances|batch))$/;
const PREVIEWS = /^(--?help|--dry-?run(=(client|server|true))?)$/;

function destroys(program: string, args: ReadonlyArray<string>): boolean {
  if (args.some((word) => PREVIEWS.test(word))) return false;
  const name = program.split("@")[0]!;
  const words = operands(args, VALUED_BY_TOOL[name] ?? TOOL_VALUED);
  const [first = "", second = ""] = words;
  switch (name) {
    case "terraform":
    case "tofu":
    case "terragrunt": {
      // Terragrunt puts `run-all`, `stack run` and its options' values before the verb.
      const verb =
        name === "terragrunt" ? words.find((word) => /^(destroy|apply)$/.test(word)) : first;
      return (
        verb === "destroy" ||
        (verb === "apply" && args.some((word) => /^--?destroy(=true)?$/.test(word)))
      );
    }
    case "pulumi":
      return first === "destroy" || first === "down";
    case "cdk":
    case "cdktf":
    case "aws-cdk":
      return operands(args, VALUED_BY_TOOL.cdk)[0] === "destroy";
    case "kubectl":
    case "oc":
      return first === "delete";
    case "helm":
      return /^(uninstall|delete|del|un)$/.test(first);
    case "aws":
      if (first === "s3") return second === "rm" || second === "rb";
      return /^(batch-)?(delete|terminate)(-|$)|^schedule-key-deletion$/.test(second);
    case "gcloud":
      return (
        words.some((word) => DELETE_VERB.test(word)) || words[words.indexOf("storage") + 1] === "rm"
      );
    case "gsutil":
      return first === "rm" || first === "rb";
    case "az":
      return words.some((word) => DELETE_VERB.test(word));
    case "gh":
      return first === "repo" && second === "delete";
    default:
      return false;
  }
}

/** Programs that print or copy what is in the files they are given. */
const READERS = new Set(
  (
    "cat head tail less more bat nl tac strings xxd od hexdump base64 sort uniq cut diff cmp grep " +
    "egrep fgrep rg ag ack sed awk gawk jq yq cp mv scp rsync tar zip openssl curl vi vim nano view"
  ).split(" "),
);
/** Readers whose first operand is a pattern or program, with their options that take a value. */
const GREP_VALUED = [
  "-e",
  "-f",
  "-A",
  "-B",
  "-C",
  "-m",
  "--regexp",
  "--file",
  "--include",
  "--exclude",
];
const RG_VALUED = [...GREP_VALUED, "-g", "--glob", "-t", "--type", "-T", "--type-not"];
const SEARCHERS: Record<string, ReadonlyArray<string>> = {
  grep: GREP_VALUED,
  egrep: GREP_VALUED,
  fgrep: GREP_VALUED,
  rg: RG_VALUED,
  ag: RG_VALUED,
  ack: RG_VALUED,
  sed: ["-e", "-f", "--expression", "--file"],
  awk: ["-f", "-F", "-v"],
  gawk: ["-f", "-F", "-v"],
};
/** Other readers only need these: a value read as a file is harmless, a file skipped is not. */
const READER_VALUED: Record<string, ReadonlyArray<string>> = {
  cp: ["-t", "--target-directory"],
  mv: ["-t", "--target-directory"],
  rsync: ["--exclude"],
  tar: ["--exclude"],
  zip: ["-x"],
};

/** jq and yq take a filter, then files; some of their options take values that are neither. */
function filterFiles(name: string, args: ReadonlyArray<string>): string[] {
  const rest: string[] = [];
  const loaded: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    if (word === "--arg" || word === "--argjson") index += 2;
    else if (word === "--slurpfile" || word === "--rawfile") {
      loaded.push(args[index + 2] ?? "");
      index += 2;
    } else rest.push(word);
  }
  const yqValued = ["-o", "--output-format", "-p", "--input-format", "-I", "--indent", "-f"];
  const valued = name === "yq" ? yqValued : ["--indent", "-L", "-f"];
  const found = operands(rest, [...valued, "--from-file"]);
  if (name === "yq" && /^(e|ea|eval|eval-all)$/.test(found[0] ?? "")) found.shift();
  // yq's `-f` is front matter, not a filter file.
  const filtered = rest.some((word) => word === "--from-file" || (word === "-f" && name === "jq"));
  return [...loaded, ...(filtered ? found : found.slice(1))];
}

const isInPlace = (name: string, args: ReadonlyArray<string>) =>
  args.some((word) =>
    name === "sed" ? /^(-[nEr]*i|--in-place)/.test(word) : /^-[a-zA-Z0-9]*i/.test(word),
  );

function readOperands(name: string, args: ReadonlyArray<string>): string[] {
  if (name === "jq" || name === "yq") return filterFiles(name, args);
  // An in-place edit prints nothing.
  if (name === "sed" && isInPlace(name, args)) return [];
  if (name === "curl") {
    return args.flatMap((word, index) => {
      const at = /(?:^|=)[@<](.+)$/.exec(word);
      if (at) return [at[1]!.split(";")[0]!];
      const flag = args[index - 1];
      return flag === "-T" || flag === "--upload-file" || flag === "-K" ? [word] : [];
    });
  }
  if (Object.hasOwn(SEARCHERS, name)) {
    const patternFlag = args.some((word) => /^(-e|-f|--regexp|--file|--expression)/.test(word));
    const found = operands(args, SEARCHERS[name]);
    return patternFlag ? found : found.slice(1);
  }
  const found = operands(args, READER_VALUED[name]);
  const copies = name === "cp" || name === "mv" || name === "scp" || name === "rsync";
  return copies && targetFlagIndex(args) === -1 ? found.slice(0, -1) : found;
}

const targetFlagIndex = (args: ReadonlyArray<string>) =>
  args.findIndex((word) => word === "-t" || word === "--target-directory");

/** The files a copy would write. */
function copyTargets(judge: Judge, args: ReadonlyArray<string>, cwd: string | undefined): string[] {
  const flag = targetFlagIndex(args);
  const found = operands(args, ["-t", "--target-directory", "-m", "-o", "-g"]);
  const destination = flag === -1 ? found.at(-1) : args[flag + 1];
  const sources = flag === -1 ? found.slice(0, -1) : found;
  if (destination === undefined) return [];
  let directory = false;
  try {
    directory = NodeFS.statSync(absolute(destination, judge.facts, cwd)).isDirectory();
  } catch {
    // A new file.
  }
  return directory
    ? sources.map((source) => `${destination}/${NodePath.basename(source)}`)
    : [destination];
}

/** `rm -rf .claude/*` empties the folder. A copy into `~/*` only adds to one. */
const emptied = (paths: string[]) => paths.map((path) => path.replace(/[/\\]\*+$/, ""));

function writeOperands(
  judge: Judge,
  name: string,
  args: ReadonlyArray<string>,
  cwd: string | undefined,
): string[] {
  switch (name) {
    case "tee":
    case "rm":
    case "rmdir":
    case "unlink":
    case "shred":
    case "touch":
    // The mode or owner is checked too: it is harmless as a path, and `-x` is not an operand.
    case "chmod":
    case "chown":
      return emptied(operands(args));
    case "truncate":
      return operands(args, ["-s", "-r"]);
    case "cp":
    case "ln":
    case "install":
    case "rsync":
      return copyTargets(judge, args, cwd);
    case "mv":
      return [...copyTargets(judge, args, cwd), ...emptied(operands(args).slice(0, -1))];
    case "dd":
      return args.filter((word) => word.startsWith("of=")).map((word) => word.slice(3));
    case "sed":
    case "perl": {
      if (!isInPlace(name, args)) return [];
      const scripted = args.some((word) => /^-[a-zA-Z]*[eEf]$|^--(expression|file)/.test(word));
      const found = operands(args, ["-e", "-E", "-f", "--expression", "--file"]);
      return scripted ? found : found.slice(1);
    }
    default:
      return [];
  }
}

async function checkRedirects(
  judge: Judge,
  redirects: ReadonlyArray<Redirection>,
  shell: Shell,
): Promise<DenyListVerdict> {
  for (const redirect of redirects) {
    if (redirect.type !== "Redirect" || redirect.target === undefined) continue;
    const { operator } = redirect;
    const target = redirect.target.value;
    if (operator === ">&" || operator === "<&") {
      if (/^(\d+-?|-)$/.test(target)) continue;
    }
    if (operator.includes("<")) {
      const verdict = checkRead(judge, target, shell.cwd);
      if (!verdict.allowed) return verdict;
    }
    if (operator.includes(">")) {
      const verdict = checkEdit(judge, target, shell.cwd);
      if (!verdict.allowed) return verdict;
    }
  }
  return ALLOWED;
}

async function checkWords(
  judge: Judge,
  words: ReadonlyArray<string>,
  stdin: ReadonlyArray<string>,
  shell: Shell,
  depth: number,
): Promise<DenyListVerdict> {
  const [program, ...given] = unwrap(words);
  if (program === undefined) return ALLOWED;
  // `--target-directory=out` is `-t out`.
  const args = given.flatMap((word) =>
    word.startsWith("--target-directory=") ? ["-t", word.slice(word.indexOf("=") + 1)] : [word],
  );
  const name = programName(program);
  const nested = (script: string) => checkScript(judge, script, { ...shell }, depth + 1);

  if (SHELLS.has(name)) {
    const flag = args.findIndex((word) => /^-[a-zA-Z]*c$/.test(word));
    const scripts = flag === -1 ? stdin : [operands(args.slice(flag + 1))[0] ?? ""];
    for (const script of scripts) {
      const verdict = await nested(script);
      if (!verdict.allowed) return verdict;
    }
    return ALLOWED;
  }
  if (name === "eval") return nested(args.join(" "));
  if (name === "find") {
    for (let index = 0; index < args.length; index += 1) {
      if (!/^-(exec|execdir|ok|okdir)$/.test(args[index]!)) continue;
      let end = index + 1;
      while (end < args.length && args[end] !== ";" && args[end] !== "+") end += 1;
      const verdict = await checkWords(judge, args.slice(index + 1, end), [], shell, depth);
      if (!verdict.allowed) return verdict;
      index = end;
    }
    return ALLOWED;
  }
  if (name === "cd" || name === "pushd") {
    const target = operands(args)[0] ?? "~";
    shell.cwd = target === "-" ? undefined : follow(judge, target, shell.cwd);
    return ALLOWED;
  }
  if (name === "git") return checkGit(judge, args, shell);
  if (judge.groups["destroy-infrastructure"] && destroys(name, args)) {
    return deny("destroy-infrastructure", `This \`${name}\` command destroys infrastructure.`);
  }
  // Copying a credential file onto another one, as in `cp .env ../worktree/`, shows nothing.
  let stays = false;
  if (name === "cp" || name === "mv") {
    const flag = targetFlagIndex(args);
    const targets = flag === -1 ? copyTargets(judge, args, shell.cwd) : [args[flag + 1] ?? ""];
    stays =
      targets.length > 0 && targets.every((target) => !checkRead(judge, target, shell.cwd).allowed);
  }
  if (READERS.has(name) && !stays) {
    for (const path of readOperands(name, args)) {
      const verdict = checkRead(judge, path, shell.cwd);
      if (!verdict.allowed) return verdict;
    }
  }
  for (const path of writeOperands(judge, name, args, shell.cwd)) {
    const verdict = checkEdit(judge, path, shell.cwd);
    if (!verdict.allowed) return verdict;
  }
  return ALLOWED;
}

async function checkNode(
  judge: Judge,
  node: unknown,
  shell: Shell,
  depth: number,
  seen: WeakSet<object>,
): Promise<DenyListVerdict> {
  if (typeof node !== "object" || node === null || seen.has(node)) return ALLOWED;
  seen.add(node);
  const { type } = node as { readonly type?: string };
  let scope = shell;

  if (type === "Command") {
    const command = node as Command;
    const redirected = await checkRedirects(judge, command.redirects, shell);
    if (!redirected.allowed) return redirected;
    if (command.name) {
      // `env X=1 git` parses `X=1` as an argument that is an assignment, not a word.
      const words = [
        command.name.value,
        ...command.args.map((arg) => (arg.type === "Word" ? arg.value : arg.text)),
      ];
      const stdin = command.redirects.flatMap((redirect) => {
        if (redirect.type === "HereDoc") return [redirect.body.text];
        return redirect.type === "HereString" && redirect.target ? [redirect.target.value] : [];
      });
      const verdict = await checkWords(judge, words, stdin, shell, depth);
      if (!verdict.allowed) return verdict;
    }
  } else if (type === "Redirected") {
    const { redirects } = node as Redirected;
    const verdict = await checkRedirects(judge, redirects, shell);
    if (!verdict.allowed) return verdict;
  } else if (type === "Subshell" || type === "CommandExpansion" || type === "ProcessSubstitution") {
    // A `cd` inside does not move the commands after it.
    scope = { cwd: shell.cwd, branches: shell.branches };
  }

  // unbash builds children such as Word.parts in lazy getters that Object.values skips; its
  // node classes list them all in toJSON.
  const { toJSON } = node as { toJSON?: () => object };
  for (const value of Object.values(toJSON ? toJSON.call(node) : node)) {
    if (typeof value !== "object") continue;
    const verdict = await checkNode(judge, value, scope, depth, seen);
    if (!verdict.allowed) return verdict;
  }
  return ALLOWED;
}

async function checkScript(
  judge: Judge,
  text: string,
  shell: Shell,
  depth: number,
): Promise<DenyListVerdict> {
  if (depth > MAX_DEPTH) return ALLOWED;
  // unbash reads \r as part of a word.
  const script = parse(text.replaceAll("\r\n", "\n"));
  return checkNode(judge, script.commands, shell, depth, new WeakSet());
}

export async function checkDenyList(
  action: DenyListAction,
  groups: DenyListSettings,
  facts: DenyListFacts,
): Promise<DenyListVerdict> {
  if (!Object.values(groups).some(Boolean)) return ALLOWED;
  const judge: Judge = {
    groups,
    facts,
    homes: forms(facts.homeDir, facts, undefined).map(lower),
    states: forms(facts.stateDir, facts, undefined).map(lower),
    night: [
      `${NodePath.dirname(facts.stateDir)}/workflows`,
      ...(facts.workflows === undefined ? [] : [facts.workflows]),
    ]
      .flatMap((folder) =>
        INSTALLED_FILES.flatMap((file) => forms(`${folder}${file}`, facts, undefined)),
      )
      .map(lower),
  };
  if (action.kind !== "command") {
    const check = action.kind === "read" ? checkRead : checkEdit;
    return check(judge, action.path, action.cwd);
  }
  const command =
    action.shell === "powershell" ? action.command.replaceAll("\\", "/") : action.command;
  return checkScript(judge, command, { cwd: action.cwd, branches: new Map() }, 0);
}
