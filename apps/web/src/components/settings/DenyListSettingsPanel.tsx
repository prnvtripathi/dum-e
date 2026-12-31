import { DenyListGroup } from "@dume/contracts/denyList";
import { useGT } from "gt-react";

import { Switch } from "../ui/switch";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function DenyListSettingsPanel() {
  const gt = useGT();
  const subsection = useSettingsSubsection();
  const { connectedEnvironments } = useSettingsScope();
  const supportedIds = connectedEnvironments
    .filter((environment) => environment.serverConfig?.environment.capabilities.denyList === true)
    .map((environment) => environment.environmentId);
  // Old servers decode as all on while blocking nothing, so they get no switches.
  const supported = supportedIds.length === connectedEnvironments.length;
  return (
    <SettingsPageContainer>
      <SettingsSection
        {...subsection("deny-list")}
        variant={supported ? "grouped" : "plain"}
        description={gt`Agents are blocked from these actions in every permission mode while the switch is on. This prevents accidents. It does not stop every route, such as a script that runs the command. It covers Claude, and support for other agents is being added.`}
      >
        {supported ? (
          DenyListGroup.literals.map((group) => <DenyListRow key={group} group={group} />)
        ) : (
          <SettingsScopeNotice inline target="environment" eligibleEnvironmentIds={supportedIds}>
            {gt`Update the selected environments to use the deny list, or choose a machine that supports it.`}
          </SettingsScopeNotice>
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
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
    "credential-files": gt`Blocks reading .env files, private SSH keys, cloud, GitHub, npm and .netrc credentials, agent login files and Dum-E's own secrets. .env.example, apps that load their own .env and files you hand over with a secret card still work.`,
    "agent-rules": gt`Blocks changing AGENTS.md, CLAUDE.md, settings and hooks in .claude, .codex and .opencode, and Git hooks. Reading them still works. Dum-E's own settings stay protected while any switch is on.`,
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
