import { useAtomValue } from "@effect/atom-react";
import { overviewPreviewRequest, type Overview } from "@dume/client-runtime/state/overview";
import type { EnvironmentId, ThreadId } from "@dume/contracts/baseSchemas";
import type { OrchestrationGetThreadPreviewsInput } from "@dume/contracts/threadPreview";
import type { ThreadPreview } from "@dume/contracts/threadPreview";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

const WORKING_REFRESH_MS = 5_000;
const NONE: ReadonlyMap<ThreadId, ThreadPreview> = new Map();

type Wants = OrchestrationGetThreadPreviewsInput["threads"];

/** One preview query. It fetches again when `signature` changes, and every 5s if `poll`. */
function usePreviewQuery(
  environmentId: EnvironmentId,
  threads: Wants,
  signature: string,
  poll: boolean,
): ReadonlyMap<ThreadId, ThreadPreview> {
  const enabled = threads.length > 0;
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

  const polls = poll && enabled;
  // oxlint-disable-next-line dume/no-unreasoned-state-sync -- polls running threads' latest step while visible
  useEffect(() => {
    if (!polls) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") refreshIdle();
    }, WORKING_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [polls]);

  return held.previews;
}

/** Row text of one environment's listed threads, fetched only while the caller is mounted. */
export function useEnvironmentPreviews(
  environmentId: EnvironmentId,
  overview: Overview,
): ReadonlyMap<ThreadId, ThreadPreview> {
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const supported = config?.environment.capabilities.threadPreviews === true;
  const { threads, signature } = overviewPreviewRequest(overview, environmentId);
  const wanted: Wants = supported ? threads : [];

  // Running rows are asked for on their own, so polling them does not reread finished ones.
  const running = usePreviewQuery(
    environmentId,
    wanted.filter((entry) => entry.want === "activity"),
    "",
    true,
  );
  const settled = usePreviewQuery(
    environmentId,
    wanted.filter((entry) => entry.want !== "activity"),
    signature,
    false,
  );

  const previews = new Map<ThreadId, ThreadPreview>();
  for (const { threadId, want } of wanted) {
    // A row that just changed section shows its old text until the new answer lands.
    const preview =
      want === "activity"
        ? (running.get(threadId) ?? settled.get(threadId))
        : (settled.get(threadId) ?? running.get(threadId));
    if (preview) previews.set(threadId, preview);
  }
  return previews;
}
