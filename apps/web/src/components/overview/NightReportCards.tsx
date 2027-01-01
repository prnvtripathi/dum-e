import { useAtomValue } from "@effect/atom-react";
import { normalizeProjectPathForComparison } from "@dume/client-runtime/state/projects";
import type { EnvironmentId, ThreadId } from "@dume/contracts/baseSchemas";
import type {
  NightReport,
  NightReportDecision,
  NightReportEarlier,
  NightReportTask,
} from "@dume/contracts/workflow";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect, useEffectEvent, type ReactNode } from "react";

import { useApiPriceText } from "../../lib/apiPrice";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Badge } from "../ui/badge";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { EarlierNight, ReportDialog, StartDialog } from "./NightReportDetail";

const LINK =
  "rounded-sm outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

interface Project {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
}

/**
 * Last night on each machine that had one. Each card asks its own server, so a slow or
 * unreachable one holds back only itself.
 */
export function NightReportCards({ project }: { project: Project | null }) {
  const { environments } = useEnvironments();
  const shown = project
    ? environments.filter((entry) => entry.environmentId === project.environmentId)
    : environments;
  return shown.map((entry) => (
    <EnvironmentNightReport
      key={entry.environmentId}
      environmentId={entry.environmentId}
      machine={environments.length > 1 ? entry.label : undefined}
      projectPath={project?.workspaceRoot}
    />
  ));
}

function EnvironmentNightReport(props: {
  environmentId: EnvironmentId;
  machine: string | undefined;
  projectPath: string | undefined;
}) {
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  if (config?.environment.capabilities.nightReport !== true) return null;
  return <NightReportQuery {...props} />;
}

function NightReportQuery({
  environmentId,
  machine,
  projectPath,
}: Parameters<typeof EnvironmentNightReport>[0]) {
  const query = useEnvironmentQuery(serverEnvironment.nightReport({ environmentId, input: {} }));
  const refresh = useEffectEvent(query.refresh);
  // oxlint-disable-next-line dume/no-unreasoned-state-sync -- asks again when the window is focused
  useEffect(() => {
    const onFocus = () => refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  const night = query.data?.night;
  if (!night) return null;
  // A night that never stored its project cannot be told apart, so it is shown under each.
  const belongs = (ran: { readonly projectPath?: string }) =>
    projectPath === undefined ||
    ran.projectPath === undefined ||
    normalizeProjectPathForComparison(ran.projectPath) ===
      normalizeProjectPathForComparison(projectPath);
  const earlier = night.earlier?.filter(belongs) ?? [];
  return (
    <>
      {belongs(night) ? (
        <NightCard
          environmentId={environmentId}
          night={night}
          machine={machine}
          onAnswered={query.refresh}
        />
      ) : null}
      {earlier.length > 0 ? (
        <EarlierNights environmentId={environmentId} nights={earlier} machine={machine} />
      ) : null}
    </>
  );
}

function EarlierNights(props: {
  environmentId: EnvironmentId;
  nights: ReadonlyArray<NightReportEarlier>;
  machine: string | undefined;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-1 px-3 text-sm">
      <h2 className="font-medium text-xs">
        <T>Earlier nights</T>
        {props.machine ? <span className="text-muted-foreground"> · {props.machine}</span> : null}
      </h2>
      <ul className="flex min-w-0 flex-col gap-1 text-muted-foreground">
        {props.nights.map((night) => (
          <li key={night.runId} className="min-w-0">
            <EarlierNight environmentId={props.environmentId} night={night} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function NightCard(props: {
  environmentId: EnvironmentId;
  night: NightReport;
  machine: string | undefined;
  onAnswered: () => void;
}) {
  const gt = useGT();
  const { night, environmentId } = props;
  const folder = night.projectPath?.split(/[/\\]/).findLast(Boolean);
  const title = folder ? gt`Last night in ${folder}` : gt`Last night`;
  const run = { env: environmentId, run: night.runId };
  const rows = (tasks: ReadonlyArray<NightReportTask>, ready = false) =>
    tasks.map((task, index) => (
      <li key={`${task.number}:${task.threadId}:${task.title}`} className="min-w-0">
        <TaskRow
          environmentId={environmentId}
          task={task}
          reviewFirst={ready && index === 0 && tasks.length > 1}
        />
      </li>
    ));
  return (
    <section
      aria-label={title}
      className="flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-3 text-sm"
    >
      <header className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <h2 className="min-w-0 truncate font-medium">
            <Link to="/workflows" search={run} className={LINK}>
              {title}
            </Link>
          </h2>
          {night.trial ? <Badge variant="warning">{gt`Trial`}</Badge> : null}
          {props.machine ? <Badge variant="secondary">{props.machine}</Badge> : null}
        </div>
        <Facts night={night} />
      </header>
      <StateLine environmentId={environmentId} night={night} />
      {night.used ? <Used used={night.used} /> : null}
      {night.written ? (
        <p className="break-words text-muted-foreground" dir="auto">
          {night.written}{" "}
          <span className="text-xs">
            <T>(written by a model)</T>
          </span>
        </p>
      ) : null}
      <Group title={gt`Needs a decision`} count={night.needsDecision.length}>
        {night.needsDecision.map((decision) => (
          <Decision
            key={`${decision.kind}:${decision.task?.number}:${decision.task?.title}:${decision.text}`}
            environmentId={environmentId}
            runId={night.runId}
            decision={decision}
          />
        ))}
      </Group>
      <Group title={gt`Ready`} count={night.ready.length}>
        {rows(night.ready, true)}
      </Group>
      <Group title={gt`Failed`} count={night.failed.length}>
        {rows(night.failed)}
      </Group>
      <Group title={gt`Tested`} count={night.tested?.length ?? 0}>
        {rows(night.tested ?? [])}
      </Group>
      <Group title={gt`Did not run`} count={night.didNotRun.length}>
        {rows(night.didNotRun)}
      </Group>
      <Group title={gt`Status unknown`} count={night.unknown.length}>
        {rows(night.unknown)}
      </Group>
      {night.start ? (
        <StartDialog
          environmentId={environmentId}
          runId={night.runId}
          start={night.start}
          onAnswered={props.onAnswered}
        />
      ) : null}
      {night.ready.length + night.failed.length + night.didNotRun.length > 0 ||
      night.tested !== undefined ||
      night.needsDecision.some((decision) => decision.task !== undefined) ? (
        <ReportDialog environmentId={environmentId} night={night} />
      ) : null}
    </section>
  );
}

const tokens = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

/** One line: the totals and the week. Each model and account is in its tooltip. */
function Used({ used }: { used: NonNullable<NightReport["used"]> }) {
  const gt = useGT();
  const amount = useApiPriceText();
  // A night saved before prices has none, and it is not worked out again.
  const price = used.price;
  const sum = (of: "inputTokens" | "cachedInputTokens" | "outputTokens") =>
    tokens.format(used.models.reduce((total, model) => total + model[of], 0));
  const counted = gt`${sum("inputTokens")} in (${sum("cachedInputTokens")} cached), ${sum("outputTokens")} out`;
  const name = used.models.length === 1 ? used.models[0]!.model : null;
  const weeks = used.limits?.map((limit) => `${limit.before}→${limit.after}%`).join(", ");
  const parts = [
    used.models.length === 0
      ? null
      : used.atLeast
        ? gt`Used at least ${counted}`
        : gt`Used ${counted}`,
    price === undefined
      ? null
      : price.usd === null || (price.atLeast && price.usd < 0.01)
        ? gt`API price unknown`
        : gt`${{ price: amount(price.usd, price.atLeast) }} at API prices`,
    weeks ? gt`week ${weeks}` : null,
    name,
  ].filter(Boolean);
  const detail = [
    ...used.models.map(
      (model) =>
        gt`${model.model}: ${tokens.format(model.inputTokens)} in (${tokens.format(model.cachedInputTokens)} cached), ${tokens.format(model.outputTokens)} out`,
    ),
    ...(used.limits ?? []).map(
      (limit) => gt`${limit.account} weekly limit: ${limit.before}% to ${limit.after}%`,
    ),
  ];
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <p className="break-words text-muted-foreground text-xs tabular-nums" tabIndex={0} />
        }
      >
        {parts.join(" · ")}
      </TooltipTrigger>
      <TooltipPopup>
        {detail.map((line) => (
          <p key={line}>{line}</p>
        ))}
      </TooltipPopup>
    </Tooltip>
  );
}

/** The night's branch, and whether it and the default branch are where they were. */
function Facts({ night }: { night: NightReport }) {
  const gt = useGT();
  const { branch } = night;
  const facts = [
    branch?.merged === true ? gt`merged` : branch?.merged === false ? gt`not merged` : null,
    branch?.at === "gone"
      ? gt`branch deleted`
      : branch?.at === "changed"
        ? gt`branch changed since the night`
        : branch?.at === "unknown"
          ? gt`branch could not be read`
          : null,
    night.main === "unchanged"
      ? gt`main unchanged`
      : night.main === "not_confirmed"
        ? gt`main not confirmed unchanged`
        : null,
    night.nothingCombined ? gt`nothing combined` : null,
  ].filter(Boolean);
  if (!branch && facts.length === 0) return null;
  return (
    <p className="flex min-w-0 flex-wrap gap-x-2 text-muted-foreground text-xs">
      {branch ? <span className="min-w-0 break-all font-mono">{branch.name}</span> : null}
      {facts.length > 0 ? <span>{facts.join(" · ")}</span> : null}
    </p>
  );
}

function StateLine({ environmentId, night }: { environmentId: EnvironmentId; night: NightReport }) {
  const gt = useGT();
  const number = night.current?.task.number;
  const total = night.current?.total;
  let text: string | null = null;
  if (night.state === "preparing") text = gt`Checking the unchanged code`;
  else if (night.state === "waiting_for_start") text = gt`Waiting for Start`;
  else if (night.state === "running") {
    text =
      number === undefined
        ? gt`Running`
        : total === undefined
          ? gt`Running task ${number}`
          : gt`Running task ${number} of ${total}`;
  } else if (night.state === "paused") text = gt`Paused`;
  else if (night.state === "stopped") {
    text = night.current ? gt`Stopped` : gt`Stopped before it began`;
  } else if (night.state === "cancelled") text = gt`Cancelled`;
  else if (night.state === "ended") text = gt`Ended`;
  else if (night.unreadable) text = gt`Its result could not be read.`;
  if (text === null) return null;
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <p>
        <Link to="/workflows" search={{ env: environmentId, run: night.runId }} className={LINK}>
          {text}
        </Link>
      </p>
      {night.current ? <TaskRow environmentId={environmentId} task={night.current.task} /> : null}
      {night.reason ? (
        <p className="line-clamp-3 break-words text-muted-foreground" dir="auto">
          {night.reason}
        </p>
      ) : null}
    </div>
  );
}

function Group(props: { title: string; count: number; children: ReactNode }) {
  if (props.count === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <h3 className="flex items-baseline gap-2 font-medium text-xs">
        {props.title}
        <span className="text-muted-foreground tabular-nums">{props.count}</span>
      </h3>
      <ul className="flex min-w-0 flex-col gap-1.5">{props.children}</ul>
    </div>
  );
}

function Decision({
  environmentId,
  runId,
  decision,
}: {
  environmentId: EnvironmentId;
  runId: string;
  decision: NightReportDecision;
}) {
  const gt = useGT();
  if (decision.task) {
    return (
      <li>
        <TaskRow
          environmentId={environmentId}
          task={decision.task}
          note={decision.kind === "wrong_test" ? gt`Says an existing test is wrong` : undefined}
        />
      </li>
    );
  }
  const label =
    decision.kind === "main_moved"
      ? gt`The default branch moved`
      : decision.kind === "paused"
        ? gt`The night is paused`
        : decision.kind === "start"
          ? gt`Start the night`
          : gt`A question`;
  return (
    <li className="min-w-0">
      <Link to="/workflows" search={{ env: environmentId, run: runId }} className={LINK}>
        {label}
      </Link>
      {decision.text ? (
        <p className="line-clamp-3 break-words text-muted-foreground" dir="auto">
          {decision.text}
        </p>
      ) : null}
    </li>
  );
}

function TaskRow(props: {
  environmentId: EnvironmentId;
  task: NightReportTask;
  note?: string | undefined;
  reviewFirst?: boolean;
}) {
  const gt = useGT();
  const { task } = props;
  const findings = task.openFindings ?? 0;
  const rounds = task.rounds ?? 0;
  const size = task.size;
  const extra = [
    props.note,
    size
      ? size.files === 1
        ? gt`1 file, +${size.added} -${size.removed}`
        : gt`${size.files} files, +${size.added} -${size.removed}`
      : null,
    props.reviewFirst && (findings > 0 || rounds > 0) ? gt`review first` : null,
    findings > 0 ? gt`open findings: ${findings}` : null,
    task.tests ? gt`bugs found: ${task.tests.filter((test) => !test.ok).length}` : null,
    rounds > 0 ? gt`fix rounds: ${rounds}` : null,
  ].filter(Boolean);
  const title = task.title || gt`Untitled task`;
  return (
    <div className="min-w-0">
      <p className="flex min-w-0 gap-2">
        {task.number === undefined ? null : (
          <span className="shrink-0 text-muted-foreground tabular-nums">{task.number}</span>
        )}
        <span className="min-w-0 truncate" dir="auto">
          {task.threadId ? (
            <Link
              to="/$environmentId/$threadId"
              params={buildThreadRouteParams({
                environmentId: props.environmentId,
                threadId: task.threadId as ThreadId,
              })}
              className={LINK}
              title={title}
            >
              {title}
            </Link>
          ) : (
            title
          )}
        </span>
      </p>
      {extra.length > 0 ? (
        <p className="text-muted-foreground text-xs">{extra.join(" · ")}</p>
      ) : null}
      {task.pullRequest ? (
        <p className="text-muted-foreground text-xs">
          <a href={task.pullRequest.url} target="_blank" rel="noreferrer" className={LINK}>
            <T>Pull request</T>
          </a>
          {" · "}
          {task.pullRequest.ci === "passing" ? (
            <T>CI passes</T>
          ) : task.pullRequest.ci === "failing" ? (
            <T>CI fails</T>
          ) : task.pullRequest.ci === "pending" ? (
            <T>CI still running</T>
          ) : (
            <T>No CI</T>
          )}
        </p>
      ) : null}
      {task.detail ? (
        <p className="line-clamp-2 break-words text-muted-foreground" dir="auto">
          {task.detail}
        </p>
      ) : null}
      {task.notes?.map((note) => (
        <p
          key={note}
          className="line-clamp-2 break-words border-l-2 pl-2 text-muted-foreground text-xs"
          dir="auto"
        >
          {note}
        </p>
      ))}
    </div>
  );
}
