// oxlint-disable effecttsgo/node-builtin-import -- Runs the real shell script on disk fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

import macSwapJxa from "./macSwap.jxa.js?raw";
import macSwapScript from "./macSwap.sh?raw";

const APP_NAME = "Dum-E (Beta).app";

// Stands in for osascript: exchanges the two paths, or refuses the calls listed in REFUSE_SWAPS.
const FAKE_OSASCRIPT = `#!/bin/sh
cat >/dev/null
echo swap >>"$STATE/swaps"
case " $REFUSE_SWAPS " in *" $(wc -l <"$STATE/swaps" | tr -d ' ') "*) exit 1 ;; esac
mv "$4" "$4.tmp" && mv "$5" "$4" && mv "$4.tmp" "$5"
`;
// Stands in for macOS: NEW_APP is what the new version does when it is opened.
const FAKE_OPEN = `#!/bin/sh
for target; do :; done
version=$(cat "$target/version")
echo "$version $*" >>"$STATE/opened"
[ "$version" = new ] || exit 0
case $NEW_APP in starts) : >"$STATE/started" ;; blocked) exit 1 ;; esac
`;

const nextEvent = (child: NodeChildProcess.ChildProcess, event: "spawn" | "exit") =>
  new Promise((resolve) => child.once(event, resolve));

async function runSwap(
  input: {
    readonly newApp?: "starts" | "crashes" | "blocked";
    readonly refuseSwaps?: string;
    readonly stillRunning?: boolean;
    readonly realSwap?: boolean;
    readonly times?: number;
  } = {},
) {
  await using directory = await NodeFSP.mkdtempDisposable(
    NodePath.join(NodeOS.tmpdir(), "dume mac swap "),
  );
  const at = (...parts: ReadonlyArray<string>) => NodePath.join(directory.path, ...parts);
  const read = (...parts: ReadonlyArray<string>) =>
    NodeFSP.readFile(at(...parts), "utf8").catch(() => undefined);
  const app = at("Applications", APP_NAME);
  const next = at("Applications/.dume-update/next", APP_NAME);
  const kept = at("Applications/.dume-update/previous");

  for (const folder of ["bin", "state"]) await NodeFSP.mkdir(at(folder));
  for (const [folder, version] of [
    [app, "old"],
    [next, "new"],
  ] as const) {
    await NodeFSP.mkdir(folder, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(folder, "version"), version);
  }
  await NodeFSP.writeFile(at("state/swap.js"), macSwapJxa);
  await NodeFSP.writeFile(at("state/swap.sh"), macSwapScript);
  await NodeFSP.writeFile(at("bin/open"), FAKE_OPEN, { mode: 0o755 });
  if (!input.realSwap) {
    await NodeFSP.writeFile(at("bin/osascript"), FAKE_OSASCRIPT, { mode: 0o755 });
  }

  // A helper left behind by the old app, named as `ps` shows the bundle's own processes.
  using helper = input.stillRunning
    ? NodeChildProcess.spawn("sleep", ["60"], { argv0: `${app}/Contents/MacOS/Helper` })
    : undefined;
  if (helper) await nextEvent(helper, "spawn");
  const quitApp = NodeChildProcess.spawn("true");
  await nextEvent(quitApp, "exit");

  for (let time = 0; time < (input.times ?? 1); time++) {
    if (time > 0) {
      await NodeFSP.cp(app, next, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(app, "version"), "newer old");
    }
    const script = NodeChildProcess.spawn(
      "/bin/sh",
      // prettier-ignore
      [at("state/swap.sh"), app, next, kept, at("state"), String(quitApp.pid), "1", "1", "--env", "DUME_HOME=/my data"],
      {
        stdio: "ignore",
        env: {
          PATH: `${at("bin")}:/usr/bin:/bin`,
          STATE: at("state"),
          NEW_APP: input.newApp ?? "starts",
          REFUSE_SWAPS: input.refuseSwaps ?? "",
        },
      },
    );
    await nextEvent(script, "exit");
  }

  return {
    installed: await read("Applications", APP_NAME, "version"),
    kept: await read("Applications/.dume-update/previous/version"),
    result: (await read("state/result"))?.trim(),
    opened: (await read("state/opened"))
      ?.trim()
      .split("\n")
      .map((line) => line.replaceAll(directory.path, "")),
  };
}

const openedAt = (version: string, path = `/Applications/${APP_NAME}`) =>
  `${version} --env DUME_HOME=/my data ${path}`;

it("swaps the apps, reopens Dum-E and keeps the old app", async () => {
  expect(await runSwap()).toEqual({
    installed: "new",
    kept: "old",
    result: undefined,
    opened: [openedAt("new")],
  });
});

it("replaces the app kept by the update before", async () => {
  expect(await runSwap({ times: 2 })).toMatchObject({ installed: "new", kept: "newer old" });
});

it.each([
  {
    name: "a part of Dum-E still runs",
    input: { stillRunning: true },
    result: "still-running",
    opened: [openedAt("old")],
  },
  {
    name: "macOS refuses the swap",
    input: { refuseSwaps: "1" },
    result: "swap-refused",
    opened: [openedAt("old")],
  },
  {
    name: "macOS blocks the new app",
    input: { newApp: "blocked" },
    result: "did-not-start",
    opened: [openedAt("new"), openedAt("old")],
  },
  {
    name: "the new app exits before it confirms",
    input: { newApp: "crashes" },
    result: "did-not-start",
    opened: [openedAt("new"), openedAt("old")],
  },
] as const)("reopens the old app when $name", async ({ input, result, opened }) => {
  expect(await runSwap(input)).toEqual({ installed: "old", kept: undefined, result, opened });
});

it("opens the old app where it is when it can't be moved back", async () => {
  expect(await runSwap({ newApp: "blocked", refuseSwaps: "2" })).toMatchObject({
    result: "rollback-refused",
    opened: [openedAt("new"), openedAt("old", `/Applications/.dume-update/next/${APP_NAME}`)],
  });
});

// oxlint-disable-next-line dume/no-global-process-runtime -- CI has no Mac.
it.runIf(process.platform === "darwin")("swaps with the real macOS call", async () => {
  expect(await runSwap({ realSwap: true })).toMatchObject({ installed: "new", kept: "old" });
});
