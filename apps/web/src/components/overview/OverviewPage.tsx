import {
  buildOverview,
  type Overview,
  type OverviewReason,
  type OverviewRow,
} from "@dume/client-runtime/state/overview";
import { scopeThreadRef } from "@dume/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@dume/contracts/baseSchemas";
import type { ThreadPreview } from "@dume/contracts/threadPreview";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useState, type ReactNode } from "react";

import { isElectron } from "../../env";
import { useNowMinute } from "../../hooks/useNowMinute";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useOverviewThreadShells, useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { buildThreadRouteParams } from "../../threadRoutes";
import { markdownPlainText } from "../chat/timelineMinimapItems";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { NightReportCards } from "./NightReportCards";
import { ProjectCostsSection } from "./ProjectCostsSection";
import { ProjectNotesSection } from "./ProjectNotesSection";
import { useEnvironmentPreviews } from "./useOverviewPreviews";

const ALL_PROJECTS = "all";
const DONE_PAGE = 50;

type Previews = ReadonlyMap<EnvironmentId, ReadonlyMap<ThreadId, ThreadPreview>>;

/** One level per environment, so each gets its own preview query without a hook in a loop. */
function WithPreviews(props: {
  environmentIds: ReadonlyArray<EnvironmentId>;
  overview: Overview;
  previews: Previews;
  children: (previews: Previews) => ReactNode;
}) {
  const [environmentId, ...rest] = props.environmentIds;
  if (environmentId === undefined) return props.children(props.previews);
  return <WithEnvironmentPreviews {...props} environmentId={environmentId} environmentIds={rest} />;
}

function WithEnvironmentPreviews({
  environmentId,
  ...props
}: Parameters<typeof WithPreviews>[0] & { environmentId: EnvironmentId }) {
  const previews = useEnvironmentPreviews(environmentId, props.overview);
  return (
    <WithPreviews {...props} previews={new Map(props.previews).set(environmentId, previews)} />
  );
}

export function OverviewPage({ project }: { project: string | null }) {
  const gt = useGT();
  const navigate = useNavigate();
  const threads = useOverviewThreadShells();
  const projects = useProjects();
  const { environments } = useEnvironments();
  const now = useNowMinute();
  const [doneLimit, setDoneLimit] = useState(DONE_PAGE);

  const projectKey = (environmentId: EnvironmentId, projectId: string) =>
    `${environmentId}:${projectId}`;
  const projectTitles = new Map(
    projects.map((entry) => [projectKey(entry.environmentId, entry.id), entry.title]),
  );
  const environmentLabels = new Map(
    environments.map((entry) => [entry.environmentId, entry.label]),
  );
  const showMachine = environments.length > 1;
  const projectLabel = (key: string, environmentId: EnvironmentId) => {
    const title = projectTitles.get(key);
    const machine = environmentLabels.get(environmentId);
    return showMachine && title && machine ? `${title} · ${machine}` : title;
  };

  const overview = buildOverview(
    project === null
      ? threads
      : threads.filter((thread) => projectKey(thread.environmentId, thread.projectId) === project),
    { now },
  );
  const selected = project ?? ALL_PROJECTS;
  const selectedProject = projects.find(
    (entry) => projectKey(entry.environmentId, entry.id) === project,
  );
  const selectedLabel =
    project === null
      ? gt`All projects`
      : (projectLabel(project, project.split(":")[0] as EnvironmentId) ?? gt`Unknown project`);

  const renderRows = (rows: ReadonlyArray<OverviewRow>, previews: Previews) => (
    <ul className="divide-y divide-border/60">
      {rows.map((row) => (
        <OverviewListRow
          key={`${row.thread.environmentId}:${row.thread.id}`}
          row={row}
          preview={previews.get(row.thread.environmentId)?.get(row.thread.id)}
          project={projectTitles.get(projectKey(row.thread.environmentId, row.thread.projectId))}
          machine={showMachine ? environmentLabels.get(row.thread.environmentId) : undefined}
        />
      ))}
    </ul>
  );

  return (
    <SidebarInset
      {...workspaceAreaProps("overview", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <h1 className="min-w-0 flex-1 truncate font-medium text-sm">
            <T>Overview</T>
          </h1>
          <Select
            value={selected}
            onValueChange={(value) => {
              void navigate({
                to: "/overview",
                search: { project: value && value !== ALL_PROJECTS ? value : undefined },
                replace: true,
              });
            }}
          >
            <SelectTrigger
              aria-label={gt`Project`}
              size="compact"
              variant="ghost"
              className="w-auto min-w-0 max-w-56 [-webkit-app-region:no-drag]"
            >
              <SelectValue>{selectedLabel}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value={ALL_PROJECTS}>{gt`All projects`}</SelectItem>
              {projects.map((entry) => {
                const key = projectKey(entry.environmentId, entry.id);
                return (
                  <SelectItem key={key} value={key}>
                    {projectLabel(key, entry.environmentId)}
                  </SelectItem>
                );
              })}
            </SelectPopup>
          </Select>
        </WorkspacePageHeader>
        <ScrollArea className="min-h-0 flex-1" observeContent>
          <WorkspacePageContainer width="readable">
            <NightReportCards
              project={
                project === null
                  ? null
                  : (projects.find(
                      (entry) => projectKey(entry.environmentId, entry.id) === project,
                    ) ?? null)
              }
            />
            <WithPreviews
              environmentIds={environments.map((entry) => entry.environmentId)}
              overview={overview}
              previews={new Map()}
            >
              {(previews) => (
                <>
                  <OverviewSection
                    title={gt`Needs you`}
                    count={overview.needsYou.length}
                    empty={gt`Nothing needs you.`}
                  >
                    {renderRows(overview.needsYou, previews)}
                  </OverviewSection>
                  <OverviewSection
                    title={gt`Working now`}
                    count={overview.working.length}
                    empty={gt`Nothing is running.`}
                  >
                    {renderRows(overview.working, previews)}
                  </OverviewSection>
                  <OverviewSection
                    title={gt`Done since yesterday`}
                    count={overview.done.length}
                    empty={gt`Nothing finished in the last day.`}
                  >
                    {renderRows(overview.done.slice(0, doneLimit), previews)}
                    {overview.done.length > doneLimit ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="self-start"
                        onClick={() => setDoneLimit(doneLimit + DONE_PAGE)}
                      >
                        <T>Show more</T>
                      </Button>
                    ) : null}
                  </OverviewSection>
                </>
              )}
            </WithPreviews>
            <ProjectCostsSection
              selected={
                project === null ? null : (selectedProject ?? { environmentId: null, id: null })
              }
            />
            {project === null ? (
              <OverviewSection title={gt`Notes`} empty={gt`Choose a project to see its notes.`} />
            ) : selectedProject ? (
              <ProjectNotesSection
                key={project}
                environmentId={selectedProject.environmentId}
                projectId={selectedProject.id}
                machine={environmentLabels.get(selectedProject.environmentId)}
              />
            ) : null}
          </WorkspacePageContainer>
        </ScrollArea>
      </div>
    </SidebarInset>
  );
}

function OverviewSection(props: {
  title: string;
  count?: number;
  empty: string;
  children?: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-1">
      <h2 className="flex items-baseline gap-2 px-2 font-medium text-sm">
        {props.title}
        <span className="text-muted-foreground tabular-nums">{props.count}</span>
      </h2>
      {!props.count ? (
        <p className="px-2 text-muted-foreground text-sm">{props.empty}</p>
      ) : (
        props.children
      )}
    </section>
  );
}

function useReasonLabel(reason: OverviewReason): string {
  const gt = useGT();
  switch (reason) {
    case "approval":
      return gt`Needs approval`;
    case "input":
      return gt`Asked a question`;
    case "action":
      return gt`Needs your action`;
    case "plan":
      return gt`Plan ready`;
    case "failed":
      return gt`Failed`;
    case "working":
      return gt`Working`;
    case "done":
      return gt`Finished`;
    case "stopped":
      return gt`Stopped`;
  }
}

/** The line under a row: the server's preview, or what the client already knows. */
function useRowText(row: OverviewRow, preview: ThreadPreview | undefined): string | null {
  const gt = useGT();
  const { thread, reason } = row;

  if (reason === "failed" && thread.runtime?.lastError) return thread.runtime.lastError;
  // A step left over from when the row was running says nothing once it is not.
  const stale =
    reason !== "working" &&
    preview?.itemType !== undefined &&
    preview.itemType !== "assistant_message";
  if (preview && !stale) {
    const text = preview.text;
    switch (preview.itemType) {
      case "command_execution":
        return gt`Running ${text}`;
      case "file_change":
        return gt`Editing ${text}`;
      case "file_search":
      case "web_search":
        return gt`Searching ${text}`;
      case "dynamic_tool":
        return gt`Using ${text}`;
      default:
        // Messages and plans are Markdown; the row is plain text.
        return markdownPlainText(text);
    }
  }
  if ((reason === "approval" || reason === "input") && thread.pendingSubagentRequest) {
    return gt`A subagent is waiting for you.`;
  }
  if (reason === "action") {
    const task = thread.pendingBackgroundTasks.find((entry) => entry.needsUserAction === true);
    if (task) return task.description ?? gt`Waiting for you to finish a step.`;
    return gt`Some tool calls were blocked.`;
  }
  return null;
}

function OverviewListRow(props: {
  row: OverviewRow;
  preview: ThreadPreview | undefined;
  project: string | undefined;
  machine: string | undefined;
}) {
  const gt = useGT();
  const { thread, reason, since, unread } = props.row;
  const reasonLabel = useReasonLabel(reason);
  const text = useRowText(props.row, props.preview);
  return (
    <li>
      <Link
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id))}
        className="flex flex-col gap-0.5 rounded-md px-2 py-2.5 outline-hidden hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <span className="flex min-w-0 items-center gap-2">
          {unread ? (
            <span
              role="img"
              aria-label={gt`Unread`}
              className="size-2 shrink-0 rounded-full bg-primary"
            />
          ) : null}
          <span className="min-w-0 flex-1 truncate text-sm">{thread.title}</span>
          {since ? (
            <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
              <RelativeTime timestamp={since} />
            </span>
          ) : null}
        </span>
        <span className="truncate text-muted-foreground text-xs">
          {[reasonLabel, props.project, props.machine].filter(Boolean).join(" · ")}
        </span>
        {text ? (
          <span className="line-clamp-2 break-words text-muted-foreground text-sm" dir="auto">
            {text}
          </span>
        ) : null}
      </Link>
    </li>
  );
}
