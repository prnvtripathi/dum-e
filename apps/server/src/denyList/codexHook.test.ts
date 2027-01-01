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
import { shownCodexCommand } from "./codexPlanning.ts";

const entrypoint = NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url));

let root: string;
let switches: string;
beforeAll(() => {
  root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "codex hook '")));
  switches = NodePath.join(root, "deny-list.json");
});
afterAll(() => NodeFS.rmSync(root, { recursive: true, force: true }));

/** Runs the exact command string through a shell, as Codex does. Nothing it names ever runs. */
function answer(input: unknown, file = switches, workflows?: string) {
  const command = codexHookCommand({ command: process.execPath, entrypoint }, file, workflows);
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

  it("protects a workflows folder set elsewhere, which is part of its command", async () => {
    const flows = NodePath.join(root, "flows");
    const edit = bash(`echo x > '${flows.replaceAll("'", `'\\''`)}/a.ts'`);
    expect((await answer(edit)).code).toBe(0);
    const denied = await answer(edit, switches, flows);
    expect(denied.code).toBe(2);
    expect(denied.stderr).toContain("agent rules");
  });

  describe("while a thread plans", () => {
    const BEGAN = 1_800_000_000_000;
    /** A Codex thread ID, which starts with the time it was made. */
    const madeAt = (ms: number) => {
      const hex = ms.toString(16).padStart(12, "0");
      return `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-000000000001`;
    };
    const main = madeAt(BEGAN - 60_000);
    const planning = () => NodePath.join(root, "codex-planning.json");
    const call = (command: string, agent_id?: string, session_id = main) => ({
      ...bash(command),
      session_id,
      ...(agent_id === undefined ? {} : { agent_id }),
    });
    const rewritten = async (input: unknown) => {
      const { code, stdout } = await answer(input);
      expect(code).toBe(0);
      return stdout === "" ? undefined : JSON.parse(stdout).hookSpecificOutput;
    };
    beforeAll(() => NodeFS.writeFileSync(planning(), JSON.stringify({ [main]: BEGAN })));
    afterAll(() => NodeFS.rmSync(planning(), { force: true }));

    it("runs its commands in a form that no allow rule matches", async () => {
      expect(await rewritten(call("touch a"))).toEqual({
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        updatedInput: { command: "eval 'touch a'" },
      });
      const quoted = `echo "it's $HOME" && printf '%s' 'a b'`;
      const { updatedInput } = await rewritten(call(quoted));
      const run = (script: string) =>
        NodeChildProcess.execFileSync("/bin/sh", ["-c", script], { encoding: "utf8" });
      expect(run(updatedInput.command)).toBe(run(quoted));
      // A subagent it starts while planning is held the same way.
      expect((await rewritten(call("touch a", madeAt(BEGAN + 1)))).updatedInput.command).toBe(
        "eval 'touch a'",
      );
    });

    it("stops a subagent from before, and leaves other threads alone", async () => {
      const before = madeAt(BEGAN - 1);
      const patch = { ...call("*** Add File: a.txt", before), tool_name: "apply_patch" };
      for (const input of [call("cat a.txt", before), patch, call("cat a.txt", "not-an-id")]) {
        const { code, stderr } = await answer(input);
        expect(code).toBe(2);
        expect(stderr).toContain(
          "This subagent was started before planning, so it could change files. Start a new one.",
        );
      }
      expect(await rewritten(call("touch a", undefined, madeAt(BEGAN)))).toBeUndefined();
      // Codex's sandbox asks before a patch of the main thread's own.
      expect(
        await rewritten({ ...call("*** Add File: a.txt"), tool_name: "apply_patch" }),
      ).toBeUndefined();
    });

    it("judges the command itself first, and denies when it cannot tell who plans", async () => {
      const denied = await answer(call("git push --force origin feature"));
      expect(denied.code).toBe(2);
      expect(denied.stderr).toContain("force push");
      NodeFS.writeFileSync(planning(), "{");
      expect((await answer(call("touch a"))).code).toBe(2);
    });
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

it("shows a held command as the agent wrote it, and any other unchanged", () => {
  expect(shownCodexCommand(`/bin/zsh -lc "eval 'touch a'"`)).toBe("/bin/zsh -lc 'touch a'");
  expect(shownCodexCommand(`eval 'touch a'`)).toBe("touch a");
  const script = `echo "it's $HOME" && ls`;
  const held = `eval 'echo "it'\\''s $HOME" && ls'`;
  const inDouble = held.replace(/[\\"$`]/g, "\\$&");
  expect(shownCodexCommand(held)).toBe(script);
  expect(shownCodexCommand(`/bin/zsh -lc "${inDouble}"`)).toBe(
    `/bin/zsh -lc 'echo "it'\\''s $HOME" && ls'`,
  );
  for (const other of [
    "/bin/zsh -lc 'touch a'",
    "touch a",
    "eval $x",
    "eval 'a' 'b'",
    "eval 'a'; rm b",
    "/bin/zsh -lc \"eval 'a'; rm b\"",
    "eval '",
  ]) {
    expect(shownCodexCommand(other)).toBe(other);
  }
});
