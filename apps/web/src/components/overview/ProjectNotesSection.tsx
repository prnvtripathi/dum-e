import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@dume/client-runtime/errors";
import { scopeThreadRef } from "@dume/client-runtime/environment";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@dume/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@dume/contracts/baseSchemas";
import {
  PROJECT_NOTE_TEXT_MAX,
  type ProjectNote,
  type ProjectNotesListResult,
} from "@dume/contracts/projectNotes";
import { Link } from "@tanstack/react-router";
import { MoreHorizontalIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { projectNotesEnvironment } from "../../state/projectNotes";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Textarea } from "../ui/textarea";

interface NotesScope {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

/** One page of notes, fetched while shown, and again when `version` changes. */
function useNotesPage(scope: NotesScope, cursor: number | undefined, version: number) {
  const query = useEnvironmentQuery(
    projectNotesEnvironment.list({
      environmentId: scope.environmentId,
      input: { projectId: scope.projectId, ...(cursor === undefined ? {} : { cursor }) },
    }),
  );
  const fetched = useRef(version);
  const { refresh } = query;
  // oxlint-disable-next-line dume/no-unreasoned-state-sync -- asks the server again after a change or on window focus
  useEffect(() => {
    if (fetched.current === version) return;
    fetched.current = version;
    refresh();
  }, [version, refresh]);
  return query;
}

/** Runs a note command and answers with why it failed, or null. */
function useFailureText() {
  const gt = useGT();
  const resolve = useMessages();
  return (result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
    const error = squashAtomCommandFailure(result);
    return (
      (error instanceof Error ? errorDisplayMessage(error, resolve) : null) ??
      gt`The note could not be saved.`
    );
  };
}

export function ProjectNotesSection({
  environmentId,
  projectId,
  machine,
}: NotesScope & { machine: string | undefined }) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const supported = config?.environment.capabilities.projectNotes;
  if (config && supported !== true) {
    return (
      <NotesFrame>
        <p className="px-2 text-muted-foreground text-sm">
          {machine ? gt`Update ${machine} to use notes.` : gt`Update the server to use notes.`}
        </p>
      </NotesFrame>
    );
  }
  if (!config) {
    return (
      <NotesFrame>
        <p className="px-2 text-muted-foreground text-sm">
          <T>Waiting for the server.</T>
        </p>
      </NotesFrame>
    );
  }
  return <Notes environmentId={environmentId} projectId={projectId} />;
}

/** The one open edit. Held above the rows, which a refetch can move or unmount. */
interface NoteEdit {
  readonly noteId: ProjectNote["noteId"];
  readonly text: string;
}

function NotesFrame(props: {
  count?: number | undefined;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="flex flex-col gap-1">
      <div className="flex min-h-7 items-center justify-between gap-2 px-2">
        <h2 className="flex items-baseline gap-2 font-medium text-sm">
          <T>Notes</T>
          <span className="text-muted-foreground tabular-nums">{props.count}</span>
        </h2>
        {props.action}
      </div>
      {props.children}
    </section>
  );
}

function Notes(scope: NotesScope) {
  const gt = useGT();
  const [version, setVersion] = useState(0);
  const [pages, setPages] = useState(1);
  const [adding, setAdding] = useState(false);
  const query = useNotesPage(scope, undefined, version);
  const canWrite = useAtomValue(projectNotesEnvironment.save.permissionAtom(scope.environmentId));
  const save = useAtomCommand(projectNotesEnvironment.save);
  const failureText = useFailureText();
  const changed = () => setVersion((current) => current + 1);
  const [edit, setEdit] = useState<NoteEdit | null>(null);

  // oxlint-disable-next-line dume/no-unreasoned-state-sync -- agents add notes while the window is away
  useEffect(() => {
    const onFocus = () => setVersion((current) => current + 1);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  return (
    <NotesFrame
      count={query.data?.total}
      action={
        canWrite && !adding ? (
          <Button variant="ghost" size="sm" onClick={() => setAdding(true)}>
            <T>Add a note</T>
          </Button>
        ) : null
      }
    >
      {adding ? (
        <div className="px-2">
          <NoteEditor
            initial=""
            label={gt`New note`}
            onCancel={() => setAdding(false)}
            onSave={async (text) => {
              const failure = failureText(
                await save({
                  environmentId: scope.environmentId,
                  input: { projectId: scope.projectId, text },
                }),
              );
              if (failure === null) {
                setAdding(false);
                changed();
              }
              return failure;
            }}
          />
        </div>
      ) : null}
      {query.error ? (
        <p role="alert" className="px-2 text-destructive-foreground text-sm">
          {query.error}
        </p>
      ) : null}
      {query.data === null ? (
        query.error ? null : (
          <p className="px-2 text-muted-foreground text-sm">
            <T>Loading notes…</T>
          </p>
        )
      ) : query.data.total === 0 ? (
        <p className="px-2 text-muted-foreground text-sm">
          <T>No notes yet. Agents add them as they work, and you can add your own.</T>
        </p>
      ) : (
        <ul className="divide-y divide-border/60">
          <NotesPage
            scope={scope}
            data={query.data}
            version={version}
            changed={changed}
            canWrite={canWrite}
            edit={edit}
            setEdit={setEdit}
            editFound={false}
            more={pages - 1}
            showMore={() => setPages((current) => current + 1)}
          />
        </ul>
      )}
    </NotesFrame>
  );
}

interface PageProps {
  readonly scope: NotesScope;
  readonly version: number;
  readonly changed: () => void;
  readonly canWrite: boolean;
  readonly edit: NoteEdit | null;
  readonly setEdit: React.Dispatch<React.SetStateAction<NoteEdit | null>>;
  /** Whether a newer page holds the note being edited. */
  readonly editFound: boolean;
  /** How many older pages to show after this one. */
  readonly more: number;
  readonly showMore: () => void;
}

function NotesPage({ data, ...props }: PageProps & { data: ProjectNotesListResult }) {
  const { edit, setEdit } = props;
  const editFound = props.editFound || data.notes.some((note) => note.noteId === edit?.noteId);
  // The whole list was read without it, so it was deleted elsewhere.
  const editGone = edit !== null && data.nextCursor === null && !editFound;
  // oxlint-disable-next-line dume/no-unreasoned-state-sync -- only the last page learns from the server that the edited note is gone
  useEffect(() => {
    if (editGone) setEdit(null);
  }, [editGone, setEdit]);
  return (
    <>
      {data.notes.map((note) => (
        <NoteRow key={note.noteId} note={note} {...props} />
      ))}
      {data.nextCursor === null ? null : props.more > 0 ? (
        <OlderNotes
          {...props}
          editFound={editFound}
          more={props.more - 1}
          cursor={data.nextCursor}
        />
      ) : (
        <li className="pt-1">
          <Button variant="ghost" size="sm" onClick={props.showMore}>
            <T>Show more</T>
          </Button>
        </li>
      )}
    </>
  );
}

function OlderNotes({ cursor, ...props }: PageProps & { cursor: number }) {
  const query = useNotesPage(props.scope, cursor, props.version);
  if (query.data !== null) return <NotesPage {...props} data={query.data} />;
  return (
    <li className="px-2 py-2 text-muted-foreground text-sm">
      {query.error ?? <T>Loading notes…</T>}
    </li>
  );
}

function NoteRow({
  note,
  scope,
  changed,
  canWrite,
  edit,
  setEdit,
}: {
  note: ProjectNote;
  scope: NotesScope;
  changed: () => void;
  canWrite: boolean;
  edit: NoteEdit | null;
  setEdit: PageProps["setEdit"];
}) {
  const gt = useGT();
  const editing = edit?.noteId === note.noteId ? edit : null;
  const stopEditing = () =>
    setEdit((current) => (current?.noteId === note.noteId ? null : current));
  const [failure, setFailure] = useState<string | null>(null);
  const save = useAtomCommand(projectNotesEnvironment.save);
  const remove = useAtomCommand(projectNotesEnvironment.remove);
  const failureText = useFailureText();
  const author =
    note.author === "user" ? gt`You` : note.author === "agent" ? gt`Agent` : gt`Command line`;

  const deleteNote = async () => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Delete this note? This cannot be undone.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    const result = await remove({
      environmentId: scope.environmentId,
      input: { projectId: scope.projectId, noteId: note.noteId },
    });
    setFailure(failureText(result));
    changed();
  };

  return (
    <li className="flex items-start gap-2 px-2 py-2.5">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        {editing ? (
          <NoteEditor
            initial={editing.text}
            label={gt`Edit note`}
            onText={(text) => setEdit({ noteId: note.noteId, text })}
            onCancel={stopEditing}
            onSave={async (text) => {
              const result = await save({
                environmentId: scope.environmentId,
                input: { projectId: scope.projectId, noteId: note.noteId, text },
              });
              const why = failureText(result);
              if (why === null) {
                stopEditing();
                changed();
              }
              return why;
            }}
          />
        ) : (
          <p className="whitespace-pre-wrap text-sm wrap-anywhere" dir="auto">
            {note.text}
          </p>
        )}
        <p className="flex min-w-0 items-center gap-1 text-muted-foreground text-xs">
          <span className="shrink-0">{author}</span>
          {note.threadId !== null ? (
            <>
              <span aria-hidden>·</span>
              {note.threadExists ? (
                <Link
                  to="/$environmentId/$threadId"
                  params={buildThreadRouteParams(
                    scopeThreadRef(scope.environmentId, note.threadId),
                  )}
                  className="min-w-0 truncate rounded-sm outline-hidden hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                >
                  {note.threadTitle}
                </Link>
              ) : (
                <span className="min-w-0 truncate">{note.threadTitle}</span>
              )}
            </>
          ) : null}
          <span aria-hidden>·</span>
          <span className="shrink-0 tabular-nums">
            <RelativeTime timestamp={note.createdAt} />
          </span>
          {note.editedAt === null ? null : (
            <>
              <span aria-hidden>·</span>
              <span className="shrink-0">
                <T>edited</T>
              </span>
            </>
          )}
        </p>
        {failure ? (
          <p role="alert" className="text-destructive-foreground text-xs">
            {failure}
          </p>
        ) : null}
      </div>
      {canWrite && !editing ? (
        <Menu>
          <MenuTrigger
            render={<Button variant="ghost" size="icon-sm" aria-label={gt`Note actions`} />}
          >
            <MoreHorizontalIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem onClick={() => setEdit({ noteId: note.noteId, text: note.text })}>
              <T>Edit</T>
            </MenuItem>
            <MenuItem variant="destructive" onClick={() => void deleteNote()}>
              <T>Delete</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      ) : null}
    </li>
  );
}

/** Keeps what was typed until the save succeeds. */
function NoteEditor(props: {
  initial: string;
  label: string;
  onText?: (text: string) => void;
  onSave: (text: string) => Promise<string | null>;
  onCancel: () => void;
}) {
  const [text, setText] = useState(props.initial);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const length = text.trim().length;
  const tooLong = length > PROJECT_NOTE_TEXT_MAX;
  const ready = length > 0 && !tooLong && !saving;

  const submit = async () => {
    if (!ready) return;
    setSaving(true);
    setFailure(null);
    setFailure(await props.onSave(text));
    setSaving(false);
  };

  return (
    <form
      className="flex flex-col gap-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <Textarea
        autoFocus
        aria-label={props.label}
        aria-invalid={tooLong || undefined}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          props.onText?.(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void submit();
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            props.onCancel();
          }
        }}
      />
      {failure ? (
        <p role="alert" className="text-destructive-foreground text-xs">
          {failure}
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-2">
        {length > PROJECT_NOTE_TEXT_MAX - 200 ? (
          <span
            className={
              tooLong
                ? "mr-auto text-destructive-foreground text-xs tabular-nums"
                : "mr-auto text-muted-foreground text-xs tabular-nums"
            }
          >
            {length} / {PROJECT_NOTE_TEXT_MAX}
          </span>
        ) : null}
        <Button variant="ghost" size="sm" type="button" onClick={props.onCancel}>
          <T>Cancel</T>
        </Button>
        <Button size="sm" type="submit" disabled={!ready}>
          <T>Save</T>
        </Button>
      </div>
    </form>
  );
}
