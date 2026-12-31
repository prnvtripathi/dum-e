// The deny list for agents that only match text (OpenCode). The patterns miss variants the matcher
// catches: a push naming no branch, combined flags, and most shell commands that read or write files.
import type { DenyListSettings } from "@dume/contracts/denyList";
import type { DenyTextRule } from "@dume/provider-core/server/ProviderHost";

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
    "terraform apply *-destroy*",
    "tofu apply *-destroy*",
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

/** `git push …` also matches a stash made from another folder, which pushes nothing. */
const NOT_A_PUSH = ["git -C * stash push *"];

/**
 * OpenCode 2.x names a file outside the session folder by its absolute path. 1.x names it relative
 * to the Git project (`../../…`), or outside one without the leading slash. These are all the 1.x
 * names of `parent/inside`.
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
  folders: { readonly homeDir: string; readonly stateDir: string },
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
  /** A file of Dum-E's, however OpenCode may name it. */
  const own = (file: string) => [
    `${state}/${file}`,
    ...relativeNames(parent, `${folder}/${file}`),
    // From a project that is the home folder. A state folder elsewhere has no such name.
    ...(state.startsWith(`${home}/`) ? [`${state.slice(home.length + 1)}/${file}`] : []),
  ];
  return [
    ...(["force-push", "protected-branches", "destroy-infrastructure"] as const).flatMap((group) =>
      groups[group]
        ? rules(
            "shell",
            "deny",
            SHELL[group].flatMap((pattern) => [pattern, `sudo ${pattern}`]),
          )
        : [],
    ),
    ...(groups["force-push"] || groups["protected-branches"]
      ? rules("shell", "except", NOT_A_PUSH)
      : []),
    ...(credentials
      ? rules("read", "deny", [
          ...ENV_FILES,
          "*.ssh/*",
          "*.credentials.json",
          "*.codex*/auth.json",
          "*opencode/auth.json",
          ...HOME_CREDENTIALS.flatMap((entry) => [entry, `${entry}/*`]).flatMap((entry) => [
            `${home}/${entry}`,
            ...relativeNames(home, entry),
          ]),
          ...own("secrets/*"),
        ])
      : []),
    ...(groups["agent-rules"] ? rules("edit", "deny", RULE_FILES) : []),
    ...(anyGroup
      ? rules("edit", "deny", ["settings.json", "deny-list.json", "secrets/*"].flatMap(own))
      : []),
    ...(credentials
      ? rules("read", "except", [...ENV_READABLE, ...SSH_READABLE, ...own("secrets/files/*")])
      : []),
    ...(anyGroup ? rules("edit", "except", own("secrets/files/*")) : []),
  ];
}
