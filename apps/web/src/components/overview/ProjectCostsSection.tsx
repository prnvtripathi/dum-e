import { useAtomValue } from "@effect/atom-react";
import { AuthDiagnosticsReadScope } from "@dume/contracts/auth";
import type { EnvironmentId, ProjectId } from "@dume/contracts/baseSchemas";
import type { ProjectCost, ProjectCosts } from "@dume/contracts/usage";
import { part, plural, T, useGT } from "gt-react";

import { getFormattingLocale } from "../../i18n/runtime";
import { useApiPriceText } from "../../lib/apiPrice";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadCostEnvironment } from "../../state/threadCost";

/** The chosen project, or nulls for a filter that names none this client knows. */
type Selected = {
  readonly environmentId: EnvironmentId | null;
  readonly id: ProjectId | null;
} | null;

/** What each machine's projects were worth over 30 days. Each machine sums its own threads. */
export function ProjectCostsSection({ selected }: { selected: Selected }) {
  const { environments } = useEnvironments();
  return environments
    .filter((entry) => selected === null || entry.environmentId === selected.environmentId)
    .map((entry) => (
      <EnvironmentProjectCosts
        key={entry.environmentId}
        environmentId={entry.environmentId}
        machine={environments.length > 1 ? entry.label : undefined}
        projectId={selected?.id ?? null}
      />
    ));
}

interface Props {
  readonly environmentId: EnvironmentId;
  readonly machine: string | undefined;
  readonly projectId: ProjectId | null;
}

function EnvironmentProjectCosts(props: Props) {
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const allowed = useEnvironmentScope(props.environmentId, AuthDiagnosticsReadScope);
  // An older server does not serve the call, so there is no section.
  if (!allowed || config?.environment.capabilities.projectCost !== true) return null;
  return <ProjectCostsQuery {...props} />;
}

function ProjectCostsQuery({ environmentId, machine, projectId }: Props) {
  const query = useEnvironmentQuery(threadCostEnvironment.projects({ environmentId, input: {} }));
  return (
    <ProjectCostList
      machine={machine}
      projectId={projectId}
      costs={query.data ?? null}
      failed={query.error !== null}
    />
  );
}

function ProjectCostList(props: {
  machine: string | undefined;
  projectId: ProjectId | null;
  costs: ProjectCosts | null;
  failed: boolean;
}) {
  const gt = useGT();
  const { costs, machine } = props;
  const projects =
    costs?.projects.filter(
      (entry) => props.projectId === null || entry.projectId === props.projectId,
    ) ?? [];
  const title = machine
    ? gt`Last 30 days on ${{ machine }}, at API prices`
    : gt`Last 30 days, at API prices`;
  return (
    <section className="flex flex-col gap-1">
      <h2 className="px-2 font-medium text-sm">{title}</h2>
      {costs === null ? (
        <p className="px-2 text-muted-foreground text-sm">
          {props.failed ? gt`Couldn't read the prices.` : gt`Reading the prices.`}
        </p>
      ) : projects.length === 0 ? (
        <p className="px-2 text-muted-foreground text-sm">
          <T>No agent turns in the last 30 days.</T>
        </p>
      ) : (
        <>
          <ul className="divide-y divide-border/60">
            {projects.map((entry) => (
              <ProjectCostRow key={entry.projectId} project={entry} />
            ))}
          </ul>
          <p className="px-2 text-muted-foreground text-xs">
            <T>At today's prices. On a subscription you do not pay this.</T>
            {costs.pricesOld && costs.pricesFrom !== null ? (
              <>
                {" "}
                {gt`Prices from ${{
                  date: new Intl.DateTimeFormat(getFormattingLocale(), {
                    day: "numeric",
                    month: "long",
                  }).format(new Date(costs.pricesFrom)),
                }}.`}
              </>
            ) : null}
          </p>
        </>
      )}
    </section>
  );
}

function ProjectCostRow({ project }: { project: ProjectCost }) {
  const gt = useGT();
  const amount = useApiPriceText();
  const name = project.title ?? gt`Unknown project`;
  const counts = [
    gt`${plural(
      { count: project.threads },
      {
        one: part`${{ count: project.threads }} thread`,
        other: part`${{ count: project.threads }} threads`,
      },
    )}`,
    project.uncountedThreads > 0
      ? gt`use nobody counted in ${{ count: project.uncountedThreads }}`
      : null,
  ].filter(Boolean);
  return (
    <li className="flex min-w-0 items-baseline justify-between gap-3 px-2 py-2">
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-sm" dir="auto">
          {project.deleted ? gt`${{ name }} (deleted)` : name}
        </span>
        <span className="text-muted-foreground text-xs tabular-nums">{counts.join(" · ")}</span>
      </span>
      <span className="shrink-0 text-sm tabular-nums">{amount(project.usd, project.atLeast)}</span>
    </li>
  );
}
