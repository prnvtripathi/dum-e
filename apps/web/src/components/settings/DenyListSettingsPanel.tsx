import { DenyListGroup } from "@dume/contracts/denyList";
import { T, useGT } from "gt-react";

import { useEnvironments } from "../../state/environments";
import { Switch } from "../ui/switch";
import { DenyListCoverage } from "./DenyListCoverage";
import { isConnectedWithConfig } from "./scopedSettings";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SettingsLoadingNotice,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function DenyListSettingsPanel() {
  const gt = useGT();
  const subsection = useSettingsSubsection();
  const { connectedEnvironments, targets, configPending } = useSettingsScope();
  const { environments } = useEnvironments();
  // Old servers decode as all on while blocking nothing, so they get no switches.
  const outdated = connectedEnvironments.some((environment) => !supportsDenyList(environment));
  // With no target the switches would show the defaults, not any machine's values.
  const known = targets.length > 0;
  // Older servers cannot say what they enforce, so they get no table.
  const covered = connectedEnvironments.filter(
    (environment) => environment.serverConfig?.environment.capabilities.denyListStatus === true,
  );
  const eligibleIds = environments
    .filter((environment) => isConnectedWithConfig(environment) && supportsDenyList(environment))
    .map((environment) => environment.environmentId);
  return (
    <SettingsPageContainer>
      <SettingsSection
        {...subsection("deny-list")}
        variant={known && !outdated ? "grouped" : "plain"}
        description={gt`Agents are blocked from these actions in every permission mode while the switch is on. This prevents accidents. It does not stop every route, such as a script that runs the command, and not every agent can be covered. Tools from MCP servers are not checked.`}
      >
        {outdated ? (
          <SettingsScopeNotice inline target="environment" eligibleEnvironmentIds={eligibleIds}>
            {eligibleIds.length > 0
              ? gt`Update the selected environments to use the deny list, or choose a machine that supports it.`
              : gt`Update the selected environments to use the deny list.`}
          </SettingsScopeNotice>
        ) : known ? (
          DenyListGroup.literals.map((group) => <DenyListRow key={group} group={group} />)
        ) : configPending ? (
          <SettingsLoadingNotice />
        ) : (
          <p className="text-sm text-muted-foreground">
            <T>Reconnect the selected environment to see its deny list.</T>
          </p>
        )}
      </SettingsSection>
      {covered.map((environment) => (
        <DenyListCoverage
          key={environment.environmentId}
          environment={environment}
          showLabel={connectedEnvironments.length > 1}
        />
      ))}
    </SettingsPageContainer>
  );
}

function supportsDenyList(environment: {
  readonly serverConfig: {
    readonly environment: { readonly capabilities: { readonly denyList?: boolean } };
  } | null;
}) {
  return environment.serverConfig?.environment.capabilities.denyList === true;
}

function DenyListRow({ group }: { group: DenyListGroup }) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { targets } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const setting = searchableSetting(`deny-list-${group}`);
  const mixed = targets.some(
    (target) => target.settings.denyList[group] !== targets[0]!.settings.denyList[group],
  );
  const descriptions: Record<DenyListGroup, string> = {
    "force-push": gt`Blocks git push with --force, -f, --force-with-lease or +branch. Normal pushes still work.`,
    "protected-branches": gt`Blocks pushing to or deleting main, master or the repository's default branch, including a plain git push while on one. Pushing other branches and opening pull requests still work.`,
    "destroy-infrastructure": gt`Blocks destroy in terraform, tofu, pulumi and cdk, kubectl delete, helm uninstall, delete and terminate commands in aws, gcloud and az, and gh repo delete. Plan, apply and read commands still work.`,
    "credential-files": gt`Blocks reading .env files, agent login files, Dum-E's own secrets, and these in the home folder: private keys in ~/.ssh, the .npmrc, and cloud, GitHub and .netrc credentials. .env.example, a project's .npmrc, keys kept elsewhere, apps that load their own .env and files you hand over with a secret card still work.`,
    "agent-rules": gt`Blocks changing AGENTS.md, CLAUDE.md, settings and hooks in .claude, .codex and .opencode, and Git hooks. Reading them still works. Dum-E's own settings and your workflow files stay protected while any switch is on.`,
  };
  return (
    <SettingsRow
      serverScoped
      {...setting}
      managedPaths={[`denyList.${group}`]}
      description={descriptions[group]}
      status={mixed ? gt`Mixed across selected environments` : undefined}
      control={
        <Switch
          mixed={mixed}
          checked={!mixed && settings.denyList[group]}
          onCheckedChange={(checked) => updateSettings({ denyList: { [group]: Boolean(checked) } })}
          aria-label={setting.title}
        />
      }
    />
  );
}
