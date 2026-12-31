import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@dume/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@dume/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@dume/contracts/auth";
import type { EnvironmentId, ProjectId } from "@dume/contracts/baseSchemas";
import {
  DecisionKind,
  type DecisionEntry,
  type DecisionLogCursor,
  type DecisionLogListInput,
  type DecisionOutcome,
} from "@dume/contracts/decisionLog";
import { Link } from "@tanstack/react-router";
import { DownloadIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { getFormattingLocale } from "../../i18n/runtime";
import { decisionLogEnvironment } from "../../state/decisionLog";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

type Filters = Pick<DecisionLogListInput, "kind" | "projectId">;

export function DecisionLogPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const allowed = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const machine = environment?.label;
  const message =
    environmentId === null || !config
      ? gt`Waiting for the server.`
      : config.environment.capabilities.decisionLog !== true
        ? machine
          ? gt`Update ${machine} to see its decision log.`
          : gt`Update the server to see its decision log.`
        : !allowed
          ? gt`Seeing the decision log needs permission to change settings.`
          : null;
  return (
    <SettingsPageContainer>
      {message !== null || environmentId === null ? (
        <p className="text-sm text-muted-foreground">{message}</p>
      ) : (
        <Log key={environmentId} environmentId={environmentId} />
      )}
    </SettingsPageContainer>
  );
}

function useKindNames(): Record<DecisionKind, string> {
  const gt = useGT();
  return {
    approval: gt`Approvals`,
    question: gt`Questions`,
    permission_mode: gt`Permission modes`,
    deny_list: gt`Deny list blocks`,
    safety_setting: gt`Safety settings`,
    stop: gt`Stop everything`,
    run_limit: gt`Run limits`,
    push: gt`Secret scan`,
    workflow: gt`Workflow questions`,
  };
}

function Log({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const kinds = useKindNames();
  const [filters, setFilters] = useState<Filters>({});
  const [version, setVersion] = useState(0);
  const [cursors, setCursors] = useState<ReadonlyArray<DecisionLogCursor>>([]);
  const [projects, setProjects] = useState<ReadonlyArray<{ id: ProjectId; name: string }>>([]);

  // oxlint-disable-next-line dume/no-unreasoned-state-sync -- decisions are made while the window is away
  useEffect(() => {
    const onFocus = () => setVersion((current) => current + 1);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  const change = (next: Filters) => {
    setFilters(next);
    setCursors([]);
  };
  const projectItems: Record<string, string> = Object.fromEntries([
    ["all", gt`All projects`],
    ...projects.map((project) => [project.id, project.name]),
  ]);
  const kindItems: Record<string, string> = { all: gt`All kinds`, ...kinds };
  const pageKey = `${filters.kind ?? ""}:${filters.projectId ?? ""}`;

  return (
    <SettingsSection
      id="decision-log"
      title={gt`Decision log`}
      variant="plain"
      description={gt`What Dum-E saw. Calls an agent makes without asking are not here. Keys of common shapes are removed before saving; a plain password in a command stays. Commands from deleted threads stay up to a year.`}
      headerAction={
        <div className="flex items-center gap-1">
          <WhatIsMissing />
          <ExportButton environmentId={environmentId} filters={filters} />
        </div>
      }
    >
      <div className="flex flex-wrap gap-2 px-3 sm:px-4">
        <Select
          value={filters.kind ?? "all"}
          items={kindItems}
          onValueChange={(value) => {
            const kind = DecisionKind.literals.find((candidate) => candidate === value);
            change({ ...(filters.projectId ? { projectId: filters.projectId } : {}), kind });
          }}
        >
          <SelectTrigger size="sm" className="w-48" aria-label={gt`Kind`}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {Object.entries(kindItems).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Select
          value={filters.projectId ?? "all"}
          items={projectItems}
          onValueChange={(value) => {
            const projectId = projects.find((project) => project.id === value)?.id;
            change({ ...(filters.kind ? { kind: filters.kind } : {}), projectId });
          }}
        >
          <SelectTrigger size="sm" className="w-48" aria-label={gt`Project`}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {Object.entries(projectItems).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <ol className="divide-y">
        {[undefined, ...cursors].map((cursor, index) => (
          <LogPage
            key={`${pageKey}:${cursor?.id ?? "first"}`}
            environmentId={environmentId}
            filters={filters}
            cursor={cursor}
            version={version}
            isLast={index === cursors.length}
            onProjects={setProjects}
            onMore={(next) => setCursors((current) => [...current, next])}
          />
        ))}
      </ol>
    </SettingsSection>
  );
}

function LogPage(props: {
  environmentId: EnvironmentId;
  filters: Filters;
  cursor: DecisionLogCursor | undefined;
  version: number;
  isLast: boolean;
  onProjects: (projects: ReadonlyArray<{ id: ProjectId; name: string }>) => void;
  onMore: (cursor: DecisionLogCursor) => void;
}) {
  const gt = useGT();
  const { cursor, version, onProjects } = props;
  const query = useEnvironmentQuery(
    decisionLogEnvironment.list({
      environmentId: props.environmentId,
      input: { ...props.filters, ...(cursor === undefined ? {} : { cursor }) },
    }),
  );
  const fetched = useRef(version);
  const { refresh, data } = query;
  // oxlint-disable-next-line dume/no-unreasoned-state-sync -- asks the server again on window focus
  useEffect(() => {
    if (fetched.current === version) return;
    fetched.current = version;
    refresh();
  }, [version, refresh]);
  // oxlint-disable-next-line dume/no-unreasoned-state-sync -- the first page carries the project filter's choices, which outlive its rows
  useEffect(() => {
    if (cursor === undefined && data) onProjects(data.projects);
  }, [cursor, data, onProjects]);

  if (!data) {
    return (
      <li className="px-3 py-2 text-sm text-muted-foreground sm:px-4">
        {query.error ?? gt`Loading…`}
      </li>
    );
  }
  if (cursor === undefined && data.entries.length === 0) {
    return (
      <li className="px-3 py-2 text-sm text-muted-foreground sm:px-4">
        <T>Nothing has been recorded yet.</T>
      </li>
    );
  }
  const next = data.nextCursor;
  return (
    <>
      {data.entries.map((entry) => (
        <EntryRow key={entry.id} environmentId={props.environmentId} entry={entry} />
      ))}
      {props.isLast && next !== null ? (
        <li className="flex justify-center py-2">
          <Button variant="outline" size="sm" onClick={() => props.onMore(next)}>
            <T>Load more</T>
          </Button>
        </li>
      ) : null}
    </>
  );
}

function useOutcomeNames(): Record<DecisionOutcome, string> {
  const gt = useGT();
  return {
    allowed_once: gt`Allowed once`,
    allowed_session: gt`Allowed for session`,
    allowed_always: gt`Always allowed`,
    denied: gt`Denied`,
    cancelled: gt`Cancelled`,
    answered: gt`Answered`,
    dismissed: gt`Dismissed`,
    withdrawn: gt`Withdrawn`,
    changed: gt`Changed`,
    blocked: gt`Blocked`,
    limit_reached: gt`Limit reached`,
    stopped: gt`Everything stopped`,
    released: gt`Stop released`,
    pushed_anyway: gt`Pushed anyway`,
  };
}

function useWho() {
  const gt = useGT();
  return ({ actor, saidToBe }: DecisionEntry): string => {
    if (saidToBe !== null) return gt`Said to be: ${saidToBe}`;
    switch (actor.kind) {
      case "client":
        return actor.name ?? gt`A signed-in app`;
      case "agent":
        return actor.name === null ? gt`Agent` : gt`Agent: ${actor.name}`;
      case "cli":
        return gt`Command line (a person or an agent's shell)`;
      case "rule":
        return actor.name ?? gt`A rule`;
      case "unknown":
        return gt`Not known`;
    }
  };
}

const formatTime = (at: string) =>
  new Intl.DateTimeFormat(getFormattingLocale(), {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(at));

function EntryRow({
  environmentId,
  entry,
}: {
  environmentId: EnvironmentId;
  entry: DecisionEntry;
}) {
  const gt = useGT();
  const outcomes = useOutcomeNames();
  const who = useWho();
  const [open, setOpen] = useState(false);
  const times = entry.count;
  return (
    <li className="flex flex-col gap-1 px-3 py-2 text-sm sm:px-4">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="flex min-w-0 cursor-pointer flex-wrap items-baseline gap-x-3 rounded-sm text-start outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
          {formatTime(entry.at)}
        </span>
        <span className="shrink-0 font-medium">{outcomes[entry.outcome]}</span>
        <span dir="auto" className="min-w-0 flex-1 basis-40 truncate font-mono text-xs">
          {entry.action}
        </span>
        {times > 1 ? <span className="shrink-0 text-muted-foreground">×{times}</span> : null}
      </button>
      <div className="flex min-w-0 flex-wrap gap-x-2 text-muted-foreground text-xs">
        <span>{who(entry)}</span>
        {entry.rule !== null && entry.rule !== entry.actor.name ? <span>{entry.rule}</span> : null}
        {entry.projectName !== null ? <span>{entry.projectName}</span> : null}
        {entry.threadId === null ? null : entry.threadExists ? (
          <Link
            to="/$environmentId/$threadId"
            params={buildThreadRouteParams(scopeThreadRef(environmentId, entry.threadId))}
            className="min-w-0 truncate rounded-sm outline-hidden hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            {entry.threadTitle}
          </Link>
        ) : (
          <span className="min-w-0 truncate">{entry.threadTitle}</span>
        )}
      </div>
      {open ? (
        <div className="flex flex-col gap-1 text-xs">
          <pre dir="auto" className="whitespace-pre-wrap break-words rounded-md bg-muted p-2">
            {entry.action}
          </pre>
          {entry.answer !== null ? (
            <pre dir="auto" className="whitespace-pre-wrap break-words rounded-md bg-muted p-2">
              {entry.answer}
            </pre>
          ) : null}
          {entry.shortened ? <p className="text-muted-foreground">{gt`Shortened`}</p> : null}
        </div>
      ) : null}
    </li>
  );
}

function WhatIsMissing() {
  const gt = useGT();
  return (
    <Popover>
      <PopoverTrigger render={<Button variant="ghost" size="sm" />}>
        <T>What is missing?</T>
      </PopoverTrigger>
      <PopoverPopup className="max-w-sm">
        <ul className="list-disc space-y-1 ps-4">
          <li>{gt`Calls that never asked: most of Full access, and what Auto mode or an agent's own rules allowed by themselves.`}</li>
          <li>{gt`Repeats covered by "for this session" or "always". Only the first answer is here.`}</li>
          <li>{gt`Blocks inside OpenCode, Antigravity and other agents, MCP tools, and pushes made outside Dum-E.`}</li>
          <li>{gt`Settings files changed by hand, and anything from before the log existed.`}</li>
        </ul>
      </PopoverPopup>
    </Popover>
  );
}

function ExportButton({
  environmentId,
  filters,
}: {
  environmentId: EnvironmentId;
  filters: Filters;
}) {
  const gt = useGT();
  const read = useAtomCommand(decisionLogEnvironment.read);
  const [state, setState] = useState<"idle" | "busy" | "failed">("idle");
  const exportAll = async () => {
    setState("busy");
    const lines: Array<string> = [];
    let cursor: DecisionLogCursor | undefined;
    do {
      const result = await read({
        environmentId,
        input: { ...filters, ...(cursor === undefined ? {} : { cursor }) },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) console.error(squashAtomCommandFailure(result));
        setState("failed");
        return;
      }
      lines.push(...result.value.entries.map((entry) => JSON.stringify(entry)));
      cursor = result.value.nextCursor ?? undefined;
    } while (cursor !== undefined);
    const url = URL.createObjectURL(
      new Blob([lines.map((line) => `${line}\n`).join("")], { type: "application/x-ndjson" }),
    );
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "decision-log.jsonl";
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
    setState("idle");
  };
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={state === "busy"}
      onClick={() => void exportAll()}
    >
      <DownloadIcon />
      {state === "failed" ? gt`Export failed. Try again` : gt`Export`}
    </Button>
  );
}
