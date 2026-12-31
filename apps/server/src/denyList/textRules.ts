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
const ENV_READABLE = ["example", "sample", "template", "dist", "defaults"].map(
  (suffix) => `*.env.${suffix}`,
);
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
  return [
    ...(["force-push", "protected-branches", "destroy-infrastructure"] as const).flatMap((group) =>
      groups[group] ? rules("shell", "deny", SHELL[group]) : [],
    ),
    ...(credentials
      ? rules("read", "deny", [
          ...ENV_FILES,
          "*.ssh/*",
          "*.credentials.json",
          "*.codex*/auth.json",
          "*opencode/auth.json",
          ...HOME_CREDENTIALS.flatMap((entry) => [`${home}/${entry}`, `${home}/${entry}/*`]),
          `${state}/secrets/*`,
        ])
      : []),
    ...(groups["agent-rules"] ? rules("edit", "deny", RULE_FILES) : []),
    ...(anyGroup
      ? rules("edit", "deny", [
          `${state}/settings.json`,
          `${state}/deny-list.json`,
          `${state}/secrets/*`,
        ])
      : []),
    ...(credentials
      ? rules("read", "except", [...ENV_READABLE, ...SSH_READABLE, `${state}/secrets/files/*`])
      : []),
    ...(anyGroup ? rules("edit", "except", [`${state}/secrets/files/*`]) : []),
  ];
}
