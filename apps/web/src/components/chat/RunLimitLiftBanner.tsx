import { thrownErrorMessage } from "@dume/client-runtime/errors";
import type { EnvironmentThreadShell } from "@dume/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@dume/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { msg, useMessages } from "gt-react";
import { TimerIcon, TimerOffIcon } from "lucide-react";

import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentSupportsRunLimitLift } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { runLimitLiftEnvironment, useSetRunLimitLift } from "../../state/runLimitLift";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

/** At a time or turn limit, offers a day without them. While lifted, says until when. */
export function useRunLimitLiftBannerItem(
  shell: Pick<EnvironmentThreadShell, "environmentId" | "id"> | null,
): ComposerBannerStackItem | null {
  const m = useMessages();
  const environmentId = shell?.environmentId ?? null;
  const supported = useEnvironmentSupportsRunLimitLift(environmentId);
  const allowed = useAtomValue(runLimitLiftEnvironment.set.permissionAtom(environmentId));
  const { data } = useEnvironmentQuery(
    shell !== null && supported && allowed
      ? runLimitLiftEnvironment.state({
          environmentId: shell.environmentId,
          input: { threadId: shell.id },
        })
      : null,
  );
  const until = data?.until ?? null;
  const over = useDeadlinePassed(until === null ? null : Date.parse(until));
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const setLift = useSetRunLimitLift();
  if (shell === null || data === null) return null;

  const change = async (on: boolean) => {
    const result = await setLift({ environmentId: shell.environmentId, threadId: shell.id }, on);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not change the limits")),
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      }),
    );
  };
  if (until !== null && !over) {
    return {
      id: `run-limit-lift:${shell.id}`,
      variant: "info",
      icon: <TimerOffIcon />,
      title: m(
        msg`No time or turn limit until ${{ time: formatUpcomingTimestamp(until, timestampFormat, undefined, undefined, m) }}`,
      ),
      actions: (
        <Button size="xs" variant="ghost" onClick={() => void change(false)}>
          {m(msg("Turn off"))}
        </Button>
      ),
    };
  }
  if (data.reached !== "time" && data.reached !== "turns") return null;
  return {
    id: `run-limit-reached:${shell.id}`,
    variant: "warning",
    icon: <TimerIcon />,
    title:
      data.reached === "time" ? m(msg("Working time limit reached")) : m(msg("Turn limit reached")),
    actions: (
      <Button size="xs" variant="outline" onClick={() => void change(true)}>
        {m(msg("No time or turn limit for 24 hours"))}
      </Button>
    ),
  };
}
