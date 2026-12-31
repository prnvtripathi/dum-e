import { runStopCounts } from "@dume/client-runtime/state/run-stop";
import type { EnvironmentId } from "@dume/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import { OctagonXIcon } from "lucide-react";
import { part, plural, T, useGT } from "gt-react";

import { isElectron } from "../../env";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { runStopEnvironment } from "../../state/runStop";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "../../workspaceTitlebar";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { openReleaseDialog } from "./runStopStore";

function ServerStopNotice({
  environmentId,
  label,
  named,
  titlebar,
}: {
  environmentId: EnvironmentId;
  label: string;
  /** Say which server, when there is more than one to mean. */
  named: boolean;
  /** At the top of a page, beside the window's own controls. */
  titlebar: boolean;
}) {
  const gt = useGT();
  const stop = useEnvironmentQuery(runStopEnvironment.state({ environmentId, input: {} })).data
    ?.stop;
  const allowed = useAtomValue(runStopEnvironment.release.permissionAtom(environmentId));
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  if (!stop) return null;

  const counts = runStopCounts(stop);
  const ended =
    counts === null
      ? []
      : [
          gt`${plural(
            { n: counts.threads },
            {
              one: part`${{ n: counts.threads }} thread stopped`,
              other: part`${{ n: counts.threads }} threads stopped`,
            },
          )}`,
          gt`${plural(
            { n: counts.heldMessages },
            {
              one: part`${{ n: counts.heldMessages }} message held`,
              other: part`${{ n: counts.heldMessages }} messages held`,
            },
          )}`,
          gt`${plural(
            { n: counts.workflows },
            {
              one: part`${{ n: counts.workflows }} workflow paused`,
              other: part`${{ n: counts.workflows }} workflows paused`,
            },
          )}`,
          ...(counts.failures === 0
            ? []
            : [
                gt`${plural(
                  { n: counts.failures },
                  {
                    one: part`${{ n: counts.failures }} did not stop`,
                    other: part`${{ n: counts.failures }} did not stop`,
                  },
                )}`,
              ]),
        ];
  const time = formatDayAwareTimestamp(stop.stoppedAt, timestampFormat);

  return (
    <div
      className={cn(
        "flex shrink-0 items-center py-1.5 pl-(--workspace-gutter-start) pr-(--workspace-gutter-end)",
        titlebar && "min-h-[var(--workspace-topbar-height)]",
        titlebar && COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
        titlebar && isElectron && "drag-region wco:pr-(--workspace-native-controls-inset)",
      )}
    >
      <div className="min-w-0 flex-1">
        <Alert variant="warning" size="compact">
          <OctagonXIcon />
          <AlertTitle>
            {named ? <bdi>{label}: </bdi> : null}
            {stop.unreadable ? (
              <T>The saved stop could not be read, so everything is treated as stopped.</T>
            ) : (
              gt`Stopped from ${{ device: stop.stoppedBy }}, ${{ time }}. Nothing will start.`
            )}
          </AlertTitle>
          {ended.length > 0 ? <AlertDescription>{ended.join(" · ")}</AlertDescription> : null}
          {allowed ? (
            <AlertAction>
              <Button
                size="xs"
                variant="outline"
                onClick={() => openReleaseDialog(environmentId, label)}
              >
                <T>Release…</T>
              </Button>
            </AlertAction>
          ) : null}
        </Alert>
      </div>
    </div>
  );
}

/** One notice for each connected server that is stopped. */
export function RunStopBanner({ titlebar = false }: { titlebar?: boolean }) {
  const { environments } = useEnvironments();
  return environments.map((environment) =>
    environment.connection.phase === "connected" &&
    environment.serverConfig?.environment.capabilities.runStop === true ? (
      <ServerStopNotice
        key={environment.environmentId}
        environmentId={environment.environmentId}
        label={environment.label}
        named={environments.length > 1}
        titlebar={titlebar}
      />
    ) : null,
  );
}
