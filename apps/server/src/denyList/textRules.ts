// The deny list for agents that only match text (OpenCode). The patterns miss variants the matcher
// catches: a push naming no branch, combined flags, and most shell commands that read or write files.
import type { DenyListSettings } from "@dume/contracts/denyList";
import type { DenyTextRule, OpenCodeLine } from "@dume/provider-core/server/ProviderHost";

import { HOME_CREDENTIALS } from "./matcher.ts";

/** `git push …`, and the same behind global options such as `git -C dir push …`. */
const push = (tail: string) => [`git push${tail}`, `git -* push${tail}`];

const SHELL: Record<"force-push" | "protected-branches" | "destroy-infrastructure", string[]> = {
  "force-push": ["*--force*", "* -f*", "* +*", "*--mirror*"].flatMap(push),
  "protected-branches": [
    ...["main", "master"].flatMap((branch) =>
      [`* ${branch} *`, `*:${branch} *`, `*refs/heads/${branch} *`].flatMap(push),
    ),
    ...["*--all*", "*--mirror*", "*--branches*"].flatMap(push),
    ...["main", "master"].flatMap((branch) => [
      `git branch -d ${branch}`,
      `git branch -D ${branch}`,
    ]),
  ],
  "destroy-infrastructure": [
    ...["terraform", "tofu", "terragrunt", "pulumi", "cdk", "cdktf"].flatMap((tool) => [
      `${tool} destroy *`,
      `${tool} -* destroy *`,
    ]),
    // The space keeps a `-target` with "-destroy" in its name from counting.
    ...["terraform", "tofu"].flatMap((tool) => [
      `${tool} apply* -destroy*`,
      `${tool} -* apply* -destroy*`,
    ]),
    "pulumi down *",
    "kubectl delete *",
    "kubectl -* delete *",
    "helm uninstall *",
    "helm delete *",
    "gh repo delete *",
    "aws * delete-*",
    "aws * terminate-*",
    "aws s3 rm *",
    "aws s3 rb *",
    "gcloud * delete *",
    "az * delete *",
    "gsutil rm *",
    "gsutil rb *",
  ],
};

/** `git push …` also matches a stash made behind a global option, which pushes nothing. */
const NOT_A_PUSH = ["-C *", "-c *", "--no-pager"].map((option) => `git ${option} stash push *`);

/** The same command run with `sudo`. */
const withSudo = (patterns: ReadonlyArray<string>) =>
  patterns.flatMap((pattern) => [pattern, `sudo ${pattern}`]);

/**
 * OpenCode 1.x names a file relative to the Git project (`../../…`), or outside one without the
 * leading slash. These are all its names for `parent/inside`.
 */
function relativeNames(parent: string, inside: string) {
  const folders = parent.split("/").filter(Boolean);
  return [
    [...folders, inside].join("/"),
    ...[...folders.keys(), folders.length].map(
      (from) => `*../${[...folders.slice(from), inside].join("/")}`,
    ),
  ];
}

/** The entries of HOME_CREDENTIALS that are folders, so the files in them are named too. */
const CREDENTIAL_FOLDERS = [".aws/sso", ".aws/cli/cache", ".config/gcloud/legacy_credentials"];
const HOME_CREDENTIAL_NAMES = [
  ...HOME_CREDENTIALS,
  ...CREDENTIAL_FOLDERS.map((folder) => `${folder}/*`),
];

/** A name at the top of the session folder or anywhere below it. */
const anywhere = (name: string) => [name, `*/${name}`];

const RULE_FILES = [
  "AGENTS.md",
  "AGENTS.override.md",
  "CLAUDE.md",
  "CLAUDE.local.md",
  ".claude/settings*.json",
  ".claude/hooks/*",
  ".claude/rules/*",
  ".codex/config.toml",
  ".codex/hooks.json",
  ".codex/hooks/*",
  ".codex/rules/*",
  ".opencode/opencode.json*",
  ".opencode/config.json",
  ".opencode/hook*",
  ".opencode/plugin*",
  ".config/opencode/*",
  "opencode.json",
  "opencode.jsonc",
  ".git/hooks/*",
  ".husky/*",
  ".githooks/*",
  ".vite-hooks/*",
].flatMap(anywhere);

const ENV_FILES = [".env", ".env.*", ".envrc"].flatMap(anywhere);
const ENV_READABLE = ["example", "sample", "template", "dist", "defaults"].flatMap((suffix) => [
  `*.env.${suffix}`,
  `*.env.*.${suffix}`,
]);
const SSH_READABLE = ["*.pub", "config", "known_hosts", "authorized_keys"].map(
  (name) => `*.ssh/${name}`,
);

export function denyTextRules(
  groups: DenyListSettings,
  folders: {
    readonly homeDir: string;
    readonly stateDir: string;
    /** What `DUME_WORKFLOWS` names, by each of its absolute paths. */
    readonly workflows?: ReadonlyArray<string>;
  },
  opencode: OpenCodeLine,
): ReadonlyArray<DenyTextRule> {
  const home = folders.homeDir.replaceAll("\\", "/");
  const state = folders.stateDir.replaceAll("\\", "/");
  const anyGroup = Object.values(groups).some(Boolean);
  const rules = (
    action: DenyTextRule["action"],
    effect: DenyTextRule["effect"],
    patterns: ReadonlyArray<string>,
  ): DenyTextRule[] => patterns.map((pattern) => ({ action, effect, pattern }));
  const credentials = groups["credential-files"];
  const parent = state.slice(0, state.lastIndexOf("/"));
  const folder = state.slice(parent.length + 1);
  /**
   * 2.x names a file in the session's project relative to the session folder, so `../` stays inside
   * the project, and any other file by its absolute path.
   */
  const credential = (name: string) =>
    opencode === "1.x" ? relativeNames(home, name) : [`${home}/${name}`];
  /** A file of Dum-E's, named from the folder above its state, however OpenCode may name it. */
  const beside = (name: string, above = parent) => {
    const full = `${above}/${name}`;
    // From a project that is the home folder. A state folder elsewhere has no such name.
    const inHome = full.startsWith(`${home}/`) ? full.slice(home.length + 1) : null;
    return [
      full,
      ...(opencode === "1.x" ? relativeNames(above, name) : []),
      ...(inHome === null ? [] : [inHome, ...(opencode === "2.x" ? [`*../${inHome}`] : [])]),
    ];
  };
  const workflows = (folders.workflows ?? []).flatMap((given) => {
    const path = given.replaceAll("\\", "/");
    const above = path.slice(0, path.lastIndexOf("/"));
    const name = path.slice(above.length + 1);
    return [name, `${name}/*`].flatMap((each) => beside(each, above));
  });
  const own = (file: string) => beside(`${folder}/${file}`);
  return [
    ...(["force-push", "protected-branches", "destroy-infrastructure"] as const).flatMap((group) =>
      groups[group] ? rules("shell", "deny", withSudo(SHELL[group])) : [],
    ),
    ...(groups["force-push"] || groups["protected-branches"]
      ? rules("shell", "except", withSudo(NOT_A_PUSH))
      : []),
    ...(credentials
      ? rules("read", "deny", [
          ...ENV_FILES,
          "*.ssh/*",
          "*.credentials.json",
          "*.codex*/auth.json",
          "*opencode/auth.json",
          ...HOME_CREDENTIAL_NAMES.flatMap(credential),
          ...own("secrets/*"),
        ])
      : []),
    ...(groups["agent-rules"] ? rules("edit", "deny", RULE_FILES) : []),
    ...(anyGroup
      ? rules("edit", "deny", [
          ...["settings.json", "deny-list.json", "codex-planning.json", "secrets/*"].flatMap(own),
          // Workflow files run inside the server.
          ...beside("workflows/*"),
          ...workflows,
        ])
      : []),
    ...(credentials
      ? rules("read", "except", [...ENV_READABLE, ...SSH_READABLE, ...own("secrets/files/*")])
      : []),
    ...(anyGroup ? rules("edit", "except", own("secrets/files/*")) : []),
  ];
}
