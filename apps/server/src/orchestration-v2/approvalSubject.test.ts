import { assert, it } from "@effect/vitest";

import { claudeSubject, codexChangeSubject, codexToolSubject } from "./approvalSubject.ts";

const file = "/w/cart.ts";

it("holds every part of a Claude edit, and nothing it cannot hold whole", () => {
  assert.deepEqual(
    claudeSubject("Edit", {
      file_path: file,
      old_string: "a\nb",
      new_string: "c",
      replace_all: true,
    }),
    {
      type: "change",
      files: [{ path: file, added: 1, removed: 2, diff: "Replace every match:\n-a\n-b\n+c" }],
    },
  );
  assert.deepEqual(claudeSubject("Write", { file_path: file, content: "one\ntwo\n" }), {
    type: "change",
    files: [{ path: file, added: 2, removed: 0, diff: "Write the whole file:\n+one\n+two" }],
  });
  const edits = [
    { old_string: "a", new_string: "b" },
    { old_string: "c", new_string: "" },
  ];
  assert.deepEqual(claudeSubject("MultiEdit", { file_path: file, edits }), {
    type: "change",
    files: [{ path: file, added: 1, removed: 2, diff: "Replace:\n-a\n+b\nReplace:\n-c" }],
  });
  // Too long to show: what and how much, without the text.
  assert.deepEqual(claudeSubject("Write", { file_path: file, content: "x\n".repeat(2_000) }), {
    type: "change",
    files: [{ path: file, added: 2_000, removed: 0 }],
  });
  // A field this does not know could change what the edit does.
  assert.isUndefined(
    claudeSubject("Edit", { file_path: file, old_string: "a", new_string: "b", mode: "all" }),
  );
  assert.isUndefined(claudeSubject("NotebookEdit", { notebook_path: file, new_source: "x" }));
  assert.isUndefined(claudeSubject("Bash", { command: "ls" }));
});

it("holds a Claude tool call with its whole input", () => {
  assert.deepEqual(claudeSubject("mcp__shop__create_order", { item: "cup", count: 2 }), {
    type: "mcp",
    server: "shop",
    tool: "create_order",
    input: '{\n  "item": "cup",\n  "count": 2\n}',
  });
  assert.deepEqual(claudeSubject("mcp__shop__create_order", { item: "x".repeat(4_000) }), {
    type: "mcp",
    server: "shop",
    tool: "create_order",
  });
});

it("holds a Codex change only when it asks for nothing more", () => {
  const changes = [
    { path: "/w/a.ts", kind: { type: "add" as const }, diff: "one\n" },
    { path: "/w/b.ts", kind: { type: "update" as const, move_path: null }, diff: "@@\n-x\n+y" },
    { path: "/w/c.ts", kind: { type: "update" as const, move_path: "/w/d.ts" }, diff: "" },
    { path: "/w/e.ts", kind: { type: "delete" as const }, diff: "gone\n" },
  ];
  assert.deepEqual(codexChangeSubject(changes, null), {
    type: "change",
    files: [
      { path: "/w/a.ts", added: 1, removed: 0, diff: "Add the file:\n+one" },
      { path: "/w/b.ts", added: 1, removed: 1, diff: "@@\n-x\n+y" },
      { path: "/w/c.ts", added: 0, removed: 0, diff: "Move to /w/d.ts" },
      { path: "/w/e.ts", added: 0, removed: 1, diff: "Delete the file:\n-gone" },
    ],
  });
  // Write access to a whole folder for the session is more than this change.
  assert.isUndefined(codexChangeSubject(changes, "/w"));
  assert.isUndefined(codexChangeSubject(undefined, null));
});

it("holds a Codex tool call, and no form or web page", () => {
  const call = {
    serverName: "shop",
    mode: "form",
    _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "create_order", tool_params: {} },
    requestedSchema: { type: "object", properties: {} },
  };
  assert.deepEqual(codexToolSubject(call), {
    type: "mcp",
    server: "shop",
    tool: "create_order",
    input: "{}",
  });
  assert.isUndefined(codexToolSubject({ ...call, mode: "url" }));
  assert.isUndefined(codexToolSubject({ ...call, _meta: null }));
  assert.isUndefined(
    codexToolSubject({
      ...call,
      requestedSchema: { type: "object", properties: { name: { type: "string" } } },
    }),
  );
  assert.isUndefined(
    codexToolSubject({
      ...call,
      _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "create_order" },
    }),
  );
});
