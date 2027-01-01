import { thrownErrorMessage } from "@dume/client-runtime/errors";
import { squashAtomCommandFailure } from "@dume/client-runtime/state/runtime";
import {
  everythingStopped,
  runStopCounts,
  type StopOutcome,
  type StopServer,
} from "@dume/client-runtime/state/run-stop";
import type { EnvironmentId } from "@dume/contracts/baseSchemas";
import type { RunStop } from "@dume/contracts/runStop";
import { useAtomValue } from "@effect/atom-react";
import { part, plural, T, useGT, Var } from "gt-react";
import { useState } from "react";

import { runStopEnvironment } from "../../state/runStop";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { DialogWindow } from "../DialogWindow";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { closeRunStopDialog, stopSelectedServers, useRunStopStore } from "./runStopStore";

function useOutcomeLabel() {
  const gt = useGT();
  return (outcome: StopOutcome | undefined, server: StopServer): string => {
    if (outcome === undefined) {
      if (server.reach === "unreachable") return gt`Unreachable`;
      if (server.reach === "forbidden") return gt`No permission`;
      return server.reach === "outdated" ? gt`Needs an update` : "";
    }
    switch (outcome.state) {
      case "stopping":
        return gt`Stopping…`;
      case "stopped":
        return gt`Stopped`;
      case "notAsked":
        return gt`Not stopped`;
      case "unreachable":
        return gt`Unreachable, not stopped`;
      case "outdated":
        return gt`Needs an update, not stopped`;
      case "forbidden":
        return gt`No permission, not stopped`;
      case "timedOut":
        return gt`No answer yet`;
      case "partial":
        return gt`${plural(
          { n: outcome.failures },
          {
            one: part`Refusing new work, but ${{ n: outcome.failures }} item did not stop`,
            other: part`Refusing new work, but ${{ n: outcome.failures }} items did not stop`,
          },
        )}`;
      case "failed":
        return gt`Failed: ${{ message: outcome.message }}`;
    }
  };
}

function StopDialog({
  servers,
  outcomes,
}: {
  servers: ReadonlyArray<StopServer>;
  outcomes: ReadonlyMap<EnvironmentId, StopOutcome> | null;
}) {
  const gt = useGT();
  const outcomeLabel = useOutcomeLabel();
  const primary = servers.find((server) => server.isPrimary);
  const stop = (selected: ReadonlyArray<StopServer>) => {
    useRunStopStore.setState({ dialog: { kind: "stop", servers, outcomes: new Map() } });
    void stopSelectedServers(servers, new Set(selected.map((server) => server.environmentId)));
  };
  const answered = outcomes === null ? [] : [...outcomes.values()];
  const pending =
    outcomes !== null &&
    (outcomes.size < servers.length || answered.some((outcome) => outcome.state === "stopping"));
  return (
    <AlertDialogPopup>
      <AlertDialogHeader>
        <AlertDialogTitle>
          {outcomes === null ? (
            <T>Stop everything</T>
          ) : pending ? (
            <T>Stopping…</T>
          ) : everythingStopped(answered) ? (
            <T>All servers stopped</T>
          ) : (
            <T>Not every server is stopped</T>
          )}
        </AlertDialogTitle>
        <AlertDialogDescription>
          {outcomes === null ? (
            <T>Each server has its own stop. Which ones should stop?</T>
          ) : (
            <T>A stopped server starts nothing until you release it.</T>
          )}
        </AlertDialogDescription>
        <ul className="flex flex-col gap-1 pt-2 text-left text-sm">
          {servers.map((server) => (
            <li key={server.environmentId} className="flex justify-between gap-4">
              <bdi className="min-w-0 truncate">{server.label}</bdi>
              <span className="text-end text-muted-foreground">
                {outcomeLabel(outcomes?.get(server.environmentId), server)}
              </span>
            </li>
          ))}
        </ul>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogClose render={<Button variant="outline" />}>
          {outcomes === null ? gt`Cancel` : gt`Close`}
        </AlertDialogClose>
        {outcomes === null && primary ? (
          <Button variant="destructive-outline" onClick={() => stop([primary])}>
            <T>This machine</T>
          </Button>
        ) : null}
        {outcomes === null ? (
          <Button variant="destructive" onClick={() => stop(servers)}>
            <T>All servers</T>
          </Button>
        ) : null}
      </AlertDialogFooter>
    </AlertDialogPopup>
  );
}

function useReleaseSummary() {
  const gt = useGT();
  return (stop: RunStop): ReadonlyArray<string> => {
    const counts = runStopCounts(stop);
    if (counts === null) {
      return [
        gt`Schedules, webhooks, watches and workflows go on.`,
        gt`Stopped threads stay stopped until you continue them.`,
      ];
    }
    const { workflows, threads } = counts;
    return [
      workflows === 0
        ? gt`Schedules, webhooks and watches go on.`
        : gt`${plural(
            { n: workflows },
            {
              one: part`Schedules, webhooks, watches and ${{ n: workflows }} workflow go on.`,
              other: part`Schedules, webhooks, watches and ${{ n: workflows }} workflows go on.`,
            },
          )}`,
      ...(workflows === 0
        ? []
        : [gt`A workflow that was waiting on an agent pauses until you resume it.`]),
      threads === 0
        ? gt`No thread starts by itself.`
        : gt`${plural(
            { n: threads },
            {
              one: part`The ${{ n: threads }} thread stays stopped until you continue it.`,
              other: part`The ${{ n: threads }} threads stay stopped until you continue them.`,
            },
          )}`,
    ];
  };
}

function ReleaseDialog({ environmentId, label }: { environmentId: EnvironmentId; label: string }) {
  const summary = useReleaseSummary();
  const gt = useGT();
  const stop = useEnvironmentQuery(runStopEnvironment.state({ environmentId, input: {} })).data
    ?.stop;
  const allowed = useAtomValue(runStopEnvironment.release.permissionAtom(environmentId));
  const release = useAtomCommand(runStopEnvironment.release, { reportFailure: false });
  const [releasing, setReleasing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    setReleasing(true);
    setError(null);
    const result = await release({ environmentId, input: {} });
    setReleasing(false);
    if (result._tag === "Success") return closeRunStopDialog();
    setError(
      thrownErrorMessage(squashAtomCommandFailure(result)) ?? gt`The stop could not be released.`,
    );
  };
  return (
    <AlertDialogPopup>
      <AlertDialogHeader>
        <AlertDialogTitle>
          <T>
            Release <Var>{label}</Var>?
          </T>
        </AlertDialogTitle>
        <AlertDialogDescription>
          {stop ? summary(stop).join(" ") : gt`This server is no longer stopped.`}
        </AlertDialogDescription>
        {error ? <p className="text-sm text-error-foreground">{error}</p> : null}
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogClose render={<Button variant="outline" />}>
          <T>Cancel</T>
        </AlertDialogClose>
        <Button disabled={!stop || !allowed || releasing} onClick={() => void confirm()}>
          <T>Release</T>
        </Button>
      </AlertDialogFooter>
    </AlertDialogPopup>
  );
}

export function RunStopDialogHost() {
  const dialog = useRunStopStore((state) => state.dialog);
  return (
    <DialogWindow open={dialog !== null} onWindowClosed={closeRunStopDialog}>
      <AlertDialog
        open={dialog !== null}
        onOpenChange={(open) => {
          if (!open) closeRunStopDialog();
        }}
      >
        {dialog?.kind === "stop" ? (
          <StopDialog servers={dialog.servers} outcomes={dialog.outcomes} />
        ) : dialog?.kind === "release" ? (
          <ReleaseDialog environmentId={dialog.environmentId} label={dialog.label} />
        ) : null}
      </AlertDialog>
    </DialogWindow>
  );
}
