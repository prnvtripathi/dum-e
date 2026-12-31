import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@dume/client-runtime/environment";
import type { EnvironmentId } from "@dume/contracts/baseSchemas";
import type { ReviewBranchCommitThread } from "@dume/contracts/review";
import { T, useGT } from "gt-react";

import { useOwnerWindow } from "../../lib/ownerWindow";
import { resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { readThreadShell } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { DropdownMenuItem } from "../ui/menu";

/** The thread a commit's `Dume-Thread` line names, in the commit menu's row for that commit. */
export function CommitThreadLink({
  environmentId,
  thread,
  sha,
}: {
  environmentId: EnvironmentId;
  thread: ReviewBranchCommitThread;
  sha: string;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const view = useOwnerWindow();
  if (thread.status !== "available") {
    return (
      <span className="shrink-0 px-2 text-xs text-muted-foreground">
        {thread.status === "deleted" ? <T>Thread deleted</T> : <T>Thread deleted or elsewhere</T>}
      </span>
    );
  }
  return (
    <DropdownMenuItem
      className="shrink-0"
      aria-label={gt`Open the thread of commit ${{ sha: sha.slice(0, 7) }}`}
      onClick={() => {
        const ref = scopeThreadRef(environmentId, thread.id);
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(
            resolveThreadOpenRoute(ref, readThreadShell(ref), view !== window),
          ),
        });
      }}
    >
      <span className="text-xs">
        <T>Open thread</T>
      </span>
    </DropdownMenuItem>
  );
}
