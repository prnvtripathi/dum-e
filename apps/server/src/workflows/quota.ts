// Whether an account has room for another agent turn. A workflow asks before it starts one, so
// a night never spends money or uses up the next day's quota. When in doubt the answer is no.
import {
  ServerProviderUsageWindow,
  type ServerProviderUsageLimits,
} from "@dume/contracts/providerUsageLimits";
import { isProviderAvailable, type ServerProvider } from "@dume/contracts/server";
import { usageProbeTime } from "@dume/provider-core/server/usageLimits";
import { planUsageWindows, windowLimitsModel } from "@dume/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { checkOptions } from "./options.ts";

export interface QuotaOptions {
  /** A provider instance, as in Settings: `claudeAgent`, `codex`, or one you added. */
  readonly instanceId: string;
  /** The model the turn will use. Limits of other models do not count. */
  readonly model: string;
  /** Cap on the 5-hour limit, in percent used. */
  readonly session: number;
  /** Cap on weekly and monthly limits, in percent used. */
  readonly longer: number;
  /**
   * Also cap each weekly and monthly limit at `points` above where it was at the start, in percent
   * used. A limit without a start reading goes by `longer` alone.
   */
  readonly night?:
    | {
        readonly points: number;
        readonly start: ReadonlyArray<{
          readonly window: string;
          readonly percent: number;
          readonly resetsAt?: string | undefined;
        }>;
      }
    | undefined;
  /** Pass the free Replay (dev) agent, which has no limits. It passes no real provider. */
  readonly allowUnmetered?: boolean | undefined;
}

export const QuotaResult = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), windows: Schema.Array(ServerProviderUsageWindow) }),
  Schema.Struct({
    ok: Schema.Literal(false),
    reason: Schema.String,
    /** When every limit that is over its cap has reset. */
    resetsAt: Schema.optional(Schema.String),
  }),
]);
export type QuotaResult = typeof QuotaResult.Type;

export class Quota extends Context.Service<
  Quota,
  { readonly check: (options: QuotaOptions) => Effect.Effect<QuotaResult> }
>()("dume/workflows/quota") {}

/** For an engine built without providers, as in tests: there is no account to vouch for. */
export const unavailableQuota = Quota.of({
  check: Effect.fn("Quota.check")(() =>
    Effect.succeed({ ok: false as const, reason: "This server cannot check quota." }),
  ),
});

// A reading serves every check this long, so checks close together start the provider's CLI once.
// Nothing older is trusted: a failed read keeps the old numbers, even after an account switch.
const FRESH_MS = 60_000;

const no = (reason: string, resetsAt?: string): QuotaResult => ({
  ok: false,
  reason,
  ...(resetsAt === undefined ? {} : { resetsAt }),
});

/** Providers report one reset a little differently each time, so only a later one is a new one. */
const SAME_RESET_MS = 60 * 60_000;
/** They also round and correct a percent, so a smaller drop than this is no new start. */
const SAME_PERCENT = 2;

/** The percent a limit's use since the start is counted from: 0 once it has started again. */
const startOf = (window: ServerProviderUsageWindow, night: QuotaOptions["night"]) => {
  if (window.kind !== "weekly" && window.kind !== "monthly") return undefined;
  const start = night?.start.find((each) => each.window === window.id);
  if (start === undefined) return undefined;
  const reset =
    start.percent - window.usedPercent > SAME_PERCENT ||
    (start.resetsAt !== undefined &&
      window.resetsAt !== undefined &&
      Date.parse(window.resetsAt) - Date.parse(start.resetsAt) > SAME_RESET_MS);
  return reset ? 0 : start.percent;
};

const judge = (
  provider: ServerProvider,
  limits: ServerProviderUsageLimits,
  options: QuotaOptions,
): QuotaResult => {
  const name = options.instanceId;
  if (limits.needsUsageAccess) {
    return no(`Dum-E may not read ${name}'s limits. Allow usage access in Settings.`);
  }
  if (limits.unavailable?.reason === "unsupported") {
    return no(
      `${name} has no plan limits, such as with an API key, so its use is billed. Sign in with a plan.`,
    );
  }
  if (limits.unavailable) {
    return no(limits.unavailable.message ?? `Could not read ${name}'s limits.`);
  }
  if (
    limits.paidUsage ||
    limits.windows.some((window) => window.id === "monthly_spend" || window.overageAllowed)
  ) {
    return no(
      `${name} can go past its limits at extra cost. Turn off extra usage or credits at the provider.`,
    );
  }
  const windows = planUsageWindows(provider.driver, limits.windows).filter(
    (window) =>
      windowLimitsModel(window, options.model) &&
      (window.modelIds === undefined || window.modelIds.includes(options.model)) &&
      (window.providerIds === undefined ||
        window.providerIds.includes(options.model.split("/")[0]!)),
  );
  if (windows.length === 0) return no(`${name} reported no limit for ${options.model}.`);
  const capOf = (window: ServerProviderUsageWindow) =>
    window.kind === "session"
      ? options.session
      : window.kind === "other"
        ? Math.min(options.session, options.longer)
        : options.longer;
  /** Why `window` has no room, if it has none. */
  const full = (window: ServerProviderUsageWindow) => {
    if (window.usedPercent >= capOf(window)) {
      return `${name}'s ${window.label} is at ${window.usedPercent}%, and the cap is ${capOf(window)}%.`;
    }
    const from = startOf(window, options.night);
    const points = options.night?.points ?? Infinity;
    return from !== undefined && window.usedPercent >= from + points
      ? `${name}'s ${window.label} used ${Math.round(window.usedPercent - from)} points since the night began, and the cap is ${points}.`
      : undefined;
  };
  const over = windows.filter((window) => full(window) !== undefined);
  if (over.length === 0) return { ok: true, windows };
  return no(
    over.map(full).join(" "),
    // One of them without a time means nobody knows when there is room again.
    over.every((window) => window.resetsAt !== undefined)
      ? over
          .map((window) => window.resetsAt!)
          .toSorted()
          .at(-1)
      : undefined,
  );
};

export const make = Effect.gen(function* () {
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const gates = new Map<string, { readonly gate: Semaphore.Semaphore; askedAt: number }>();

  const find = (instanceId: string) =>
    Effect.map(registry.getProviders, (providers) =>
      providers.find((provider) => provider.instanceId === instanceId),
    );

  const isReplayAgent = (provider: ServerProvider) =>
    provider.instanceId !== "devReplay" || provider.driver !== "acpRegistry"
      ? Effect.succeed(false)
      : settings.getSettings.pipe(
          Effect.map((current) => {
            const config = current.providerInstances[provider.instanceId]?.config as
              | { readonly commandArgs?: ReadonlyArray<unknown> }
              | undefined;
            return String(config?.commandArgs?.[0]).endsWith("dev-replay-agent.ts");
          }),
          Effect.orElseSucceed(() => false),
        );

  /** Reads the limits unless a check asked within the last minute. */
  const ask = (provider: ServerProvider) =>
    Effect.suspend(() => {
      let entry = gates.get(provider.instanceId);
      if (!entry) {
        entry = { gate: Semaphore.makeUnsafe(1), askedAt: -Infinity };
        gates.set(provider.instanceId, entry);
      }
      const held = entry;
      return held.gate.withPermits(1)(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          if (now - held.askedAt < FRESH_MS) return;
          yield* registry.refreshUsageLimits(provider.instanceId);
          // When the read began, which is the time a good reading carries.
          held.askedAt = now;
        }),
      );
    });

  const check = Effect.fn("Quota.check")(function* (options: QuotaOptions) {
    const name = options.instanceId;
    const provider = yield* find(name);
    if (!provider || !isProviderAvailable(provider)) {
      return no(`There is no provider "${name}" on this server. Check the name in Settings.`);
    }
    if (!provider.enabled) return no(`${name} is turned off. Turn it on in Settings.`);
    if (yield* isReplayAgent(provider)) {
      return options.allowUnmetered === true
        ? { ok: true as const, windows: [] }
        : no(`${name} has no limits to check. Pass allowUnmetered: true to run it anyway.`);
    }
    // Only these two say whether an account bills past its plan.
    if (provider.driver !== "claudeAgent" && provider.driver !== "codex") {
      return no(
        `Dum-E cannot tell whether ${name} bills past its limits. Use a Claude or Codex plan.`,
      );
    }
    if (provider.auth.status === "unauthenticated") return no(`Sign in to ${name}.`);
    yield* ask(provider);
    const current = (yield* find(name)) ?? provider;
    const readAt = usageProbeTime(current);
    const limits = current.usageLimits;
    if (
      !limits ||
      // Without plan limits, access or a good read there are no old numbers to mistake.
      (!limits.needsUsageAccess &&
        !limits.unavailable &&
        !(
          readAt !== undefined &&
          (gates.get(name)?.askedAt ?? Infinity) - Date.parse(readAt) <= FRESH_MS
        ))
    ) {
      return no(`Could not read ${name}'s limits just now. Check the account and try again.`);
    }
    return judge(current, limits, options);
  });

  return Quota.of({ check });
});

/** Inside `step` only: the answer changes. */
export const quota = {
  Result: QuotaResult,
  check: (options: QuotaOptions) =>
    Effect.flatMap(Quota, (service) => {
      checkOptions("quota.check", options, [
        "instanceId",
        "model",
        "session",
        "longer",
        "night",
        "allowUnmetered",
      ]);
      for (const key of ["instanceId", "model"] as const) {
        if (typeof options?.[key] !== "string" || options[key] === "") {
          throw new Error(`quota.check needs \`${key}\`.`);
        }
      }
      for (const key of ["session", "longer"] as const) {
        const cap = options[key];
        if (!(typeof cap === "number" && cap >= 0 && cap <= 100)) {
          throw new Error(`quota.check's \`${key}\` is a percent from 0 to 100, not ${cap}.`);
        }
      }
      const { night } = options;
      if (night !== undefined && !(night.points > 0 && Array.isArray(night.start))) {
        throw new Error("quota.check's `night` needs `points` above 0 and a `start` list.");
      }
      return service.check(options);
    }),
};
