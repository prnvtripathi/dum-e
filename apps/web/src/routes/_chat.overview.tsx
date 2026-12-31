import { createFileRoute } from "@tanstack/react-router";

import { OverviewPage } from "../components/overview/OverviewPage";

/** `project` is `<environmentId>:<projectId>`; absent means all projects. */
export interface OverviewSearch {
  readonly project?: string | undefined;
}

export const Route = createFileRoute("/_chat/overview")({
  validateSearch: (raw: Record<string, unknown>): OverviewSearch => ({
    project: typeof raw.project === "string" && raw.project ? raw.project : undefined,
  }),
  component: OverviewRouteView,
});

function OverviewRouteView() {
  const { project } = Route.useSearch();
  return <OverviewPage project={project ?? null} />;
}
