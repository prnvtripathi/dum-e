// oxlint-disable effecttsgo/node-builtin-import -- writes a fake codex to disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { DEFAULT_SERVER_SETTINGS } from "@dume/contracts/settings";
import { ProviderDriverKind, ProviderInstanceId } from "@dume/contracts/providerInstance";
import * as HostProcess from "@dume/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as CodexSchema from "effect-codex-app-server/schema";

import * as ServerConfig from "../config.ts";
import { codexDenyListLaunchArgs } from "../provider/CodexProvider.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DenyList from "./DenyList.ts";

const instance = ProviderInstanceId.make("codex");
const cwd = "/work";
const codex = ProviderDriverKind.make("codex");

const layerOn = (host: Layer.Layer<never>) =>
  DenyList.layer.pipe(
    Layer.provide(host),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "deny-list-" })),
    Layer.provideMerge(NodeServices.layer),
  );
const layer = layerOn(Layer.empty);

const session = Effect.gen(function* () {
  const denyList = yield* DenyList.DenyList;
  const scope = yield* Scope.make();
  const opened = yield* denyList.openSession(instance, codex).pipe(Scope.provide(scope));
  return { ...opened, close: Scope.close(scope, Exit.void), opened };
});

const forcePush = Effect.gen(function* () {
  const denyList = yield* DenyList.DenyList;
  return yield* denyList.status(instance, codex);
}).pipe(Effect.map((status) => status?.["force-push"]));

const listing = (
  command: string | undefined,
  trustStatus: CodexSchema.V2HookTrustStatus = "trusted",
  enabled = true,
) =>
  Effect.succeed({
    data: [
      {
        cwd,
        errors: [],
        warnings: [],
        hooks:
          command === undefined
            ? []
            : [{ source: "sessionFlags", handlerType: "command", command, trustStatus, enabled }],
      },
    ],
  } as unknown as CodexSchema.V2HooksListResponse);

describe("DenyList", () => {
  it.live("claims nothing for an agent that has not confirmed it, and follows changes", () =>
    Effect.gen(function* () {
      const denyList = yield* DenyList.DenyList;
      const claude = ProviderDriverKind.make("claudeAgent");
      const rows = [
        { instanceId: ProviderInstanceId.make("claude"), driverKind: claude },
        {
          instanceId: ProviderInstanceId.make("agy"),
          driverKind: ProviderDriverKind.make("antigravity"),
        },
      ];
      const seen = yield* Queue.unbounded<ReadonlyArray<string | null>>();
      yield* denyList.statusStream(Stream.make(rows)).pipe(
        Stream.runForEach(({ providers }) =>
          Queue.offer(
            seen,
            providers.map((row) => row.status?.["force-push"].state ?? null),
          ),
        ),
        Effect.forkScoped,
      );
      expect(yield* Queue.take(seen)).toEqual([null, "not-enforced"]);

      const blocked = DenyList.blockedExceptReads("reads");
      yield* denyList.report(rows[0]!.instanceId, claude, blocked);
      expect(yield* Queue.take(seen)).toEqual(["blocked", "not-enforced"]);
      // The same report again sends nothing, so the next row is the one after forgetting.
      yield* denyList.report(rows[0]!.instanceId, claude, blocked);
      yield* denyList.forget(rows[0]!.instanceId);
      expect(yield* Queue.take(seen)).toEqual([null, "not-enforced"]);

      // A report from the agent an instance ID used to run says nothing about this one.
      yield* denyList.report(rows[0]!.instanceId, claude, blocked);
      expect(yield* denyList.status(rows[0]!.instanceId, codex)).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("reports Codex blocked only while it runs a trusted hook that answers", () =>
    Effect.gen(function* () {
      const denyList = yield* DenyList.DenyList;
      const { opened } = yield* session;
      const confirm = (hooks: Effect.Effect<CodexSchema.V2HooksListResponse, string>) =>
        denyList.confirmCodex({ session: opened, cwd, hooks });
      const command = denyList.codexHookCommand!;

      for (const hooks of [
        listing(undefined),
        listing(command, "untrusted"),
        listing(command, "modified"),
        listing(command, "trusted", false),
        Effect.fail("no answer"),
      ]) {
        expect(yield* confirm(hooks)).toBeTypeOf("string");
        expect((yield* denyList.status(instance, codex))?.["force-push"].state).toBe(
          "not-enforced",
        );
      }

      expect(yield* confirm(listing(command))).toBeUndefined();
      const status = (yield* denyList.status(instance, codex))!;
      expect(status["force-push"]).toEqual({
        state: "partly",
        reason: "Text typed into a program that is already running is not checked.",
      });
      expect(status["credential-files"]).toMatchObject({
        state: "partly",
        reason: expect.stringContaining("Review guides skip the check"),
      });
    }).pipe(Effect.provide(layer)),
  );

  it.live("stays not enforced while any session is unprotected", () =>
    Effect.gen(function* () {
      const denyList = yield* DenyList.DenyList;
      const command = denyList.codexHookCommand!;
      const without = yield* session;
      const silent = yield* session;
      const off = yield* session;
      const good = yield* session;
      const confirm = (
        from: typeof good,
        folder: string,
        hooks: Effect.Effect<CodexSchema.V2HooksListResponse, string>,
      ) => denyList.confirmCodex({ session: from.opened, cwd: folder, hooks });

      yield* denyList.confirmCodex({
        session: without.opened,
        cwd: "/a",
        hooks: listing(undefined),
        withoutHook: true,
      });
      yield* confirm(silent, "/b", Effect.fail("timeout"));
      yield* confirm(off, "/gone", listing(undefined));
      expect(yield* confirm(good, cwd, listing(command))).toBeUndefined();
      expect(yield* forcePush).toEqual({
        state: "not-enforced",
        reason:
          "In /a: Dum-E could not add its check when this Codex session started. Start a new session to try again.",
      });

      // A session that started without the hook stays unprotected for life.
      yield* confirm(without, "/a", listing(command));
      expect((yield* forcePush)?.state).toBe("not-enforced");
      yield* without.close;
      expect(yield* forcePush).toMatchObject({ reason: "In /b: Codex did not list its hooks." });

      // Only the session that got no answer can settle it.
      yield* confirm(good, cwd, listing(command));
      expect((yield* forcePush)?.state).toBe("not-enforced");
      yield* confirm(silent, "/b", listing(command));
      expect(yield* forcePush).toMatchObject({
        reason:
          "In /gone: Codex is not running Dum-E's check. Its settings or launch arguments turn hooks off.",
      });

      // A folder that no longer exists goes with its session.
      yield* off.close;
      expect((yield* forcePush)?.state).toBe("partly");
    }).pipe(Effect.provide(layer)),
  );

  it.live("removes a switches file it cannot write, and says when it cannot do that either", () =>
    Effect.gen(function* () {
      for (const canRemove of [true, false]) {
        const broken = Layer.effect(
          FileSystem.FileSystem,
          Effect.map(FileSystem.FileSystem, (files) => ({
            ...files,
            rename: () => Effect.die("disk full"),
            remove: (...args: Parameters<typeof files.remove>) =>
              canRemove ? files.remove(...args) : Effect.die("read only"),
          })),
        ).pipe(Layer.provide(NodeServices.layer));
        yield* Effect.gen(function* () {
          const denyList = yield* DenyList.DenyList;
          const files = yield* FileSystem.FileSystem;
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const switches = `${stateDir}/deny-list.json`;
          yield* files.writeFileString(switches, `{"force-push":false}`);
          const { opened } = yield* session;
          yield* denyList.confirmCodex({
            session: opened,
            cwd,
            hooks: listing(denyList.codexHookCommand),
          });
          yield* denyList.writeSwitches;
          expect(yield* files.exists(switches)).toBe(!canRemove);
          expect((yield* forcePush)?.state).toBe(canRemove ? "partly" : "not-enforced");
        }).pipe(Effect.provide(layerOn(broken as Layer.Layer<never>)));
      }
    }),
  );

  it.live("gives every agent the folder set with DUME_WORKFLOWS", () =>
    Effect.gen(function* () {
      const given = (DUME_WORKFLOWS?: string) =>
        Effect.gen(function* () {
          const denyList = yield* DenyList.DenyList;
          const patterns = (yield* denyList.textRules("2.x")).map((rule) => rule.pattern);
          return { ...denyList, patterns };
        }).pipe(
          Effect.provide(layer),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown(DUME_WORKFLOWS === undefined ? {} : { DUME_WORKFLOWS }),
          ),
        );
      const flows = NodePath.resolve("some/flows");
      const set = yield* given("some/flows");
      expect(set.workflows).toBe(flows);
      expect(set.codexHookCommand).toContain(flows);
      expect(set.patterns).toContain(`${flows}/*`);
      for (const unset of [undefined, ""]) {
        const denyList = yield* given(unset);
        expect(denyList.workflows).toBeUndefined();
        expect(denyList.codexHookCommand).not.toContain(process.cwd() + "'");
      }
    }),
  );

  it.effect("keeps when each Codex thread began to plan, and starts with none", () =>
    Effect.gen(function* () {
      const files = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const file = `${stateDir}/codex-planning.json`;
      const saved = files.readFileString(file).pipe(Effect.map((text) => JSON.parse(text)));
      yield* files.writeFileString(file, `{"stale":1}`);
      yield* Effect.gen(function* () {
        const denyList = yield* DenyList.DenyList;
        expect(yield* files.exists(file)).toBe(false);
        yield* denyList.setCodexPlanning("a", true);
        yield* denyList.setCodexPlanning("b", true);
        const began = yield* saved;
        expect(Object.keys(began)).toEqual(["a", "b"]);
        // A second planning turn keeps the time, so the subagents of the first stay usable.
        yield* TestClock.adjust("1 minute");
        yield* denyList.setCodexPlanning("a", true);
        expect(yield* saved).toEqual(began);
        yield* denyList.setCodexPlanning("a", false);
        yield* denyList.setCodexPlanning("never", false);
        expect(yield* saved).toEqual({ b: began.b });
      }).pipe(Effect.provide(DenyList.layer));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          ServerConfig.layerTest(process.cwd(), { prefix: "deny-list-" }),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
  );

  it.live("does not take a hook that cannot start for a denial", () =>
    Effect.gen(function* () {
      const denyList = yield* DenyList.DenyList;
      const { opened } = yield* session;
      expect(
        yield* denyList.confirmCodex({
          session: opened,
          cwd,
          hooks: listing(denyList.codexHookCommand),
        }),
      ).toBe("Dum-E's check did not respond.");
    }).pipe(Effect.provide(layerOn(Layer.succeed(HostProcess.ExecutablePath, "/no/such/node")))),
  );

  it.live("adds no hook on Windows and says so", () =>
    Effect.gen(function* () {
      const denyList = yield* DenyList.DenyList;
      expect(denyList.codexHookCommand).toBeUndefined();
      const { opened } = yield* session;
      expect(
        yield* denyList.confirmCodex({ session: opened, cwd, hooks: listing(undefined) }),
      ).toBe(DenyList.CODEX_ON_WINDOWS);
      expect((yield* denyList.status(instance, codex))?.["force-push"]).toEqual({
        state: "not-enforced",
        reason: DenyList.CODEX_ON_WINDOWS,
      });
    }).pipe(Effect.provide(layerOn(Layer.succeed(HostProcess.Platform, "win32")))),
  );

  it.live("follows the switches for text rules and stays quiet with everything off", () =>
    Effect.gen(function* () {
      const denyList = yield* DenyList.DenyList;
      const settings = yield* ServerSettings.ServerSettingsService;
      expect((yield* denyList.textRules("2.x")).length).toBeGreaterThan(0);
      // Nothing is claimed until OpenCode takes the rules.
      expect(yield* denyList.status(instance, ProviderDriverKind.make("opencode"))).toBeNull();
      yield* denyList.accepted(instance);
      const status = (yield* denyList.status(instance, ProviderDriverKind.make("opencode")))!;
      expect(status["force-push"].state).toBe("partly");
      expect(status["protected-branches"]).toMatchObject({
        reason: expect.stringContaining("Only main and master are recognised."),
      });
      expect(status["force-push"]).toMatchObject({
        reason: expect.stringContaining("Switch changes apply from its next turn."),
      });

      expect(status["credential-files"]).toMatchObject({
        reason: expect.stringContaining("a session or project in your home folder"),
      });

      const off = Object.fromEntries(
        Object.keys(DEFAULT_SERVER_SETTINGS.denyList).map((group) => [group, false]),
      );
      yield* settings.updateSettings({ denyList: off });
      expect(yield* denyList.textRules("2.x")).toEqual([]);
      const { opened } = yield* session;
      expect(
        yield* denyList.confirmCodex({ session: opened, cwd, hooks: listing(undefined) }),
      ).toBeUndefined();
    }).pipe(Effect.provide(layer)),
  );
});

/** Answers as Codex does: the hook from `-c` is listed with a hash, after `initialize`. */
const FAKE_CODEX = `#!/usr/bin/env node
const hook = process.argv.find((arg) => arg.startsWith("hooks.PreToolUse="));
const command = JSON.parse(/command=("(?:[^"\\\\]|\\\\.)*")/.exec(hook)[1]);
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  const result =
    method === "initialize"
      ? { userAgent: "codex/0.180.0", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" }
      : method === "hooks/list"
        ? { data: [{ cwd: "/", errors: [], warnings: [], hooks: [{
            key: "/<session-flags>/config.toml:pre_tool_use:0:0", currentHash: "sha256:abc",
            eventName: "preToolUse", handlerType: "command", command, matcher: null, timeoutSec: 30,
            statusMessage: null, sourcePath: "/x", source: "sessionFlags", pluginId: null,
            displayOrder: 0, enabled: true, isManaged: false, trustStatus: "untrusted" }] }] }
        : {};
  if (id !== undefined) process.stdout.write(JSON.stringify({ id, result }) + "\\n");
});
`;

// oxlint-disable-next-line dume/no-global-process-runtime -- the fake codex is a shebang script.
describe.skipIf(process.platform === "win32")("codexDenyListLaunchArgs", () => {
  it.live("asks for the hash and trusts the hook ahead of the user's launch arguments", () =>
    Effect.gen(function* () {
      const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fake-codex-"));
      const binaryPath = NodePath.join(folder, "codex");
      NodeFS.writeFileSync(binaryPath, FAKE_CODEX, { mode: 0o755 });
      const launch = (binary: string, args: ReadonlyArray<string>) =>
        codexDenyListLaunchArgs({
          command: 'run "it" || exit 2',
          binaryPath: binary,
          args,
          cwd: folder,
          environment: process.env,
        });

      const plain = yield* launch(binaryPath, ["app-server"]);
      expect(plain[0]).toBe("app-server");
      expect(plain[2]).toContain('command="run \\"it\\" || exit 2"');
      expect(plain[4]).toBe(
        'hooks.state={"/<session-flags>/config.toml:pre_tool_use:0:0"={trusted_hash="sha256:abc",enabled=true}}',
      );

      const withUserArgs = yield* launch(binaryPath, ["app-server", "-c", "model=x"]);
      expect(withUserArgs.slice(-2)).toEqual(["-c", "model=x"]);
      expect(withUserArgs).toHaveLength(7);

      // No answer launches Codex as it was; the check after launch reports the missing hook.
      const unanswered = yield* launch(NodePath.join(folder, "missing"), ["app-server"]);
      expect(unanswered).toEqual(["app-server"]);
      NodeFS.rmSync(folder, { recursive: true, force: true });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
