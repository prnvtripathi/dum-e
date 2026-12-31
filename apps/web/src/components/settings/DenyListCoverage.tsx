import {
  type DenyListCell,
  denyListCell,
  denyListNotes,
} from "@dume/client-runtime/state/deny-list";
import { useAtomValue } from "@effect/atom-react";
import { DenyListGroup } from "@dume/contracts/denyList";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import { denyListEnvironment } from "../../state/denyList";
import type { EnvironmentPresentation } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { Badge } from "../ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { SettingsLoadingNotice, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const BADGE_VARIANTS = {
  blocked: "success",
  partly: "warning",
  "not-enforced": "error",
  unchecked: "outline",
  off: "secondary",
} as const satisfies Record<DenyListCell["state"], string>;

/** What Dum-E can enforce for each agent on one machine, live while the page is open. */
export function DenyListCoverage({
  environment,
  showLabel,
}: {
  environment: EnvironmentPresentation;
  showLabel: boolean;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const result = useAtomValue(
    denyListEnvironment.status({ environmentId: environment.environmentId, input: {} }),
  );
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environment.environmentId));
  // A stream that failed keeps its last value, which may no longer be true.
  const failed = AsyncResult.isFailure(result);
  const snapshot = failed ? null : AsyncResult.getOrElse(result, () => null);
  const serverConfig = environment.serverConfig;
  if (serverConfig === null) return null;
  const switches = serverConfig.settings.denyList;
  const names = new Map(
    deriveProviderInstanceEntries(providers ?? []).map((entry) => [
      entry.instanceId,
      entry.displayName,
    ]),
  );
  // The server lists a rebuilt instance last, which would move rows while the page is open.
  const rows = (snapshot?.providers ?? [])
    .map((row) => ({ ...row, name: names.get(row.instanceId) ?? row.instanceId }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const labels: Record<DenyListCell["state"], string> = {
    blocked: gt`Blocked`,
    partly: gt`Partly`,
    "not-enforced": gt`Not enforced`,
    unchecked: gt`Not checked yet`,
    off: gt`Off`,
  };
  const groupTitle = (group: DenyListGroup) => searchableSetting(`deny-list-${group}`).title;
  return (
    <SettingsSection
      title={showLabel ? gt`Enforced on ${environment.label}` : gt`What is enforced`}
      variant="plain"
      description={gt`What Dum-E can block for each agent on this machine. Off means the switch is off.`}
    >
      {failed ? (
        <p className="text-sm text-muted-foreground">
          <T>Could not read what is enforced.</T>
        </p>
      ) : snapshot === null ? (
        <SettingsLoadingNotice />
      ) : (
        <div className="space-y-4">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{gt`Agent`}</TableHead>
                {DenyListGroup.literals.map((group) => (
                  <TableHead key={group}>
                    <span className="block min-w-20 whitespace-normal">{groupTitle(group)}</span>
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.instanceId}>
                  <TableHead scope="row">
                    <span className="block max-w-40 whitespace-normal wrap-break-word">
                      <bdi>{row.name}</bdi>
                    </span>
                  </TableHead>
                  {DenyListGroup.literals.map((group) => {
                    const { state } = denyListCell(row.status, group, switches);
                    return (
                      <TableCell key={group}>
                        <Badge variant={BADGE_VARIANTS[state]}>{labels[state]}</Badge>
                      </TableCell>
                    );
                  })}
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <dl className="space-y-2 px-3 text-xs sm:px-4">
            {rows.map((row) => {
              const notes =
                row.status === null
                  ? DenyListGroup.literals.some((group) => switches[group])
                    ? [
                        {
                          reason: gt`Not checked yet. Start a turn with this agent to check it.`,
                          groups: [],
                        },
                      ]
                    : []
                  : denyListNotes(row.status, switches);
              if (notes.length === 0) return null;
              return (
                <div key={row.instanceId}>
                  <dt className="font-medium">
                    <bdi>{row.name}</bdi>
                  </dt>
                  {notes.map(({ reason, groups }) => (
                    <dd key={reason} className="text-muted-foreground">
                      {groups.length > 0 && groups.length < DenyListGroup.literals.length
                        ? `${groups.map(groupTitle).join(", ")}: `
                        : null}
                      {reason}
                    </dd>
                  ))}
                </div>
              );
            })}
          </dl>
        </div>
      )}
    </SettingsSection>
  );
}
