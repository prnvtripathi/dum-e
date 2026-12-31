import type { DenyListSettings } from "@dume/contracts/denyList";
import { DEFAULT_SERVER_SETTINGS } from "@dume/contracts/settings";
import { describe, expect, it } from "@effect/vitest";

import { denyTextRules } from "./textRules.ts";

const folders = { homeDir: "/home/me", stateDir: "/home/me/.dume/userdata" };

/** OpenCode 2.0.28's own matching: `*` and `?`, a trailing ` *` optional, last match wins. */
function decide(groups: DenyListSettings, action: string, resource: string) {
  const match = (pattern: string) => {
    let source = pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".");
    if (source.endsWith(" .*")) source = `${source.slice(0, -3)}( .*)?`;
    return new RegExp(`^${source}$`, "s").test(resource);
  };
  const last = denyTextRules(groups, folders).findLast(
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
    ["read", "/home/me/.aws/credentials", "deny"],
    ["read", "/home/me/.dume/userdata/secrets/key.bin", "deny"],
    ["read", "/home/me/.dume/userdata/secrets/files/card", "allow"],
    ["read", "AGENTS.md", "allow"],
    ["edit", "AGENTS.md", "deny"],
    ["edit", "pkg/.claude/settings.local.json", "deny"],
    ["edit", "/home/me/.dume/userdata/deny-list.json", "deny"],
    ["edit", "docs/claude.md", "allow"],
    ["edit", ".env", "allow"],
  ])("%s %s", (action, resource, expected) => {
    expect(decide(ALL, action, resource)).toBe(expected);
  });

  it("drops a switched-off group and keeps Dum-E's files while any group is on", () => {
    const groups = { ...ALL, "force-push": false, "agent-rules": false };
    expect(decide(groups, "shell", "git push --force origin feature")).toBe("allow");
    expect(decide(groups, "edit", "AGENTS.md")).toBe("allow");
    expect(decide(groups, "edit", "/home/me/.dume/userdata/settings.json")).toBe("deny");
  });
});
