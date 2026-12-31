import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { DenyListStatus } from "@dume/contracts/denyList";
import { ProviderDriverKind, ProviderInstanceId } from "@dume/contracts/providerInstance";
import type { ProviderRuntimeModeLimit, ServerProvider } from "@dume/contracts/server";
import * as HostProcess from "@dume/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as DenyList from "../denyList/DenyList.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import { type AgentCheckOptions, make } from "./checks.ts";

const INSTANCE = "claudeAgent";

const provider = (overrides: Partial<ServerProvider> = {}): ServerProvider =>
  ({
    instanceId: ProviderInstanceId.make(INSTANCE),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [{ slug: "claude-opus", aliases: ["opus"] }],
    ...overrides,
  }) as ServerProvider;

const blocked = { state: "blocked" } as const;
const covered: DenyListStatus = {
  "force-push": blocked,
  "protected-branches": blocked,
  "destroy-infrastructure": blocked,
  "credential-files": { state: "partly", reason: "Some reads slip past." },
  "agent-rules": blocked,
};

interface World {
  readonly provider?: ServerProvider;
  readonly status?: DenyListStatus | null;
  readonly limits?: ReadonlyArray<ProviderRuntimeModeLimit>;
  readonly groupsOff?: boolean;
}

const checksIn = (world: World) =>
  Effect.gen(function* () {
    const registry = ProviderRegistry.ProviderRegistry.of({
      ...(yield* ProviderRegistry.ProviderRegistry.pipe(
        Effect.provide(ProviderRegistryMock.layer()),
      )),
      getProviders: Effect.succeed([world.provider ?? provider()]),
      runtimeModeLimits: () => Effect.succeed(world.limits ?? []),
    });
    // The real deny list, told what an agent's adapter would tell it.
    const settings = ServerSettings.layerTest(
      world.groupsOff ? { denyList: { "force-push": false } } : {},
    );
    const services = yield* Layer.build(
      DenyList.layer.pipe(
        Layer.provideMerge(settings),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "dume-checks-state-" })),
      ),
    );
    const denyList = Context.get(services, DenyList.DenyList);
    if (world.status !== null) {
      yield* denyList.report(
        ProviderInstanceId.make(INSTANCE),
        ProviderDriverKind.make("claudeAgent"),
        world.status ?? covered,
      );
    }
    return yield* make.pipe(
      Effect.provideContext(services),
      Effect.provideService(ProviderRegistry.ProviderRegistry, registry),
    );
  });

const options: AgentCheckOptions = { instanceId: INSTANCE, model: "opus" };
const check = (world: World, overrides: Partial<AgentCheckOptions> = {}) =>
  Effect.flatMap(checksIn(world), (checks) => checks.agent({ ...options, ...overrides }));

it.layer(NodeServices.layer)("agents.check", (it) => {
  it.effect("says yes to a covered, signed-in agent with Auto", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* check({}), { ok: true });
    }),
  );

  it.effect("says no, with the reason, to anything in doubt", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [World, RegExp, Partial<AgentCheckOptions>?]> = [
        [{ groupsOff: true }, /Off: force-push/],
        [{}, /no provider "other"/, { instanceId: "other" }],
        [{ provider: provider({ enabled: false }) }, /turned off/],
        [{ provider: provider({ driver: ProviderDriverKind.make("opencode") }) }, /Only Claude/],
        [{ provider: provider({ status: "error" }) }, /not ready/],
        [{ provider: provider({ auth: { status: "unknown" } }) }, /Sign in/],
        [{ provider: provider({ supportedRuntimeModes: ["full-access"] }) }, /Auto mode/],
        [{ limits: [{ mode: "auto", reason: "user-settings" }] }, /Auto mode/],
        [{}, /does not list the model/, { model: "gpt" }],
        [
          {
            status: { ...covered, "agent-rules": { state: "not-enforced", reason: "Bare." } },
          },
          /does not cover agent-rules on claudeAgent. Bare./,
        ],
      ];
      for (const [world, reason, overrides] of cases) {
        const result = yield* check(world, overrides);
        assert.strictEqual(result.ok, false);
        assert.notProperty(result, "notCheckedYet");
        assert.match(result.ok ? "" : result.reason, reason);
      }
    }),
  );

  it.effect("answers apart when only a turn can tell", () =>
    Effect.gen(function* () {
      const result = yield* check({ status: null });
      assert.strictEqual(result.ok, false);
      assert.propertyVal(result, "notCheckedYet", true);
    }),
  );
});

// Built here, so the repository holds no text that looks like a key.
const token = `ghp_${"A1b2C3d4E5f6G7h8J9k0".repeat(2).slice(0, 36)}`;

const repository = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "dume-checks-" });
  const cwd = `${root}/work`;
  const git = (...args: ReadonlyArray<string>) =>
    spawner
      .string(
        ChildProcess.make(
          "git",
          ["-c", "user.name=t", "-c", "user.email=t@example.com", "-C", cwd, ...args],
          {
            env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
            extendEnv: true,
          },
        ),
      )
      .pipe(Effect.map((out) => out.trim()));
  const commit = (file: string, contents: string) =>
    Effect.gen(function* () {
      yield* fileSystem.writeFileString(`${cwd}/${file}`, contents);
      yield* git("add", "-A");
      yield* git("commit", "-qm", file);
      return yield* git("rev-parse", "HEAD");
    });
  yield* fileSystem.makeDirectory(cwd);
  yield* git("init", "-q");
  return { root, cwd, git, commit, fileSystem };
});

it.layer(NodeServices.layer)("secrets.scan", (it) => {
  const scan = (cwd: string, commit: string) =>
    Effect.flatMap(checksIn({}), (checks) => checks.secrets({ cwd, commit })).pipe(
      Effect.provideService(HostProcess.Environment, process.env),
    );

  it.effect("finds a key the push would add, without its text, and pushes nothing", () =>
    Effect.gen(function* () {
      const { root, cwd, git, commit } = yield* repository;
      yield* git("init", "-q", "--bare", `${root}/origin.git`);
      yield* git("remote", "add", "origin", `${root}/origin.git`);
      const clean = yield* commit("a.txt", "hello\n");
      assert.deepStrictEqual(yield* scan(cwd, clean), { ok: true });
      // Removed again in the next commit, which a push still sends.
      yield* commit("key.txt", `one\ntoken = ${token}\n`);
      const tip = yield* commit("key.txt", "gone\n");
      const result = yield* scan(cwd, tip);
      assert.deepStrictEqual(result, {
        ok: false,
        reason: "The commit holds something that looks like a secret.",
        matches: [{ type: "GitHub token", file: "key.txt", line: 2 }],
        more: false,
      });
      assert.strictEqual(yield* git("ls-remote", "origin"), "");
    }),
  );

  it.effect("never says clean when it could not scan", () =>
    Effect.gen(function* () {
      const { cwd, root, git, commit, fileSystem } = yield* repository;
      const first = yield* commit("a.txt", "hello\n");
      const unable = (result: { readonly ok: boolean }, reason: RegExp) => {
        assert.strictEqual(result.ok, false);
        assert.notProperty(result, "matches");
        assert.match("reason" in result ? String(result.reason) : "", reason);
      };
      unable(yield* scan(cwd, first), /no remote "origin"/);
      yield* git("remote", "add", "origin", `${root}/origin.git`);
      unable(yield* scan(cwd, "nope"), /commit to push could not be read/);
      unable(yield* scan(`${root}/missing`, first), /Git could not be run/);
      // Git starts to list the changes and cannot finish.
      const blob = yield* git("rev-parse", `${first}:a.txt`);
      yield* fileSystem.remove(`${cwd}/.git/objects/${blob.slice(0, 2)}/${blob.slice(2)}`);
      unable(yield* scan(cwd, first), /could not list/);
    }),
  );
});
