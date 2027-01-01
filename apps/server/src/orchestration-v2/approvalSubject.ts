// What an agent asks to do, saved with its request while it is short enough to show whole. A
// request that this does not fully understand has no subject, and is then answered in the app.
import type { ProviderApprovalSubject } from "@dume/contracts/providerPolicy";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as CodexSchema from "effect-codex-app-server/schema";

const SHOWN_MAX = 3_000;

type ChangedFile = Extract<ProviderApprovalSubject, { type: "change" }>["files"][number];
/** A file's change with its whole text, before it is known whether that is short enough. */
type WholeFile = ChangedFile & { readonly diff: string };

const exact = { onExcessProperty: "error" } as const;
const Replacement = { old_string: Schema.String, new_string: Schema.String };
const ReplaceAll = { replace_all: Schema.optionalKey(Schema.Boolean) };
const decodeEdit = Schema.decodeUnknownOption(
  Schema.Struct({ file_path: Schema.String, ...Replacement, ...ReplaceAll }),
  exact,
);
const decodeMultiEdit = Schema.decodeUnknownOption(
  Schema.Struct({
    file_path: Schema.String,
    edits: Schema.Array(Schema.Struct({ ...Replacement, ...ReplaceAll })),
  }),
  exact,
);
const decodeWrite = Schema.decodeUnknownOption(
  Schema.Struct({ file_path: Schema.String, content: Schema.String }),
  exact,
);
const encodeInput = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

const linesOf = (text: string) =>
  text === "" ? [] : (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
const marked = (mark: "+" | "-", lines: ReadonlyArray<string>) =>
  lines.map((line) => `${mark}${line}`);

const changeSubject = (files: ReadonlyArray<WholeFile>): ProviderApprovalSubject => {
  const whole = files.reduce((sum, { path, diff }) => sum + path.length + diff.length, 0);
  return {
    type: "change",
    files: whole <= SHOWN_MAX ? files : files.map(({ diff: _, ...file }) => file),
  };
};

const replacing = (
  path: string,
  edits: ReadonlyArray<{
    readonly old_string: string;
    readonly new_string: string;
    readonly replace_all?: boolean;
  }>,
) => {
  const parts = edits.map((edit) => ({
    removed: linesOf(edit.old_string),
    added: linesOf(edit.new_string),
    title: edit.replace_all === true ? "Replace every match:" : "Replace:",
  }));
  return changeSubject([
    {
      path,
      added: parts.reduce((sum, part) => sum + part.added.length, 0),
      removed: parts.reduce((sum, part) => sum + part.removed.length, 0),
      diff: parts
        .flatMap((part) => [part.title, ...marked("-", part.removed), ...marked("+", part.added)])
        .join("\n"),
    },
  ]);
};

const toolSubject = (server: string, tool: string, input: unknown): ProviderApprovalSubject => {
  const text = Option.getOrUndefined(encodeInput(input));
  return {
    type: "mcp",
    server,
    tool,
    ...(text === undefined || text.length > SHOWN_MAX ? {} : { input: text }),
  };
};

/** For a tool that Claude asks to use. */
export const claudeSubject = (
  toolName: string,
  input: unknown,
): ProviderApprovalSubject | undefined => {
  switch (toolName) {
    case "Edit":
      return Option.getOrUndefined(
        Option.map(decodeEdit(input), ({ file_path, ...edit }) => replacing(file_path, [edit])),
      );
    case "MultiEdit":
      return Option.getOrUndefined(
        Option.map(decodeMultiEdit(input), ({ file_path, edits }) => replacing(file_path, edits)),
      );
    case "Write":
      return Option.getOrUndefined(
        Option.map(decodeWrite(input), ({ file_path, content }) => {
          const added = linesOf(content);
          return changeSubject([
            {
              path: file_path,
              added: added.length,
              removed: 0,
              diff: ["Write the whole file:", ...marked("+", added)].join("\n"),
            },
          ]);
        }),
      );
    default: {
      const named = /^mcp__(.+?)__(.+)$/.exec(toolName);
      return named === null ? undefined : toolSubject(named[1]!, named[2]!, input);
    }
  }
};

const codexFile = ({ path, kind, diff }: CodexSchema.V2FileUpdateChange): WholeFile => {
  if (kind.type !== "update") {
    const lines = linesOf(diff);
    const adds = kind.type === "add";
    return {
      path,
      added: adds ? lines.length : 0,
      removed: adds ? 0 : lines.length,
      diff: [adds ? "Add the file:" : "Delete the file:", ...marked(adds ? "+" : "-", lines)].join(
        "\n",
      ),
    };
  }
  const count = (mark: string) =>
    diff.split("\n").filter((line) => line.startsWith(mark) && !line.startsWith(mark.repeat(3)))
      .length;
  return {
    path,
    added: count("+"),
    removed: count("-"),
    diff: [
      ...(kind.move_path ? [`Move to ${kind.move_path}`] : []),
      ...(diff === "" ? [] : [diff]),
    ].join("\n"),
  };
};

/** For a patch that Codex asks to apply. `grantRoot` asks for more than the patch. */
export const codexChangeSubject = (
  changes: ReadonlyArray<CodexSchema.V2FileUpdateChange> | undefined,
  grantRoot: string | null | undefined,
): ProviderApprovalSubject | undefined =>
  changes === undefined || changes.length === 0 || grantRoot?.trim()
    ? undefined
    : changeSubject(changes.map(codexFile));

const decodeToolCall = Schema.decodeUnknownOption(
  Schema.Struct({
    serverName: Schema.String,
    mode: Schema.Literal("form"),
    _meta: Schema.Struct({
      codex_approval_kind: Schema.Literal("mcp_tool_call"),
      tool_name: Schema.String,
      tool_params: Schema.Record(Schema.String, Schema.Unknown),
    }),
    // A field to fill in is a form, which is more than a yes.
    requestedSchema: Schema.Struct({
      properties: Schema.Record(Schema.String, Schema.Never),
      required: Schema.optionalKey(Schema.NullOr(Schema.Tuple([]))),
    }),
  }),
);

/** For a tool that Codex asks to use. A form or a web page from a server is not one. */
export const codexToolSubject = (payload: unknown): ProviderApprovalSubject | undefined =>
  Option.getOrUndefined(
    Option.map(decodeToolCall(payload), ({ serverName, _meta }) =>
      toolSubject(serverName, _meta.tool_name, _meta.tool_params),
    ),
  );
