import { DEFAULT_SERVER_SETTINGS } from "@dume/contracts/settings";
import { ProviderInstanceId } from "@dume/contracts/providerInstance";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as CodexSchema from "effect-codex-app-server/schema";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DenyList from "./DenyList.ts";

const instance = ProviderInstanceId.make("codex");
const cwd = "/work";

const layer = DenyList.layer.pipe(
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "deny-list-" })),
  Layer.provideMerge(NodeServices.layer),
);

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
  it.live(
    "reports Codex blocked only while it runs a trusted hook that answers",
    () =>
      Effect.gen(function* () {
        const denyList = yield* DenyList.DenyList;
        const confirm = (hooks: Effect.Effect<CodexSchema.V2HooksListResponse, string>) =>
          denyList.confirmCodex({ instanceId: instance, cwd, hooks });
        const command = denyList.codexHookCommand;

        for (const hooks of [
          listing(undefined),
          listing(command, "untrusted"),
          listing(command, "modified"),
          listing(command, "trusted", false),
          Effect.fail("no answer"),
        ]) {
          expect(yield* confirm(hooks)).toBeTypeOf("string");
          expect((yield* denyList.status(instance))["force-push"].state).toBe("not-enforced");
        }

        expect(yield* confirm(listing(command))).toBeUndefined();
        const status = yield* denyList.status(instance);
        expect(status["force-push"].state).toBe("blocked");
        expect(status["credential-files"].state).toBe("partly");
      }).pipe(Effect.provide(layer)),
    60_000,
  );

  it.live("follows the switches for text rules and stays quiet with everything off", () =>
    Effect.gen(function* () {
      const denyList = yield* DenyList.DenyList;
      const settings = yield* ServerSettings.ServerSettingsService;
      expect((yield* denyList.textRules(instance)).length).toBeGreaterThan(0);
      expect((yield* denyList.status(instance))["force-push"].state).toBe("partly");

      const off = Object.fromEntries(
        Object.keys(DEFAULT_SERVER_SETTINGS.denyList).map((group) => [group, false]),
      );
      yield* settings.updateSettings({ denyList: off });
      expect(yield* denyList.textRules(instance)).toEqual([]);
      expect(
        yield* denyList.confirmCodex({ instanceId: instance, cwd, hooks: listing(undefined) }),
      ).toBeUndefined();
    }).pipe(Effect.provide(layer)),
  );
});
