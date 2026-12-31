import { DEFAULT_SERVER_SETTINGS, type RunLimitsSettings } from "@dume/contracts/settings";
import { useGT } from "gt-react";

import { useEnvironments } from "../../state/environments";
import { Switch } from "../ui/switch";
import { IntervalSecondsField } from "./IntervalSecondsField";
import { isConnectedWithConfig } from "./scopedSettings";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

type RunLimit = keyof RunLimitsSettings;

/** What a limit that is off starts at when switched on. */
const ON_VALUES: RunLimitsSettings = {
  workingMinutes: DEFAULT_SERVER_SETTINGS.runLimits.workingMinutes,
  turns: DEFAULT_SERVER_SETTINGS.runLimits.turns,
  tokens: 5_000_000,
  agents: DEFAULT_SERVER_SETTINGS.runLimits.agents,
};

export function RunLimitsSettingsSection() {
  const gt = useGT();
  const subsection = useSettingsSubsection();
  const { connectedEnvironments, targets } = useSettingsScope();
  const { environments } = useEnvironments();
  // Old servers would show the defaults while limiting nothing, so they get no controls.
  const outdated = connectedEnvironments.some((environment) => !supportsRunLimits(environment));
  if (targets.length === 0) return null;
  const eligibleIds = environments
    .filter((environment) => isConnectedWithConfig(environment) && supportsRunLimits(environment))
    .map((environment) => environment.environmentId);
  return (
    <SettingsSection
      {...subsection("run-limits")}
      variant={outdated ? "plain" : "grouped"}
      description={gt`Caps on work nobody is watching. Time, turns and tokens count for each thread from your last message in it. Sending a message starts them again.`}
    >
      {outdated ? (
        <SettingsScopeNotice inline target="environment" eligibleEnvironmentIds={eligibleIds}>
          {gt`Update the selected environments to use run limits.`}
        </SettingsScopeNotice>
      ) : (
        <>
          <RunLimitRow
            limit="workingMinutes"
            searchId="run-limit-time"
            description={gt`Minutes an agent may work, not counting time it waits for your answer or approval. At the limit the thread is stopped.`}
          />
          <RunLimitRow
            limit="turns"
            searchId="run-limit-turns"
            description={gt`Turns that may start without you, such as wake-ups, continuations and messages from agents or schedules.`}
          />
          <RunLimitRow
            limit="tokens"
            searchId="run-limit-tokens"
            description={gt`Input and output tokens, cached input included, checked before a turn starts. Claude, Codex and OpenCode report them. Antigravity and other agents may not, and unreported use is not counted.`}
          />
          <RunLimitRow
            limit="agents"
            searchId="run-limit-agents"
            description={gt`Agents running at once on this server, delegated ones included. Over the limit, new starts are refused and background follow-ups wait.`}
          />
        </>
      )}
    </SettingsSection>
  );
}

function supportsRunLimits(environment: {
  readonly serverConfig: {
    readonly environment: { readonly capabilities: { readonly runLimits?: boolean } };
  } | null;
}) {
  return environment.serverConfig?.environment.capabilities.runLimits === true;
}

function RunLimitRow({
  limit,
  searchId,
  description,
}: {
  limit: RunLimit;
  searchId: "run-limit-time" | "run-limit-turns" | "run-limit-tokens" | "run-limit-agents";
  description: string;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { targets } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const setting = searchableSetting(searchId);
  const value = settings.runLimits[limit];
  const fallback = DEFAULT_SERVER_SETTINGS.runLimits[limit];
  const mixed = targets.some(
    (target) => target.settings.runLimits[limit] !== targets[0]!.settings.runLimits[limit],
  );
  const save = (next: number, options?: { readonly onFailed: () => void }) =>
    updateSettings({ runLimits: { [limit]: next } }, options);
  return (
    <SettingsRow
      serverScoped
      {...setting}
      settingKeys={["runLimits"]}
      settingField={limit}
      mixed={mixed}
      description={description}
      resetAction={
        value !== fallback ? (
          <SettingResetButton
            ariaLabel={gt`Reset ${{ setting: setting.title }} to default`}
            onClick={() => save(fallback)}
          />
        ) : null
      }
      control={
        <div className="flex items-center gap-3">
          {!mixed && value > 0 ? (
            <IntervalSecondsField
              labels={{
                decrease: gt`Lower the limit`,
                input: setting.title,
                increase: gt`Raise the limit`,
              }}
              value={value}
              min={1}
              step={limit === "tokens" ? 100_000 : 1}
              onCommit={save}
            />
          ) : null}
          <Switch
            mixed={mixed}
            checked={!mixed && value > 0}
            onCheckedChange={(checked) => save(checked ? ON_VALUES[limit] : 0)}
            aria-label={gt`Limit: ${{ setting: setting.title }}`}
          />
        </div>
      }
    />
  );
}
