import { describe, expect, it } from "vite-plus/test";
import {
  COMMIT_THREAD_TRAILER_KEY,
  formatCommitThreadTrailerValue,
  isSafeCommitTrailerThreadId,
  parseCommitThreadTrailerField,
  stripTrailingTrailerKey,
  appendCommitTrailer,
} from "./commitThreadTrailer.ts";

const UUID = "0b507eb3-310b-4228-b722-142be6bd2571";
const UUID_2 = "11111111-1111-1111-1111-111111111111";
const SHA256_64 = "a".repeat(64);
const HEX_32 = "b".repeat(32);
const HEX_16 = "c".repeat(16);

describe("isSafeCommitTrailerThreadId", () => {
  it.each([
    UUID,
    `thread:${UUID}`,
    `thread:project:${UUID_2}:${UUID}`,
    `thread:subagent:${HEX_16}`,
    `thread:import:${HEX_32}`,
    `mcp:${UUID}`,
    `mcp:${UUID}:fork`,
    `mcp:launch:${SHA256_64}`,
    `mcp:launch:${SHA256_64}:fork`,
    `thread:project:mcp%3A${UUID_2}:${UUID}`,
    `workflow:${SHA256_64}`,
  ])("allows safe random or hash id %s", (id) => {
    expect(isSafeCommitTrailerThreadId(id)).toBe(true);
  });

  it.each([
    "",
    "   ",
    "not-a-thread-id",
    `import:my-work-account:${UUID}`,
    `thread:provider:claudeAgent:provider-instance:my-work:native-thread:${UUID}`,
    `thread:mcp:caller-ns:secret-key:0`,
    `thread:fixture:my-fixture:${UUID}`,
    `thread:project:my-project:${UUID}`,
    `${UUID} (claude, opus)`,
    `${UUID}\nInjected: value`,
    `../../etc/passwd`,
    `<script>alert(1)</script>`,
    `mcp:${UUID}:extra`,
    `thread:subagent:1234`,
    `thread:import:1234`,
    `thread:delegated-task:command%3Amcp%3Awork%3Adelegate-task%3Amy-key`,
    `workflow:interrupt:work`,
  ])("rejects unsafe or malformed id %s", (id) => {
    expect(isSafeCommitTrailerThreadId(id)).toBe(false);
  });
});

describe("formatCommitThreadTrailerValue", () => {
  it("formats thread id, agent, and built-in model", () => {
    expect(
      formatCommitThreadTrailerValue({
        threadId: UUID,
        agent: "claude",
        model: "claude-opus-5-6",
      }),
    ).toBe(`${UUID} (claude, claude-opus-5-6)`);
  });

  it("writes custom when the model is flagged custom or has unsafe characters", () => {
    expect(
      formatCommitThreadTrailerValue({
        threadId: UUID,
        agent: "claude",
        model: "my-private-proxy",
        isCustomModel: true,
      }),
    ).toBe(`${UUID} (claude, custom)`);

    expect(
      formatCommitThreadTrailerValue({
        threadId: UUID,
        agent: "codex",
        model: "bad model (name)",
      }),
    ).toBe(`${UUID} (codex, custom)`);
  });

  it("omits metadata when agent is unknown", () => {
    expect(
      formatCommitThreadTrailerValue({
        threadId: UUID,
        agent: null,
        model: "some-model",
      }),
    ).toBe(UUID);
  });

  it("returns null for unsafe thread ids", () => {
    expect(
      formatCommitThreadTrailerValue({
        threadId: `import:personal-account:${UUID}`,
        agent: "claude",
        model: "claude-opus-5-6",
      }),
    ).toBeNull();
  });
});

describe("parseCommitThreadTrailerField", () => {
  it("parses a valid trailer value with or without metadata", () => {
    expect(parseCommitThreadTrailerField(`${UUID} (claude, claude-opus-5-6)`)).toBe(UUID);
    expect(parseCommitThreadTrailerField(UUID)).toBe(UUID);
    expect(parseCommitThreadTrailerField(`  ${UUID} (codex, gpt-5)  `)).toBe(UUID);
  });

  it("uses the last non-empty entry when multiple trailers are present", () => {
    expect(
      parseCommitThreadTrailerField(
        `${UUID} (claude, claude-opus-5-6)\x1f${UUID_2} (codex, custom)`,
      ),
    ).toBe(UUID_2);
  });

  it("rejects malformed last entry instead of falling back to an earlier one", () => {
    expect(parseCommitThreadTrailerField(`${UUID} (claude, opus)\x1fnot-valid`)).toBeNull();
  });

  it.each([
    "",
    "   ",
    "not-a-uuid",
    `import:my-account:${UUID} (claude, opus)`,
    `${UUID} trailing text`,
    `${UUID} (unclosed`,
    `${UUID} (a) (b)`,
    `${UUID} (${"x".repeat(250)})`,
    `${UUID}\nsecond line`,
  ])("rejects malformed or untrusted trailer value %j", (raw) => {
    expect(parseCommitThreadTrailerField(raw)).toBeNull();
  });
});

describe("stripTrailingTrailerKey", () => {
  it("removes single and duplicate matching trailers from the final trailer block", () => {
    const body = [
      "Detailed body paragraph.",
      "",
      "Co-Authored-By: Alice <alice@example.com>",
      `${COMMIT_THREAD_TRAILER_KEY}: ${UUID}`,
      `dume-thread: ${UUID_2}`,
    ].join("\n");

    expect(stripTrailingTrailerKey(body, COMMIT_THREAD_TRAILER_KEY)).toBe(
      ["Detailed body paragraph.", "", "Co-Authored-By: Alice <alice@example.com>"].join("\n"),
    );
  });

  it("removes folded continuation lines belonging to a matching trailer", () => {
    const body = [
      `${COMMIT_THREAD_TRAILER_KEY}: ${UUID}`,
      "  (claude, claude-opus-5-6)",
      "Co-Authored-By: Bob <bob@example.com>",
    ].join("\n");

    expect(stripTrailingTrailerKey(body, COMMIT_THREAD_TRAILER_KEY)).toBe(
      "Co-Authored-By: Bob <bob@example.com>",
    );
  });

  it("returns empty string when the only trailer paragraph is removed", () => {
    const body = `Dume-Thread: ${UUID}`;
    expect(stripTrailingTrailerKey(body, COMMIT_THREAD_TRAILER_KEY)).toBe("");
  });

  it("removes it from a block that also holds lines that are not trailers", () => {
    const body = `(cherry picked from commit abc)\nDume-Thread: ${UUID}\nSigned-off-by: y`;
    expect(stripTrailingTrailerKey(body, COMMIT_THREAD_TRAILER_KEY)).toBe(
      "(cherry picked from commit abc)\nSigned-off-by: y",
    );
  });

  it("leaves body text unchanged when matching line is not in the final trailer block", () => {
    const body = [`Mentions Dume-Thread: ${UUID}`, "", "Thanks for reviewing this change."].join(
      "\n",
    );
    expect(stripTrailingTrailerKey(body, COMMIT_THREAD_TRAILER_KEY)).toBe(body);

    const proseParagraph = [`Dume-Thread: ${UUID}`, "", "Follow-up prose paragraph."].join("\n");
    expect(stripTrailingTrailerKey(proseParagraph, COMMIT_THREAD_TRAILER_KEY)).toBe(proseParagraph);
  });

  it("handles empty body and trailing blank lines", () => {
    expect(stripTrailingTrailerKey("", COMMIT_THREAD_TRAILER_KEY)).toBe("");
    expect(
      stripTrailingTrailerKey(`Summary\n\nDume-Thread: ${UUID}\n\n`, COMMIT_THREAD_TRAILER_KEY),
    ).toBe("Summary");
  });
});

describe("appendCommitTrailer", () => {
  const line = `Dume-Thread: ${UUID}`;
  const add = (body: string) => appendCommitTrailer(body, COMMIT_THREAD_TRAILER_KEY, UUID);

  it.each([
    "see\nhttps://a.b/1",
    "foo:bar",
    "fixes\n#12",
    "note: prose\nmore prose",
    "  indented: first",
    "above\n---\nbelow",
  ])("keeps %j byte for byte and starts a new paragraph", (body) => {
    expect(add(body)).toBe(`${body}\n\n${line}`);
  });

  it.each([
    "why\n\nCo-Authored-By: A <a@b.c>",
    "Refs: #12\n  continued",
    "(cherry picked from commit abc)\nSigned-off-by: A <a@b.c>",
  ])("joins the trailers of %j", (body) => {
    expect(add(body)).toBe(`${body}\n${line}`);
  });

  it("is the whole body of a subject-only message", () => {
    expect(add("")).toBe(line);
  });
});
