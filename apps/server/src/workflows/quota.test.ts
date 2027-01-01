import { assert, it } from "@effect/vitest";
import { applyUsageLimitsUpdate } from "@dume/provider-core/server/usageLimits";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@dume/contracts/providerUsageLimits";
import { ProviderDriverKind, ProviderInstanceId } from "@dume/contracts/providerInstance";
import type { ServerProvider } from "@dume/contracts/server";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import { type Quota, type QuotaOptions, make } from "./quota.ts";

const INSTANCE = ProviderInstanceId.make("claudeAgent");
const REPLAY = ProviderInstanceId.make("devReplay");
const NOW = Date.parse("2027-01-01T22:00:00.000Z");
const RESETS = "2027-01-02T01:00:00.000Z";
const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const window = (
  id: string,
  kind: ServerProviderUsageWindow["kind"],
  usedPercent: number,
  extra: Partial<ServerProviderUsageWindow> = {},
): ServerProviderUsageWindow => ({ id, kind, label: id, usedPercent, ...extra });

const session = window("five_hour", "session", 20, { resetsAt: RESETS });
const weekly = window("seven_day", "weekly", 30);

const provider = (overrides: Partial<ServerProvider> = {}): ServerProvider =>
  ({
    instanceId: INSTANCE,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [],
    ...overrides,
  }) as ServerProvider;

const read = (
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  at = NOW,
  extra: Partial<ServerProviderUsageLimits> = {},
): ServerProviderUsageLimits => ({ checkedAt: iso(at), windows: [...windows], ...extra });

/** A registry whose next reading is `next`; `undefined` is a failed read that keeps the old one. */
const harness = (
  initial: ServerProvider,
  next: (now: number) => ServerProviderUsageLimits | undefined,
) =>
  Effect.gen(function* () {
    let current = initial;
    let reads = 0;
    const registry = ProviderRegistry.ProviderRegistry.of({
      ...(yield* ProviderRegistry.ProviderRegistry.pipe(
        Effect.provide(ProviderRegistryMock.layer()),
      )),
      getProviders: Effect.sync(() => [current]),
      refreshUsageLimits: () =>
        Effect.gen(function* () {
          reads++;
          const limits = next(yield* Clock.currentTimeMillis);
          if (limits) current = { ...current, usageLimits: limits };
        }),
    });
    yield* TestClock.setTime(NOW);
    const service: Quota["Service"] = yield* make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(ProviderRegistry.ProviderRegistry, registry),
          ServerSettings.layerTest({
            providerInstances: {
              [REPLAY]: {
                driver: ProviderDriverKind.make("acpRegistry"),
                config: { source: "local", commandArgs: ["/x/scripts/dev-replay-agent.ts"] },
              },
            },
          }),
        ),
      ),
    );
    return { check: service.check, reads: () => reads };
  });

const options: QuotaOptions = {
  instanceId: INSTANCE,
  model: "claude-opus",
  session: 80,
  longer: 51,
};

const answer = (
  initial: ServerProvider,
  next: (now: number) => ServerProviderUsageLimits | undefined,
  overrides: Partial<QuotaOptions> = {},
) => Effect.flatMap(harness(initial, next), (quota) => quota.check({ ...options, ...overrides }));

const refused = (result: Effect.Success<ReturnType<typeof answer>>, reason: RegExp) => {
  assert.strictEqual(result.ok, false);
  if (!result.ok) assert.match(result.reason, reason);
};

it.effect("says yes with the limits that apply to the model", () =>
  Effect.gen(function* () {
    const fable = window("seven_day_fable", "weekly", 99);
    const other = window("other_model", "weekly", 99, { modelIds: ["another"] });
    const result = yield* answer(provider(), (now) => read([session, weekly, fable, other], now));
    assert.deepStrictEqual(result, { ok: true, windows: [session, weekly] });
    refused(
      yield* answer(provider(), (now) => read([session, fable], now), { model: "claude-fable-5" }),
      /seven_day_fable is at 99%, and the cap is 51%/,
    );
  }),
);

it.effect("says no at a cap, with when the limit resets", () =>
  Effect.gen(function* () {
    const result = yield* answer(provider(), (now) =>
      read([{ ...session, usedPercent: 80 }, weekly], now),
    );
    refused(result, /five_hour is at 80%, and the cap is 80%/);
    assert.strictEqual(result.ok ? undefined : result.resetsAt, RESETS);
    refused(
      yield* answer(provider(), (now) => read([session, window("monthly", "monthly", 52)], now)),
      /monthly is at 52%, and the cap is 51%/,
    );
  }),
);

it.effect("holds a night to some points above where it began, and never above the cap", () =>
  Effect.gen(function* () {
    const later = (hours: number) => iso(Date.parse(RESETS) + hours * 3_600_000);
    const ask = (
      usedPercent: number,
      from: number | undefined,
      resets: { readonly before?: string; readonly now?: string } = {},
      kind: ServerProviderUsageWindow["kind"] = "weekly",
    ) =>
      answer(
        provider(),
        (now) =>
          read(
            [window("seven_day", kind, usedPercent, resets.now ? { resetsAt: resets.now } : {})],
            now,
          ),
        {
          longer: 70,
          night: {
            points: 10,
            start:
              from === undefined
                ? []
                : [
                    {
                      window: "seven_day",
                      percent: from,
                      ...(resets.before ? { resetsAt: resets.before } : {}),
                    },
                  ],
          },
        },
      );
    assert.isTrue((yield* ask(39, 30)).ok);
    refused(yield* ask(40, 30), /seven_day used 10 points since the night began/);
    refused(yield* ask(40, 30, {}, "monthly"), /used 10 points/);
    // The cap still holds when it comes first.
    assert.isTrue((yield* ask(69, 65)).ok);
    refused(yield* ask(70, 65), /at 70%, and the cap is 70%/);
    // The limit started again: its use since then counts from nothing.
    assert.isTrue((yield* ask(5, 60)).ok);
    refused(yield* ask(10, 60), /used 10 points/);
    refused(yield* ask(65, 60, { before: RESETS, now: later(168) }), /used 65 points/);
    // A reading that dips a little is not a new start: 0.29 * 100 is just under 29.
    assert.isTrue((yield* ask(0.29 * 100, 29)).ok);
    assert.isTrue((yield* ask(29, 30, { before: RESETS, now: RESETS })).ok);
    refused(yield* ask(40, 30, { before: RESETS, now: RESETS }), /used 10 points/);
    // Providers report one reset a little differently each time.
    assert.isTrue((yield* ask(65, 60, { before: RESETS, now: later(0.5) })).ok);
    // Nothing to measure from, and a 5-hour limit, go by the cap alone.
    assert.isTrue((yield* ask(69, undefined)).ok);
    assert.isTrue((yield* ask(69, 30, {}, "session")).ok);
  }),
);

it.effect("says no when no limit that applies was reported", () =>
  Effect.gen(function* () {
    refused(yield* answer(provider(), (now) => read([], now)), /reported no limit/);
  }),
);

it.effect("goes by the last real read, not the time a running turn shows", () =>
  Effect.gen(function* () {
    const stale = read([session], NOW - 11 * 60_000);
    refused(yield* answer(provider({ usageLimits: stale }), () => undefined), /could not read/i);
    const ticked = applyUsageLimitsUpdate({
      previous: stale,
      update: { windows: [{ ...session, usedPercent: 25 }] },
      checkedAt: iso(NOW),
    });
    refused(yield* answer(provider({ usageLimits: ticked }), () => undefined), /could not read/i);
  }),
);

it.effect("does not pass on numbers a failed read kept, which may be another account's", () =>
  Effect.gen(function* () {
    const kept = read([session], NOW - 5 * 60_000);
    refused(yield* answer(provider({ usageLimits: kept }), () => undefined), /could not read/i);
    refused(
      yield* answer(provider(), (now) =>
        read([session], now, {
          unavailable: { reason: "probeFailed", message: "Could not read limits. No answer." },
        }),
      ),
      /No answer/,
    );
  }),
);

it.effect("says no without plan limits, usage access, or a sign-in", () =>
  Effect.gen(function* () {
    refused(
      yield* answer(provider(), (now) => read([], now, { unavailable: { reason: "unsupported" } })),
      /no plan limits.*API key/,
    );
    refused(
      yield* answer(provider(), (now) => read([], now, { needsUsageAccess: true })),
      /usage access/,
    );
    refused(
      yield* answer(provider({ auth: { status: "unauthenticated" } }), (now) =>
        read([session], now),
      ),
      /Sign in/,
    );
  }),
);

it.effect("says no when the account can go past a limit at extra cost", () =>
  Effect.gen(function* () {
    for (const limits of [
      [session, window("monthly_spend", "monthly", 0)],
      [{ ...session, overageAllowed: true }],
    ]) {
      refused(yield* answer(provider(), (now) => read(limits, now)), /extra cost/);
    }
    refused(
      yield* answer(provider(), (now) => read([session], now, { paidUsage: true })),
      /extra cost/,
    );
  }),
);

it.effect("says no to an unknown, disabled or unreadable provider", () =>
  Effect.gen(function* () {
    const fresh = (now: number) => read([session], now);
    refused(yield* answer(provider(), fresh, { instanceId: "nope" }), /no provider "nope"/i);
    refused(yield* answer(provider({ enabled: false }), fresh), /turned off/);
    refused(
      yield* answer(provider({ driver: ProviderDriverKind.make("opencode") }), fresh),
      /cannot tell/,
    );
  }),
);

it.effect("lets allowUnmetered pass the Replay agent and no real provider", () =>
  Effect.gen(function* () {
    const replay = provider({ instanceId: REPLAY, driver: ProviderDriverKind.make("acpRegistry") });
    const none = () => undefined;
    const asked = { instanceId: REPLAY, allowUnmetered: true };
    assert.deepStrictEqual(yield* answer(replay, none, asked), { ok: true, windows: [] });
    refused(yield* answer(replay, none, { instanceId: REPLAY }), /allowUnmetered/);
    refused(
      yield* answer(
        provider(),
        (now) => read([], now, { unavailable: { reason: "unsupported" } }),
        {
          allowUnmetered: true,
        },
      ),
      /no plan limits/,
    );
  }),
);

it.effect("reads once for checks that come close together", () =>
  Effect.gen(function* () {
    let works = true;
    const quota = yield* harness(provider(), (now) => (works ? read([session], now) : undefined));
    yield* Effect.all([quota.check(options), quota.check(options)], { concurrency: 2 });
    yield* TestClock.adjust("59 seconds");
    assert.strictEqual((yield* quota.check(options)).ok, true);
    assert.strictEqual(quota.reads(), 1);

    works = false;
    yield* TestClock.adjust("2 seconds");
    refused(yield* quota.check(options), /could not read/i);
    refused(yield* quota.check(options), /could not read/i);
    assert.strictEqual(quota.reads(), 2);
  }),
);
