export const COMMIT_THREAD_TRAILER_KEY = "Dume-Thread";

const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const MCP_COMMAND_ID_PATTERN = `mcp:(?:${UUID_PATTERN}|launch:[0-9a-f]{64})`;
const SAFE_MODEL_LABEL_PATTERN = /^[A-Za-z0-9._:/@-]{1,128}$/;
const SAFE_AGENT_LABEL_PATTERN = /^[a-z0-9-]{1,32}$/;
const TRAILER_VALUE_PATTERN = /^([^\s()]+)(?: \([^()\r\n]{1,200}\))?$/;
const TRAILER_LINE_PATTERN = /^([A-Za-z0-9-]+):/;
const MAX_TRAILER_FIELD_LENGTH = 512;

/**
 * Only allow thread IDs generated randomly or by a cryptographic hash. Imported provider
 * sessions and legacy derived IDs can embed a user-chosen account or instance name.
 */
const SAFE_COMMIT_TRAILER_THREAD_ID_PATTERNS: ReadonlyArray<RegExp> = [
  // Web / CLI / draft random UUID
  new RegExp(`^${UUID_PATTERN}$`, "i"),
  // IdAllocatorV2.allocate.thread (UUID project ID only; omits fixture/custom names)
  new RegExp(`^thread:(?:project:${UUID_PATTERN}:)?${UUID_PATTERN}$`, "i"),
  // IdAllocatorV2.derive.subagentThread (SHA-256 hex digest)
  /^thread:subagent:[0-9a-f]{16}$/i,
  // ThreadImportService.importedThreadId (SHA-256 hex digest)
  /^thread:import:[0-9a-f]{32}$/i,
  // MCP project launch / thread fork (random UUID or SHA-256 launch hash)
  new RegExp(`^${MCP_COMMAND_ID_PATTERN}(?::fork)?$`, "i"),
  // IdAllocatorV2.derive.delegatedTaskThread (URI-encoded MCP command ID)
  new RegExp(
    `^thread:delegated-task:mcp%3A(?:${UUID_PATTERN}|launch%3A[0-9a-f]{64})$`,
    "i",
  ),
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
 * Parses the untrusted output of `%(trailers:key=Dume-Thread,valueonly,separator=%x1f)`.
 * Uses the last non-empty entry to match Git's trailer precedence; rejects if malformed.
 */
export function parseCommitThreadTrailerField(rawField: string): string | null {
  if (rawField.length === 0) return null;
  const entries = rawField.split("\x1f").filter((entry) => entry.trim().length > 0);
  const last = entries.at(-1)?.trim();
  if (!last || last.length > MAX_TRAILER_FIELD_LENGTH) return null;
  const match = TRAILER_VALUE_PATTERN.exec(last);
  const threadId = match?.[1];
  if (!threadId || !isSafeCommitTrailerThreadId(threadId)) return null;
  return threadId;
}

/**
 * Strips all occurrences (including RFC-822 folded continuations) of `key` from the final
 * paragraph only when that paragraph is a Git trailer block, leaving prose untouched.
 */
export function stripTrailingTrailerKey(body: string, key: string): string {
  const normalized = body.replace(/\r\n/g, "\n").trimEnd();
  if (normalized.length === 0) return "";
  const lowerKey = key.toLowerCase();
  const lines = normalized.split("\n");
  let paragraphStart = lines.length;
  while (paragraphStart > 0 && lines[paragraphStart - 1]!.trim().length > 0) {
    paragraphStart -= 1;
  }
  const paragraph = lines.slice(paragraphStart);
  let isTrailerBlock = true;
  let hasStartedTrailer = false;
  for (const line of paragraph) {
    if (/^[ \t]/.test(line)) {
      if (!hasStartedTrailer) {
        isTrailerBlock = false;
        break;
      }
      continue;
    }
    if (!TRAILER_LINE_PATTERN.test(line)) {
      isTrailerBlock = false;
      break;
    }
    hasStartedTrailer = true;
  }
  if (!isTrailerBlock || !hasStartedTrailer) return normalized;

  const kept: Array<string> = [];
  let skipping = false;
  for (const line of paragraph) {
    if (/^[ \t]/.test(line)) {
      if (!skipping) kept.push(line);
      continue;
    }
    const match = TRAILER_LINE_PATTERN.exec(line);
    skipping = match?.[1]?.toLowerCase() === lowerKey;
    if (!skipping) kept.push(line);
  }
  if (kept.length === paragraph.length) return normalized;
  return [...lines.slice(0, paragraphStart), ...kept].join("\n").trimEnd();
}
