import {
  buildOverview,
  nextOverviewRow,
  overviewWalkOrder,
} from "@dume/client-runtime/state/overview";
import { scopeThreadRef } from "@dume/client-runtime/environment";
import type { AnyRouter } from "@tanstack/react-router";

import { readVisibleThreadShells } from "../../state/entities";
import { buildThreadRouteParams, resolveThreadRouteTarget } from "../../threadRoutes";

/** Opens the next thread waiting on the user, or the overview when none is. */
export function openNextThreadNeedingYou(router: AnyRouter): Promise<void> {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const overview = buildOverview(readVisibleThreadShells(), { now: new Date().toISOString() });
  const row = nextOverviewRow(
    overviewWalkOrder(overview),
    target?.kind === "server" ? target.threadRef : null,
  );
  if (!row) return router.navigate({ to: "/overview" });
  return router.navigate({
    to: "/$environmentId/$threadId",
    params: buildThreadRouteParams(scopeThreadRef(row.thread.environmentId, row.thread.id)),
  });
}
