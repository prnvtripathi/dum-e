import type { GitPushSecretScan } from "@dume/contracts/git";

import type { DecisionInput } from "./DecisionLog.ts";

const describe = (args: ReadonlyArray<string>, matches: GitPushSecretScan["matches"]) =>
  [
    `git ${args.join(" ")}`,
    ...matches.map(
      (match) =>
        `${match.kind}  ${match.path ?? "commit message"}:${match.line}  commit ${match.commit}`,
    ),
  ].join("\n");

export const pushBlockedDecision = (
  cwd: string,
  args: ReadonlyArray<string>,
  scan: GitPushSecretScan,
): DecisionInput => ({
  kind: "push",
  outcome: "blocked",
  action: describe(args, scan.matches),
  rule: "Secret scan",
  actor: { kind: "rule", name: "Secret scan" },
  cwd,
});

export const pushAnywayDecision = (
  cwd: string,
  args: ReadonlyArray<string>,
  matches: GitPushSecretScan["matches"],
): DecisionInput => ({
  kind: "push",
  outcome: "pushed_anyway",
  action: describe(args, matches),
  rule: "Secret scan",
  cwd,
});
