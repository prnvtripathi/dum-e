import type {
  ProviderInstanceConfig,
  ProviderInstanceConfigMap,
} from "@dume/contracts/providerInstance";
import {
  ClaudeSettings,
  CodexSettings,
  resolveProviderInstanceEnabled,
} from "@dume/contracts/settings";
import { expandHomeVariable } from "@dume/provider-core/server/pathExpansion";
import * as HostProcess from "@dume/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { resolveClaudeHomePath } from "./Drivers/ClaudeHome.ts";
import { resolveCodexHomeLayout } from "./Drivers/CodexHomeLayout.ts";

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

export interface AgentHome {
  readonly agent: "claude" | "codex";
  readonly folder: string;
  /** Not the folder the agent uses by itself. */
  readonly configured: boolean;
}

/** The folder each enabled Claude and Codex account keeps its own files in, one entry a folder. */
export const agentHomes = Effect.fn("agentHomes")(function* (
  providerInstances: ProviderInstanceConfigMap,
) {
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  // An instance's own environment can move its home, as it does when Dum-E starts the agent.
  const variable = (instance: ProviderInstanceConfig, name: string) => {
    const value = instance.environment?.findLast((entry) => entry.name === name)?.value;
    return (
      (typeof value === "string" ? expandHomeVariable(name, value, home) : env[name])?.trim() ?? ""
    );
  };
  const found = new Map<string, AgentHome>();
  const add = (each: AgentHome) => {
    const key = `${each.agent} ${each.configured} ${each.folder}`;
    if (!found.has(key)) found.set(key, each);
  };
  for (const instance of Object.values(providerInstances)) {
    if (!resolveProviderInstanceEnabled(instance)) continue;
    if (instance.driver === "claudeAgent") {
      const config = decodeClaudeSettings(instance.config ?? {});
      if (Option.isNone(config)) continue;
      const configDir = variable(instance, "CLAUDE_CONFIG_DIR");
      add({
        agent: "claude",
        folder: yield* resolveClaudeHomePath(config.value, { CLAUDE_CONFIG_DIR: configDir }),
        configured: config.value.homePath.trim().length > 0 || configDir.length > 0,
      });
    }
    if (instance.driver === "codex") {
      const config = decodeCodexSettings(instance.config ?? {});
      if (Option.isNone(config)) continue;
      const codexHome = variable(instance, "CODEX_HOME");
      // Managed Codex keeps its configured shared home and sets CODEX_HOME itself at launch.
      const settings =
        config.value.setupMode !== "managed" &&
        config.value.homePath.trim().length === 0 &&
        codexHome.length > 0
          ? { ...config.value, homePath: codexHome }
          : config.value;
      // A shadow home links what the shared home holds.
      const layout = yield* resolveCodexHomeLayout(settings);
      add({ agent: "codex", folder: layout.sharedHomePath, configured: true });
    }
  }
  return [...found.values()];
});
