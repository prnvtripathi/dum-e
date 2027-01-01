// oxlint-disable effecttsgo/node-builtin-import -- real links in a temporary folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { isClaudePlanFile } from "./claudePlanFile.ts";

let root = "";
let config = "";

beforeEach(() => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "claude-plan-file-"));
  config = NodePath.join(root, "config");
  NodeFS.mkdirSync(NodePath.join(config, "plans"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(config, "plans/old.md"), "old");
});
afterEach(() => NodeFS.rmSync(root, { recursive: true, force: true }));

const isPlan = (path: string) => isClaudePlanFile(path, config);

it("knows Claude's plan files, and nothing else beside them", () => {
  expect(isPlan(`${config}/plans/new.md`)).toBe(true);
  expect(isPlan(`${config}/plans/old.md`)).toBe(true);
  for (const path of [
    `${config}/plans/../settings.md`,
    `${config}/plans/../settings.json`,
    `${config}/plans/a.sh`,
    `${config}/plans/sub/a.md`,
    `${config}/plans/.md/..`,
    `${config}/plans`,
    "plans/new.md",
    `${root}/project/README.md`,
  ]) {
    expect(isPlan(path), path).toBe(false);
  }
});

it("has no plan folder before Claude makes it, other than the one it will make", () => {
  NodeFS.rmSync(NodePath.join(config, "plans"), { recursive: true });
  expect(isPlan(`${config}/plans/new.md`)).toBe(true);
});

it("does not follow a link out of the plan folder", () => {
  const project = NodePath.join(root, "project");
  NodeFS.mkdirSync(project);
  NodeFS.writeFileSync(NodePath.join(project, "README.md"), "project");
  NodeFS.symlinkSync(NodePath.join(project, "README.md"), NodePath.join(config, "plans/linked.md"));
  NodeFS.symlinkSync(NodePath.join(project, "new.md"), NodePath.join(config, "plans/dangling.md"));
  expect(isPlan(`${config}/plans/linked.md`)).toBe(false);
  expect(isPlan(`${config}/plans/dangling.md`)).toBe(false);

  NodeFS.rmSync(NodePath.join(config, "plans"), { recursive: true });
  NodeFS.symlinkSync(project, NodePath.join(config, "plans"));
  expect(isPlan(`${config}/plans/new.md`)).toBe(false);
});

it("accepts a Claude folder that is itself a link", () => {
  const linked = NodePath.join(root, "linked-config");
  NodeFS.symlinkSync(config, linked);
  expect(isClaudePlanFile(`${linked}/plans/new.md`, linked)).toBe(true);
});
