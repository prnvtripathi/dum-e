// oxlint-disable effecttsgo/node-builtin-import -- runs the hook program as Codex would.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";

import { codexToolActions } from "./codexHook.ts";
import { readCodexBlock } from "./codexBlock.ts";
import { codexHookCommand } from "./codexLaunch.ts";

const entrypoint = NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url));

let root: string;
let switches: string;
beforeAll(() => {
  root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "codex hook '")));
  switches = NodePath.join(root, "deny-list.json");
});
afterAll(() => NodeFS.rmSync(root, { recursive: true, force: true }));

/** Runs the exact command string through a shell, as Codex does. Nothing it names ever runs. */
function answer(input: unknown, file = switches) {
  const command = codexHookCommand({ command: process.execPath, entrypoint }, file);
  return new Promise<{ code: number | null; stderr: string; stdout: string }>((resolve) => {
    const child = NodeChildProcess.spawn(command, { shell: true });
    let stderr = "";
    let stdout = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.on("close", (code) => resolve({ code, stderr, stdout }));
    child.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
  });
}

const bash = (command: string) => ({
  tool_name: "Bash",
  tool_input: { command },
  cwd: root,
});

describe("Codex hook program", () => {
  it("denies a forbidden command and stays silent on an allowed one", async () => {
    const denied = await answer(bash("git push --force origin feature"));
    expect(denied.code).toBe(2);
    expect(denied.stderr).toContain("force push");
    // What the decision log reads back from Codex's `hook/completed` feedback.
    expect(readCodexBlock(denied.stderr)).toEqual({
      group: "force-push",
      call: "git push --force origin feature",
    });
    expect(await answer(bash("git push origin feature"))).toEqual({
      code: 0,
      stderr: "",
      stdout: "",
    });
  });

  it("follows the switches file, and treats a missing or broken one as all on", async () => {
    const push = bash("git push --force origin feature");
    NodeFS.writeFileSync(switches, JSON.stringify({ "force-push": false }));
    expect((await answer(push)).code).toBe(0);
    NodeFS.writeFileSync(switches, "{");
    expect((await answer(push)).code).toBe(2);
    NodeFS.rmSync(switches);
    expect((await answer(push)).code).toBe(2);
  });

  it.each(["", "{", "[]", JSON.stringify({ tool_name: "Bash", tool_input: {}, cwd: "/" })])(
    "denies the broken input %j",
    async (input) => {
      expect((await answer(input)).code).toBe(2);
    },
  );

  const exit = (command: string) =>
    new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = NodeChildProcess.spawn(command, { shell: true });
      let stderr = "";
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("close", (code) => resolve({ code, stderr }));
      child.stdin.end();
    });

  // Codex runs the tool after exit 2 with nothing on stderr.
  it("denies with a reason when the program cannot start or is killed", async () => {
    const killed = NodePath.join(root, "killed.sh");
    NodeFS.writeFileSync(killed, "kill -9 $$\n");
    for (const invocation of [
      { command: NodePath.join(root, "no-node"), entrypoint },
      { command: "/bin/sh", entrypoint: killed },
    ]) {
      const { code, stderr } = await exit(codexHookCommand(invocation, switches));
      expect(code).toBe(2);
      expect(stderr).toContain("Dum-E stopped this call.");
    }
  });
});

describe("codexToolActions", () => {
  it("reads every file a patch adds, edits, moves or deletes", () => {
    const patch = [
      "*** Begin Patch",
      "*** Add File: new.txt",
      "+hi",
      "*** Update File: old.txt",
      "*** Move to: AGENTS.md",
      "@@",
      "-a",
      "+b",
      "*** Delete File: /abs/gone.txt",
      "*** End Patch",
    ].join("\n");
    expect(
      codexToolActions({ tool_name: "apply_patch", tool_input: { command: patch }, cwd: "/w" }),
    ).toEqual(
      ["new.txt", "old.txt", "AGENTS.md", "/abs/gone.txt"].map((path) => ({
        kind: "edit",
        path,
        cwd: "/w",
      })),
    );
  });

  it("refuses a patch that names no file", () => {
    expect(() =>
      codexToolActions({ tool_name: "apply_patch", tool_input: { command: "x" }, cwd: "/w" }),
    ).toThrow();
  });
});
