import type { DenyTextRule } from "@dume/provider-core/server/ProviderHost";

type Effect = "allow" | "ask" | "deny";

/**
 * The deny list's rules with OpenCode's effects, to go after `mode`, since the last match wins. An
 * exception only gives back what the mode already said, so it never turns an ask into an allow.
 */
export const openCodeDenyRules = (
  rules: ReadonlyArray<DenyTextRule>,
  mode: ReadonlyArray<{
    readonly action: string;
    readonly resource: string;
    readonly effect: Effect;
  }>,
) =>
  rules.map(({ action, pattern, effect }) => ({
    action,
    resource: pattern,
    effect:
      effect === "deny"
        ? ("deny" as const)
        : (mode.findLast(
            (rule) =>
              (rule.action === action || rule.action === "*") &&
              (rule.resource === "*" || rule.resource === pattern),
          )?.effect ?? "allow"),
  }));
