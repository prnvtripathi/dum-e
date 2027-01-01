// The night in full, opened from its card: pull requests in merge order, what happened in charts,
// and each task's checks, findings and proof. And the approval text, with Start.
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@dume/contracts/baseSchemas";
import type { NightReport, NightReportEarlier, NightReportTask } from "@dume/contracts/workflow";
import { part, plural, T, useGT } from "gt-react";
import { useState, type ReactNode } from "react";

import { useAssetUrlState } from "../../assets/assetUrls";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

interface Entry {
  readonly task: NightReportTask;
  readonly outcome: "ready" | "tested" | "decision" | "failed" | "skipped" | "unknown";
}

/** Every task of the night, in its own order. */
const entries = (night: NightReport): ReadonlyArray<Entry> =>
  [
    ...night.ready.map((task) => ({ task, outcome: "ready" as const })),
    ...(night.tested ?? []).map((task) => ({ task, outcome: "tested" as const })),
    ...night.needsDecision.flatMap(({ task }) =>
      task === undefined ? [] : [{ task, outcome: "decision" as const }],
    ),
    ...night.failed.map((task) => ({ task, outcome: "failed" as const })),
    ...night.didNotRun.map((task) => ({ task, outcome: "skipped" as const })),
    ...night.unknown.map((task) => ({ task, outcome: "unknown" as const })),
  ].toSorted((left, right) => (left.task.number ?? 0) - (right.task.number ?? 0));

const FILL: Record<Entry["outcome"], string> = {
  ready: "bg-success",
  tested: "bg-primary",
  decision: "bg-warning",
  failed: "bg-destructive",
  skipped: "bg-muted-foreground",
  unknown: "bg-border",
};

function useOutcomeNames(): Record<Entry["outcome"], string> {
  const gt = useGT();
  return {
    ready: gt`Ready`,
    tested: gt`Tested`,
    decision: gt`Needs a decision`,
    failed: gt`Failed`,
    skipped: gt`Did not run`,
    unknown: gt`Status unknown`,
  };
}

const name = (task: NightReportTask, fallback: string) =>
  `${task.number === undefined ? "" : `${task.number}. `}${task.title || fallback}`;

const clock = new Intl.DateTimeFormat("en", { hour: "2-digit", minute: "2-digit" });

export function ReportDialog(props: { environmentId: EnvironmentId; night: NightReport }) {
  return (
    <Dialog>
      <DialogTrigger render={<Button variant="outline" size="sm" className="self-start" />}>
        <T>Open report</T>
      </DialogTrigger>
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            <T>Night report</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <Report {...props} />
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });

/** A line for a night before the last one, which opens its report. */
export function EarlierNight(props: { environmentId: EnvironmentId; night: NightReportEarlier }) {
  const gt = useGT();
  const { night, environmentId } = props;
  const date = day.format(Date.parse(night.endedAt));
  const line = [
    date,
    gt`${{ ready: night.ready }} ready`,
    night.needsDecision > 0
      ? gt`${plural(
          { count: night.needsDecision },
          {
            one: part`${{ count: night.needsDecision }} needs you`,
            other: part`${{ count: night.needsDecision }} need you`,
          },
        )}`
      : null,
    night.trial ? gt`trial` : null,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <Dialog>
      <DialogTrigger
        render={
          <button
            type="button"
            className="rounded-sm text-start outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          />
        }
      >
        {line}
      </DialogTrigger>
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{gt`Night report, ${{ date }}`}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <EarlierReport environmentId={environmentId} runId={night.runId} />
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

/** Mounted only while its dialog is open, so a night is read only when someone asks for it. */
function EarlierReport({ environmentId, runId }: { environmentId: EnvironmentId; runId: string }) {
  const query = useEnvironmentQuery(
    serverEnvironment.nightReport({ environmentId, input: { runId } }),
  );
  const night = query.data?.night;
  if (night) return <Report environmentId={environmentId} night={night} />;
  return (
    <p className="text-muted-foreground text-sm">
      {query.error !== null || query.data !== null ? (
        <T>This report could not be read.</T>
      ) : (
        <T>Loading report</T>
      )}
    </p>
  );
}

function Report({ environmentId, night }: { environmentId: EnvironmentId; night: NightReport }) {
  const gt = useGT();
  const tasks = entries(night);
  // A need comes before what needs it, so the night's order is an order they can merge in.
  const mergeable = tasks.filter(
    ({ task, outcome }) => outcome === "ready" && task.pullRequest !== undefined,
  );
  return (
    <>
      {mergeable.length > 0 ? (
        <Part title={gt`Pull requests, in merge order`}>
          <ol className="list-decimal ps-5">
            {mergeable.map(({ task }) => (
              <li key={task.pullRequest!.url} className="min-w-0 break-words">
                <a
                  href={task.pullRequest!.url}
                  target="_blank"
                  rel="noreferrer"
                  className="underline-offset-2 hover:underline"
                >
                  {task.title || gt`Untitled task`}
                </a>
              </li>
            ))}
          </ol>
        </Part>
      ) : null}
      <Outcomes tasks={tasks} />
      <Timeline tasks={tasks} />
      <Sizes tasks={tasks} />
      {night.usage ? <UsageThrough usage={night.usage} /> : null}
      <Part title={gt`Tasks`}>
        {tasks.map((entry) => (
          <TaskDetail
            key={`${entry.task.number}:${entry.task.title}`}
            environmentId={environmentId}
            {...entry}
          />
        ))}
      </Part>
    </>
  );
}

function Part(props: { title: string; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-2 text-sm">
      <h3 className="font-medium">{props.title}</h3>
      {props.children}
    </section>
  );
}

/** One bar for the whole night, with each part counted beside it. */
function Outcomes({ tasks }: { tasks: ReadonlyArray<Entry> }) {
  const gt = useGT();
  const names = useOutcomeNames();
  const parts = (Object.keys(FILL) as Array<Entry["outcome"]>).flatMap((outcome) => {
    const count = tasks.filter((entry) => entry.outcome === outcome).length;
    return count === 0 ? [] : [{ outcome, count }];
  });
  if (parts.length === 0) return null;
  return (
    <Part title={gt`Outcomes`}>
      <div aria-hidden className="flex h-3 gap-0.5 overflow-hidden rounded-sm">
        {parts.map(({ outcome, count }) => (
          <div key={outcome} className={FILL[outcome]} style={{ flexGrow: count }} />
        ))}
      </div>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground text-xs">
        {parts.map(({ outcome, count }) => (
          <li key={outcome} className="flex items-center gap-1.5">
            <span aria-hidden className={`size-2 rounded-xs ${FILL[outcome]}`} />
            {names[outcome]} <span className="tabular-nums">{count}</span>
          </li>
        ))}
      </ul>
    </Part>
  );
}

/** A label, a track, and a value: one row of the charts below. */
function Row(props: { label: string; value: string; children: ReactNode }) {
  return (
    <li className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-center gap-2 text-xs">
      <span className="truncate" dir="auto">
        {props.label}
      </span>
      <span aria-hidden className="relative h-2 rounded-sm bg-muted">
        {props.children}
      </span>
      <span className="text-muted-foreground tabular-nums">{props.value}</span>
    </li>
  );
}

function Timeline({ tasks }: { tasks: ReadonlyArray<Entry> }) {
  const gt = useGT();
  const ran = tasks.filter((entry) => entry.task.time !== undefined);
  if (ran.length === 0) return null;
  const from = Math.min(...ran.map((entry) => entry.task.time!.from));
  const span = Math.max(1, Math.max(...ran.map((entry) => entry.task.time!.to)) - from);
  return (
    <Part title={gt`Timeline`}>
      <ul className="flex flex-col gap-1">
        {ran.map(({ task, outcome }) => (
          <Row
            key={`${task.number}:${task.title}`}
            label={name(task, gt`Untitled task`)}
            value={`${clock.format(task.time!.from)}–${clock.format(task.time!.to)}`}
          >
            <span
              className={`absolute inset-y-0 min-w-1 rounded-sm ${FILL[outcome]}`}
              style={{
                left: `${((task.time!.from - from) / span) * 100}%`,
                width: `${((task.time!.to - task.time!.from) / span) * 100}%`,
              }}
            />
          </Row>
        ))}
      </ul>
    </Part>
  );
}

function Sizes({ tasks }: { tasks: ReadonlyArray<Entry> }) {
  const gt = useGT();
  const sized = tasks.filter((entry) => entry.task.size !== undefined);
  if (sized.length === 0) return null;
  const most = Math.max(
    1,
    ...sized.map((entry) => entry.task.size!.added + entry.task.size!.removed),
  );
  return (
    <Part title={gt`Change size (lines added and removed)`}>
      <ul className="flex flex-col gap-1">
        {sized.map(({ task }) => (
          <Row
            key={`${task.number}:${task.title}`}
            label={name(task, gt`Untitled task`)}
            value={`+${task.size!.added} -${task.size!.removed}`}
          >
            <span className="absolute inset-0 flex gap-0.5">
              <span
                className="rounded-sm bg-success"
                style={{ width: `${(task.size!.added / most) * 100}%` }}
              />
              <span
                className="rounded-sm bg-destructive"
                style={{ width: `${(task.size!.removed / most) * 100}%` }}
              />
            </span>
          </Row>
        ))}
      </ul>
    </Part>
  );
}

/** Each account's 5-hour window as the night read it, placed by when. */
function UsageThrough({ usage }: { usage: NonNullable<NightReport["usage"]> }) {
  const gt = useGT();
  const from = usage[0]!.at;
  const span = Math.max(1, usage.at(-1)!.at - from);
  const accounts = [...new Set(usage.map((reading) => reading.account))];
  return (
    <Part title={gt`5-hour limit used through the night`}>
      {accounts.map((account) => {
        const readings = usage.filter((reading) => reading.account === account);
        const first = readings[0]!.percent;
        const last = readings.at(-1)!.percent;
        return (
          <figure key={account} className="flex flex-col gap-1">
            <figcaption className="text-muted-foreground text-xs">
              {account}: <span className="tabular-nums">{gt`${first}% to ${last}%`}</span>
            </figcaption>
            <div className="relative me-1.5 h-16 border-b">
              {readings.map((reading) => (
                <Tooltip key={`${reading.at}:${reading.percent}`}>
                  <TooltipTrigger
                    render={
                      <span
                        tabIndex={0}
                        className="absolute bottom-0 w-1.5 rounded-t-sm bg-primary"
                        style={{
                          left: `${((reading.at - from) / span) * 100}%`,
                          height: `${Math.min(100, Math.max(1, reading.percent))}%`,
                        }}
                      />
                    }
                  />
                  <TooltipPopup>
                    {clock.format(reading.at)}: {reading.percent}%
                  </TooltipPopup>
                </Tooltip>
              ))}
            </div>
          </figure>
        );
      })}
    </Part>
  );
}

function TaskDetail({
  environmentId,
  task,
  outcome,
}: Entry & { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const names = useOutcomeNames();
  return (
    <div className="flex min-w-0 flex-col gap-1 border-t pt-2">
      <p className="break-words font-medium" dir="auto">
        {name(task, gt`Untitled task`)}
      </p>
      <p className="flex items-center gap-1.5 text-muted-foreground text-xs">
        <span aria-hidden className={`size-2 rounded-xs ${FILL[outcome]}`} />
        {names[outcome]}
      </p>
      {task.detail ? (
        <p className="break-words text-muted-foreground" dir="auto">
          {task.detail}
        </p>
      ) : null}
      <Lines title={gt`Checks`} lines={task.checks} />
      <Lines
        title={gt`Bugs found`}
        lines={task.tests
          ?.filter((test) => !test.ok)
          .map((test) => (test.detail ? `${test.what}: ${test.detail}` : test.what))}
      />
      <Lines
        title={gt`Worked`}
        lines={task.tests?.filter((test) => test.ok).map((test) => test.what)}
      />
      <Lines title={gt`Review findings`} lines={task.findings} />
      {task.proof ? (
        <div className="flex min-w-0 flex-col gap-2">
          {task.proof.note ? (
            <p className="break-words text-muted-foreground text-xs" dir="auto">
              {task.proof.note}
            </p>
          ) : null}
          {task.proof.files.map((file) => (
            <ProofFile
              key={file.path}
              environmentId={environmentId}
              threadId={task.proof!.threadId as ThreadId}
              kind={file.kind}
              path={file.path}
              title={task.title}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function Lines({ title, lines }: { title: string; lines: ReadonlyArray<string> | undefined }) {
  if (lines === undefined || lines.length === 0) return null;
  return (
    <div className="text-xs">
      <p className="text-muted-foreground">{title}</p>
      <ul className="list-disc ps-5">
        {lines.map((line) => (
          <li key={line} className="break-words" dir="auto">
            {line}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ProofFile(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  kind: "screenshot" | "recording";
  path: string;
  title: string;
}) {
  const gt = useGT();
  const asset = useAssetUrlState(props.environmentId, {
    _tag: "media-file",
    threadId: props.threadId,
    path: props.path,
  });
  if (asset._tag !== "Success") {
    return (
      <p className="text-muted-foreground text-xs">
        {asset._tag === "Loading" ? (
          <T>Loading proof</T>
        ) : (
          <T>This proof file could not be opened.</T>
        )}
      </p>
    );
  }
  return props.kind === "screenshot" ? (
    <img
      src={asset.url}
      alt={gt`Screenshot of ${props.title}`}
      loading="lazy"
      className="max-w-full rounded-md border"
    />
  ) : (
    <video src={asset.url} controls preload="metadata" className="max-w-full rounded-md border" />
  );
}

/** What a waiting night asks, read in full before it is started. */
export function StartDialog(props: {
  environmentId: EnvironmentId;
  runId: string;
  start: NonNullable<NightReport["start"]>;
  onAnswered: () => void;
}) {
  const gt = useGT();
  const { environmentId } = props;
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const [sending, setSending] = useState(false);
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const answer = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "start night",
    reportFailure: false,
  });
  const send = async (choice: "Start" | "Cancel") => {
    setSending(true);
    setFailed(false);
    const result = await answer({
      environmentId,
      input: { runId: props.runId, name: props.start.name, choice },
    });
    setSending(false);
    if (result._tag === "Failure") {
      setFailed(true);
      return;
    }
    setOpen(false);
    props.onAnswered();
  };
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button size="sm" className="self-start" />}>
        <T>Read and start</T>
      </DialogTrigger>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>Start the night</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <ChatMarkdown text={props.start.body} cwd={undefined} className="text-sm" />
          {failed ? (
            <p role="alert" className="text-destructive text-sm">
              <T>That could not be sent. Try again from Workflows.</T>
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={sending || !canAnswer}
            onClick={() => void send("Cancel")}
          >
            {gt`Cancel the night`}
          </Button>
          <Button disabled={sending || !canAnswer} onClick={() => void send("Start")}>
            <T>Start</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
