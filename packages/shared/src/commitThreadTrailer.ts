export const COMMIT_THREAD_TRAILER_KEY = "Dume-Thread";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SAFE_MODEL_LABEL_PATTERN = /^[A-Za-z0-9._:/@-]{1,128}$/;
const SAFE_AGENT_LABEL_PATTERN = /^[a-z0-9-]{1,32}$/;
const TRAILER_VALUE_PATTERN = /^([^\s()]+)(?: \([^()\r\n]{1,200}\))?$/;
const TRAILER_LINE_PATTERN = /^([A-Za-z0-9-]+)[ \t]*:/;

/**
 * The thread id shapes that hold only random or hashed parts, and so may be published. Every
 * other id can carry a name somebody chose: imported provider sessions (account), ACP sessions,
 * and agent-made threads (a request key).
 */
const SAFE_COMMIT_TRAILER_THREAD_ID_PATTERNS: ReadonlyArray<RegExp> = [
  // Threads started in the app.
  new RegExp(`^${UUID}$`, "i"),
  // IdAllocatorV2.allocate.thread. A project made through MCP has an `mcp:<uuid>` id.
  new RegExp(`^thread:(?:project:(?:mcp%3A)?${UUID}:)?${UUID}$`, "i"),
  // Provider subagents.
  /^thread:subagent:[0-9a-f]{16}$/,
  // Imported and handed-off threads.
  /^thread:import:[0-9a-f]{32}$/,
  // Threads an agent launched or forked through MCP.
  new RegExp(`^mcp:(?:${UUID}|launch:[0-9a-f]{64})(?::fork)?$`, "i"),
  // Workflow agent steps.
  /^workflow:[0-9a-f]{64}$/,
];

export const AGENT_TRAILER_LABELS: Readonly<Record<string, string>> = {
  claudeAgent: "claude",
  codex: "codex",
  opencode: "opencode",
  antigravity: "antigravity",
  acpRegistry: "acp",
};

export function isSafeCommitTrailerThreadId(threadId: string): boolean {
  if (threadId.length === 0 || threadId.length > 160) return false;
  return SAFE_COMMIT_TRAILER_THREAD_ID_PATTERNS.some((pattern) => pattern.test(threadId));
}

export function formatCommitThreadTrailerValue(input: {
  readonly threadId: string;
  readonly agent: string | null;
  readonly model: string | null;
  readonly isCustomModel?: boolean;
}): string | null {
  if (!isSafeCommitTrailerThreadId(input.threadId)) return null;
  if (!input.agent || !SAFE_AGENT_LABEL_PATTERN.test(input.agent)) {
    return input.threadId;
  }
  const modelLabel =
    !input.isCustomModel && input.model !== null && SAFE_MODEL_LABEL_PATTERN.test(input.model)
      ? input.model
      : "custom";
  return `${input.threadId} (${input.agent}, ${modelLabel})`;
}

/**
 * The thread id in `%(trailers:key=Dume-Thread,valueonly,unfold,separator=%x1f)`, padded or cut to
 * a fixed width. Anyone can
 * write a commit, so only a well-formed value is read, and only the last one.
 */
export function parseCommitThreadTrailerField(field: string): string | null {
  const last = field
    .split("\x1f")
    .findLast((entry) => entry.trim().length > 0)
    ?.trim();
  const threadId = last === undefined ? undefined : TRAILER_VALUE_PATTERN.exec(last)?.[1];
  return threadId !== undefined && isSafeCommitTrailerThreadId(threadId) ? threadId : null;
}

/**
 * `body` with `key: value` as its only `key` trailer, in the last paragraph when that holds
 * trailers already. Written here because `git interpret-trailers` rewrites the user's own lines.
 */
export function appendCommitTrailer(body: string, key: string, value: string): string {
  const rest = stripTrailingTrailerKey(body, key);
  if (rest.length === 0) return `${key}: ${value}`;
  const lines = rest.split("\n");
  const paragraph = lines.slice(lines.findLastIndex((line) => line.trim().length === 0) + 1);
  const holdsTrailers =
    paragraph.some((line) => /^(?:co-authored-by|signed-off-by):/i.test(line)) ||
    paragraph.every((line, index) =>
      index > 0 && /^[ \t]/.test(line) ? true : /^[A-Za-z0-9-]+: /.test(line),
    );
  return `${rest}${holdsTrailers ? "\n" : "\n\n"}${key}: ${value}`;
}

/**
 * Removes every `key` line, with its folded continuations, from the last paragraph, so an
 * edited or reused message does not keep an old one.
 */
export function stripTrailingTrailerKey(body: string, key: string): string {
  const lines = body.trimEnd().split("\n");
  const start = lines.findLastIndex((line) => line.trim().length === 0) + 1;
  const lowerKey = key.toLowerCase();
  let skipping = false;
  const kept = lines.slice(start).filter((line) => {
    if (!/^[ \t]/.test(line)) {
      skipping = TRAILER_LINE_PATTERN.exec(line)?.[1]?.toLowerCase() === lowerKey;
    }
    return !skipping;
  });
  return [...lines.slice(0, start), ...kept].join("\n").trimEnd();
}
