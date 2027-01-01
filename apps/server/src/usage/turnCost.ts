// What stored turns used, and what that would cost at public API prices. The night report, and the
// price of a thread, count with this. A price or a count that is not known is said, never taken as 0.
import { TurnTokenUsage } from "@dume/contracts/providerRuntime";
import type { TurnCost, TurnCostReason } from "@dume/contracts/usage";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { antigravityRateModel } from "../provider/Drivers/antigravityUsageReader.ts";
import { lookupRate, priceUsageWithCacheSavings, type RateTable } from "./usagePricing.ts";

const decodeTurn = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      model: Schema.optional(Schema.NullOr(Schema.String)),
      status: Schema.optional(Schema.NullOr(Schema.String)),
      turnTokenUsage: Schema.optional(Schema.NullOr(TurnTokenUsage)),
    }),
  ),
);

const encodeThreadIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/** These threads' turns, with only what is counted read out of the stored rows. */
export const readTurns = Effect.fn("turnCost.readTurns")(function* (
  threadIds: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly threadId: string; readonly payload: string }>`
    SELECT thread_id AS "threadId",
      json_object(
        'model', json_extract(payload_json, '$.model'),
        'status', json_extract(payload_json, '$.status'),
        'turnTokenUsage', json_extract(payload_json, '$.turnTokenUsage')
      ) AS payload
    FROM orchestration_v2_projection_provider_turns
    WHERE thread_id IN (SELECT value FROM json_each(${encodeThreadIds(threadIds)}))
  `;
});

export interface ModelTokens {
  /** Null where no model name was stored. */
  readonly model: string | null;
  /** Cached and written ones included, and those of `otherInputTokens`. */
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  /** Subagents and compaction: counted above, but with no model or cache split to price them by. */
  readonly otherInputTokens: number;
  readonly otherOutputTokens: number;
}

/** The sum by model of what these turns reported. A missing number is not counted as zero use. */
export const sumTurns = (payloads: ReadonlyArray<string>) => {
  const models = new Map<string | null, ModelTokens>();
  let missingUsage = false;
  let stillRunning = false;
  let uncountedSubagents = false;
  let subagentTokens = false;
  for (const payload of payloads) {
    const turn = Option.getOrUndefined(decodeTurn(payload));
    const usage = turn?.turnTokenUsage ?? undefined;
    if (usage?.localCommand === true) continue;
    if (usage?.usageStatus !== "complete") {
      if (turn?.status === "running" || turn?.status === "pending") stillRunning = true;
      else missingUsage = true;
    }
    if (usage?.hasSubagents && usage.otherUsage === undefined) uncountedSubagents = true;
    if (usage?.inputTokens === undefined && usage?.outputTokens === undefined) continue;
    const model = turn?.model ?? usage.models?.[0] ?? null;
    const sum = models.get(model);
    const otherInput = usage.otherUsage?.inputTokens ?? 0;
    const otherOutput = usage.otherUsage?.outputTokens ?? 0;
    subagentTokens ||= otherInput > 0 || otherOutput > 0;
    models.set(model, {
      model,
      inputTokens: (sum?.inputTokens ?? 0) + (usage.inputTokens ?? 0) + otherInput,
      cachedInputTokens: (sum?.cachedInputTokens ?? 0) + (usage.cachedInputTokens ?? 0),
      cacheWriteTokens: (sum?.cacheWriteTokens ?? 0) + (usage.cacheCreationTokens ?? 0),
      outputTokens: (sum?.outputTokens ?? 0) + (usage.outputTokens ?? 0) + otherOutput,
      otherInputTokens: (sum?.otherInputTokens ?? 0) + otherInput,
      otherOutputTokens: (sum?.otherOutputTokens ?? 0) + otherOutput,
    });
  }
  return {
    missingUsage,
    stillRunning,
    uncountedSubagents,
    subagentTokens,
    models: [...models.values()].toSorted((left, right) => right.inputTokens - left.inputTokens),
  };
};

export interface Prices {
  readonly rates: RateTable;
  /** The user's own, by model name. */
  readonly overrides: RateTable;
  /** The user's "Map to" names. */
  readonly aliases: ReadonlyMap<string, string>;
}

/** The price of one model's tokens, looked up the way the Usage page names models. */
const priceModel = (tokens: ModelTokens & { model: string }, prices: Prices) => {
  // Some agents store "provider/model"; Usage knows such a model by what follows the slash.
  const slash = tokens.model.indexOf("/");
  const tail = slash === -1 ? tokens.model : tokens.model.slice(slash + 1);
  const name = prices.aliases.get(tokens.model) ?? prices.aliases.get(tail) ?? tokens.model;
  const bare = name.slice(name.indexOf("/") + 1);
  const own = [name.trim(), bare.trim()].find((candidate) => prices.overrides.has(candidate));
  const rateName =
    own ??
    [
      name.startsWith("opencode-go/") ? `opencode_go/${bare}` : name,
      name,
      bare,
      // Antigravity names a model with its thinking level.
      ...(bare.startsWith("gemini-") ? [antigravityRateModel(bare)] : []),
    ].find((candidate) => lookupRate(prices.rates, candidate) !== null) ??
    name;
  const priced = priceUsageWithCacheSavings(
    prices.rates,
    {
      model: rateName,
      totals: {
        uncachedInputTokens: Math.max(
          0,
          tokens.inputTokens -
            tokens.otherInputTokens -
            tokens.cachedInputTokens -
            tokens.cacheWriteTokens,
        ),
        cachedInputTokens: tokens.cachedInputTokens,
        cacheCreationTokens: tokens.cacheWriteTokens,
        outputTokens: tokens.outputTokens - tokens.otherOutputTokens,
        reasoningTokens: 0,
      },
      speed: "standard",
      // A long-prompt price is for one request, and these are sums of many.
      modelCalls: Number.POSITIVE_INFINITY,
      reportedCostUsd: null,
    },
    prices.overrides,
  );
  return {
    usd: priced.costSource === "unpriced" ? null : priced.costUsd,
    longPrompt:
      own === undefined && (lookupRate(prices.rates, rateName)?.contextTiers.length ?? 0) > 0,
  };
};

/** What these turns would cost at API prices, less where `reasons` says why. */
export const priceTurns = (
  payloads: ReadonlyArray<string>,
  prices: Prices,
): Pick<TurnCost, "atLeast" | "models" | "usd" | "reasons"> => {
  const sum = sumTurns(payloads);
  const reasons = new Set<TurnCostReason>();
  if (sum.missingUsage) reasons.add("missingUsage");
  if (sum.stillRunning) reasons.add("stillRunning");
  if (sum.uncountedSubagents || sum.subagentTokens) reasons.add("subagents");
  let usd: number | null = null;
  const models = sum.models.map((tokens) => {
    const { otherInputTokens: _input, otherOutputTokens: _output, ...shown } = tokens;
    if (tokens.model === null) {
      reasons.add("noModel");
      return { ...shown, usd: null };
    }
    const price = priceModel({ ...tokens, model: tokens.model }, prices);
    if (price.usd === null) {
      reasons.add(prices.rates.size === 0 ? "noPrices" : "unpriced");
    } else {
      usd = (usd ?? 0) + price.usd;
      if (price.longPrompt) reasons.add("longPrompt");
    }
    return { ...shown, usd: price.usd };
  });
  return { atLeast: reasons.size > 0, models, usd, reasons: [...reasons] };
};
