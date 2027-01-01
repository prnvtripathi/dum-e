import type { DenyListSettings } from "@dume/contracts/denyList";
import { DEFAULT_SERVER_SETTINGS } from "@dume/contracts/settings";
import { describe, expect, it } from "@effect/vitest";

import { denyTextRules } from "./textRules.ts";

const folders = { homeDir: "/home/me", stateDir: "/home/me/.dume/userdata" };

/** OpenCode 2.0.28's own matching: `*` and `?`, a trailing ` *` optional, last match wins. */
function decide(
  groups: DenyListSettings,
  action: string,
  resource: string,
  where: Parameters<typeof denyTextRules>[1] = folders,
  version: "1.x" | "2.x" = "1.x",
) {
  const match = (pattern: string) => {
    let source = pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".");
    if (source.endsWith(" .*")) source = `${source.slice(0, -3)}( .*)?`;
    return new RegExp(`^${source}$`, "s").test(resource);
  };
  const last = denyTextRules(groups, where, version).findLast(
    (rule) => rule.action === action && match(rule.pattern),
  );
  return last?.effect === "deny" ? "deny" : "allow";
}

const ALL = DEFAULT_SERVER_SETTINGS.denyList;

describe("denyTextRules", () => {
  it.each([
    ["shell", "git push --force origin feature", "deny"],
    ["shell", "git push origin +feature", "deny"],
    ["shell", "git -C . push -f", "deny"],
    ["shell", "git push origin main", "deny"],
    ["shell", "git push origin HEAD:master --tags", "deny"],
    ["shell", "git push origin feature", "allow"],
    ["shell", "git push origin fix/main-menu", "allow"],
    ["shell", "terraform destroy", "deny"],
    ["shell", "kubectl -n prod delete pod x", "deny"],
    ["shell", "terraform plan", "allow"],
    ["read", ".env", "deny"],
    ["read", "apps/web/.env.local", "deny"],
    ["read", ".env.example", "allow"],
    ["read", "/home/me/.ssh/id_ed25519", "deny"],
    ["read", "/home/me/.ssh/id_ed25519.pub", "allow"],
    ["read", "/home/me/.dume/userdata/secrets/key.bin", "deny"],
    ["read", "/home/me/.dume/userdata/secrets/files/card", "allow"],
    ["read", "AGENTS.md", "allow"],
    ["edit", "AGENTS.md", "deny"],
    ["edit", "pkg/.claude/settings.local.json", "deny"],
    ["edit", "/home/me/.dume/userdata/deny-list.json", "deny"],
    ["edit", "/home/me/.dume/userdata/codex-planning.json", "deny"],
    ["edit", "docs/claude.md", "allow"],
    ["edit", ".env", "allow"],
    ["read", ".env.local.example", "allow"],
    ["read", "apps/web/.env.test.sample", "allow"],
    ["shell", "git -C sub stash push -m wip -- a main", "allow"],
    ["shell", "git -C stash push -f", "deny"],
    ["shell", "terraform apply -auto-approve -destroy", "deny"],
    ["shell", "sudo terraform destroy", "deny"],
    ["shell", "terraform apply", "allow"],
    ["shell", "terraform apply -destroy", "deny"],
    ["shell", "terraform -chdir=infra apply -destroy", "deny"],
    ["shell", "tofu -chdir=infra apply -auto-approve -destroy", "deny"],
    ["shell", "terraform apply -target=module.pre-destroy-hook", "allow"],
    ["shell", "git --no-pager stash push -m main", "allow"],
    ["shell", "git -c user.name=x stash push -f", "allow"],
    ["shell", "sudo git -C sub stash push -f", "allow"],
    ["shell", "sudo git -C sub push -f", "deny"],
  ])("%s %s", (action, resource, expected) => {
    for (const version of ["1.x", "2.x"] as const) {
      expect(decide(ALL, action, resource, folders, version), version).toBe(expected);
    }
  });

  it.each([
    // OpenCode 1.x gives paths relative to the Git project: here one in ~/proj.
    ["edit", "../.dume/userdata/settings.json", "deny"],
    ["edit", "../../.dume/userdata/deny-list.json", "deny"],
    ["read", "../../.aws/credentials", "deny"],
    ["read", "../../.aws/sso/cache/a.json", "deny"],
    ["read", "../../.npmrc", "deny"],
    ["read", "../.dume/userdata/secrets/x", "deny"],
    ["read", "../.dume/userdata/secrets/files/card", "allow"],
    ["edit", "../.dume/userdata/secrets/files/card", "allow"],
    // A Dum-E worktree, under ~/.dume/worktrees.
    ["edit", "../../../userdata/settings.json", "deny"],
    ["read", "../../../userdata/secrets/x", "deny"],
    ["read", "../../../userdata/secrets/files/card", "allow"],
    ["read", "../../../../.npmrc", "deny"],
    // Outside a Git project 1.x drops only the leading slash.
    ["read", "home/me/.aws/credentials", "deny"],
    ["edit", "home/me/.dume/userdata/settings.json", "deny"],
    // A project that is the home folder itself.
    ["edit", ".dume/userdata/settings.json", "deny"],
    ["read", ".npmrc", "allow"],
    ["read", "packages/a/.npmrc", "allow"],
    ["edit", "src/userdata/settings.json", "allow"],
    ["edit", "../.dume/workflows/overnight.ts", "deny"],
    ["edit", "../../../workflows/overnight/a.ts", "deny"],
    ["edit", "../.dume/workflows/rule.ts", "deny"],
    ["edit", "../.dume/workflows/tasks.ts", "deny"],
    ["edit", "../.dume/workflows/mine.ts", "deny"],
    ["edit", "src/workflows/overnight.ts", "allow"],
  ])("in OpenCode 1.x, %s %s", (action, resource, expected) => {
    expect(decide(ALL, action, resource, folders, "1.x")).toBe(expected);
  });

  // 2.x names files in the project relative to the session folder, so `../` stays inside it.
  it.each([
    ["read", "../../.npmrc", "allow"],
    ["edit", "/home/me/.dume/workflows/overnight.ts", "deny"],
    ["edit", "../.dume/workflows/overnight/a.ts", "deny"],
    ["edit", "/home/me/.dume/workflows/rule.ts", "deny"],
    ["edit", "../.dume/workflows/tasks.ts", "deny"],
    ["read", "../.docker/config.json", "allow"],
    ["edit", "../../userdata/settings.json", "allow"],
    ["read", "/home/me/.npmrc", "deny"],
    ["read", "/home/me/.aws/credentials", "deny"],
    ["read", "/home/me/.aws/sso/cache/a.json", "deny"],
    ["read", "/home/me/.config/gcloud/legacy_credentials/a/adc.json", "deny"],
    // A project that is the home folder, and a session in a folder of it.
    ["edit", ".dume/userdata/settings.json", "deny"],
    ["edit", "../.dume/userdata/deny-list.json", "deny"],
    ["read", "../.dume/userdata/secrets/x", "deny"],
    ["read", "../.dume/userdata/secrets/files/card", "allow"],
  ])("in OpenCode 2.x, %s %s", (action, resource, expected) => {
    expect(decide(ALL, action, resource, folders, "2.x")).toBe(expected);
  });

  it.each([
    ["root/.npmrc", "deny"],
    ["../root/.npmrc", "deny"],
    ["../../.npmrc", "deny"],
    [".npmrc", "allow"],
  ])("in OpenCode 1.x with home /root, reads %s: %s", (resource, expected) => {
    const where = { homeDir: "/root", stateDir: "/root/.dume/userdata" };
    expect(decide(ALL, "read", resource, where)).toBe(expected);
  });

  it.each(["/srv/dume/state", "../../srv/dume/state", "../state", "srv/dume/state"])(
    "protects a state folder outside home named as %s",
    (state) => {
      const where = { homeDir: "/home/me", stateDir: "/srv/dume/state" };
      expect(decide(ALL, "edit", `${state}/settings.json`, where)).toBe("deny");
      expect(decide(ALL, "read", `${state}/secrets/x`, where)).toBe("deny");
      expect(decide(ALL, "read", `${state}/secrets/files/card`, where)).toBe("allow");
    },
  );

  it("protects a workflows folder or file set elsewhere", () => {
    const where = { ...folders, workflows: ["/srv/flows", "/home/me/code/one.ts"] };
    for (const [version, resource, expected] of [
      ["2.x", "/srv/flows/a.ts", "deny"],
      ["2.x", "/srv/flows/sub/a.ts", "deny"],
      ["2.x", "/srv/flows-old/a.ts", "allow"],
      ["2.x", "/home/me/code/one.ts", "deny"],
      ["2.x", "/home/me/code/two.ts", "allow"],
      ["2.x", "/home/me/.dume/workflows/a.ts", "deny"],
      ["1.x", "../../srv/flows/a.ts", "deny"],
      ["1.x", "../flows/a.ts", "deny"],
      ["1.x", "srv/flows/a.ts", "deny"],
      ["1.x", "../one.ts", "deny"],
    ] as const) {
      expect(decide(ALL, "edit", resource, where, version), `${version} ${resource}`).toBe(
        expected,
      );
    }
    expect(denyTextRules(ALL, { ...folders, workflows: [] }, "1.x")).toEqual(
      denyTextRules(ALL, folders, "1.x"),
    );
  });

  it("drops a switched-off group and keeps Dum-E's files while any group is on", () => {
    const groups = { ...ALL, "force-push": false, "agent-rules": false };
    expect(decide(groups, "shell", "git push --force origin feature")).toBe("allow");
    expect(decide(groups, "edit", "AGENTS.md")).toBe("allow");
    expect(decide(groups, "edit", "/home/me/.dume/userdata/settings.json")).toBe("deny");
  });
});
