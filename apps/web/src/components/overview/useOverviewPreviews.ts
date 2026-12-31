import { useAtomValue } from "@effect/atom-react";
import { overviewPreviewRequest, type Overview } from "@dume/client-runtime/state/overview";
import type { EnvironmentId, ThreadId } from "@dume/contracts/baseSchemas";
import type { ThreadPreview } from "@dume/contracts/threadPreview";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

const WORKING_REFRESH_MS = 5_000;
const NONE: ReadonlyMap<ThreadId, ThreadPreview> = new Map();

/** Row text of one environment's listed threads, fetched only while the caller is mounted. */
export function useEnvironmentPreviews(
  environmentId: EnvironmentId,
  overview: Overview,
): ReadonlyMap<ThreadId, ThreadPreview> {
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const supported = config?.environment.capabilities.threadPreviews === true;
  const { threads, signature } = overviewPreviewRequest(overview, environmentId);
  const enabled = supported && threads.length > 0;
  const query = useEnvironmentQuery(
    enabled ? orchestrationEnvironment.threadPreviews({ environmentId, input: { threads } }) : null,
  );

  // The last answer stays up while the next one is on its way.
  const [held, setHeld] = useState<{
    readonly data: typeof query.data;
    readonly previews: ReadonlyMap<ThreadId, ThreadPreview>;
  }>({ data: null, previews: NONE });
  if (query.data !== null && query.data !== held.data) {
    setHeld({
      data: query.data,
      previews: new Map(query.data.previews.map((preview) => [preview.threadId, preview])),
    });
  }

  // A new thread list is a new query that fetches itself; the same list in a new state is not.
  const listed = threads.map((entry) => `${entry.threadId}:${entry.want}`).join(",");
  const fetched = useRef({ listed, signature });
  const refreshIdle = useEffectEvent(() => {
    if (enabled && !query.isPending) query.refresh();
  });
  // oxlint-disable-next-line dume/no-unreasoned-state-sync -- asks the server again when a listed row changes state
  useEffect(() => {
    if (fetched.current.listed !== listed) {
      fetched.current = { listed, signature };
      return;
    }
    if (fetched.current.signature === signature || query.isPending) return;
    fetched.current = { listed, signature };
    refreshIdle();
  }, [fetched, listed, signature, query.isPending]);

  const hasRunning = enabled && threads.some((entry) => entry.want === "activity");
  // oxlint-disable-next-line dume/no-unreasoned-state-sync -- polls running threads' latest step while visible
  useEffect(() => {
    if (!hasRunning) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") refreshIdle();
    }, WORKING_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [hasRunning]);

  return supported ? held.previews : NONE;
}
