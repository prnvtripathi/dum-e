// What stored turns used, and what that would cost at public API prices. The night report, and the
// price of a thread, count with this. A price or a count that is not known is said, never taken as 0.
import { type ModelTokenUsage, TurnTokenUsage } from "@dume/contracts/providerRuntime";
import type { TurnCost, TurnCostReason } from "@dume/contracts/usage";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { antigravityRateModel } from "../provider/Drivers/antigravityUsageReader.ts";
import { lookupRate, priceUsageWithCacheSavings, type RateTable } from "./usagePricing.ts";

/** A stored turn's model, state and usage; none where the row does not read as one. */
export const decodeTurn = Schema.decodeUnknownOption(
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
  /** Turns priced from their tokens alone. */
  readonly plainTurns: number;
  /**
   * The tokens in turns that also carry Claude's figure, and that figure: the main agent's alone,
   * or all of the model's where the turn is told apart by model.
   */
  readonly claudeInput: number;
  readonly claudeCached: number;
  readonly claudeWritten: number;
  readonly claudeOutput: number;
  readonly claudeCost: ReadonlyArray<{
    model: string;
    usd: number;
    main: boolean;
    /** The figure is for exactly the tokens counted here, so either can replace the other. */
    whole?: true;
  }>;
}

interface ModelSum extends ModelTokens {
  /** Added to in place: a copy for each turn would take a time that grows with the square. */
  readonly claudeCost: Array<ModelTokens["claudeCost"][number]>;
}

const claudeName = (model: string) => model.toLowerCase().replace(/\[1m\]$/, "");

/** Adds one model's part of a turn, with Claude's figure for it if there is one. */
const addPart = (
  models: Map<string | null, ModelSum>,
  model: string,
  part: ModelTokenUsage & { readonly usd: number | undefined },
) => {
  const sum = models.get(model);
  const { usd } = part;
  const claude = (count: number) => (usd === undefined ? 0 : count);
  const claudeCost = sum?.claudeCost ?? [];
  if (usd !== undefined) claudeCost.push({ model, usd, main: true, whole: true });
  models.set(model, {
    model,
    inputTokens: (sum?.inputTokens ?? 0) + part.inputTokens,
    cachedInputTokens: (sum?.cachedInputTokens ?? 0) + part.cachedInputTokens,
    cacheWriteTokens: (sum?.cacheWriteTokens ?? 0) + part.cacheCreationTokens,
    outputTokens: (sum?.outputTokens ?? 0) + part.outputTokens,
    otherInputTokens: sum?.otherInputTokens ?? 0,
    otherOutputTokens: sum?.otherOutputTokens ?? 0,
    plainTurns: (sum?.plainTurns ?? 0) + (usd === undefined ? 1 : 0),
    claudeInput: (sum?.claudeInput ?? 0) + claude(part.inputTokens),
    claudeCached: (sum?.claudeCached ?? 0) + claude(part.cachedInputTokens),
    claudeWritten: (sum?.claudeWritten ?? 0) + claude(part.cacheCreationTokens),
    claudeOutput: (sum?.claudeOutput ?? 0) + claude(part.outputTokens),
    claudeCost,
  });
};

/**
 * Adds turns up by model, one at a time, so that a long sum can stop for other work. A missing
 * number is not counted as zero use.
 */
export const startSum = () => {
  const models = new Map<string | null, ModelSum>();
  let missingUsage = false;
  let stillRunning = false;
  let uncountedSubagents = false;
  let subagentTokens = false;
  let severalModels = false;
  const add = (stored: ReturnType<typeof decodeTurn>) => {
    const turn = Option.getOrUndefined(stored);
    const usage = turn?.turnTokenUsage ?? undefined;
    if (usage?.localCommand === true) return;
    if (usage?.usageStatus !== "complete") {
      if (turn?.status === "running" || turn?.status === "pending") stillRunning = true;
      else missingUsage = true;
    }
    if (usage?.hasSubagents && usage.otherUsage === undefined) uncountedSubagents = true;
    if (usage?.inputTokens === undefined && usage?.outputTokens === undefined) return;
    const model = turn?.model ?? usage.models?.[0] ?? null;
    if (usage.byModel !== undefined) {
      for (const part of usage.byModel) {
        // The turn's own name for its model, so that it stays one row with its other turns.
        const same = model !== null && claudeName(model) === claudeName(part.model);
        addPart(models, same ? model : part.model, {
          ...part,
          usd: usage.claudeCost?.find((entry) => entry.model === part.model)?.usd,
        });
      }
      return;
    }
    severalModels ||= (usage.models?.length ?? 0) > 1;
    const sum = models.get(model);
    const otherInput = usage.otherUsage?.inputTokens ?? 0;
    const otherOutput = usage.otherUsage?.outputTokens ?? 0;
    // Claude's figure includes the main agent. It is used only where the main model is named in
    // it, so that the same work is never also priced from its tokens.
    const roots = new Set([model ?? "", ...(usage.models ?? [])].map(claudeName));
    const claude = usage.claudeCost?.some(
      (entry) => model !== null && claudeName(entry.model) === claudeName(model),
    )
      ? usage.claudeCost.map((entry) => ({ ...entry, main: roots.has(claudeName(entry.model)) }))
      : undefined;
    subagentTokens ||= claude === undefined && (otherInput > 0 || otherOutput > 0);
    const claudeMain = (count: number | undefined) => (claude === undefined ? 0 : (count ?? 0));
    const claudeCost = sum?.claudeCost ?? [];
    if (claude !== undefined) claudeCost.push(...claude);
    models.set(model, {
      model,
      inputTokens: (sum?.inputTokens ?? 0) + (usage.inputTokens ?? 0) + otherInput,
      cachedInputTokens: (sum?.cachedInputTokens ?? 0) + (usage.cachedInputTokens ?? 0),
      cacheWriteTokens: (sum?.cacheWriteTokens ?? 0) + (usage.cacheCreationTokens ?? 0),
      outputTokens: (sum?.outputTokens ?? 0) + (usage.outputTokens ?? 0) + otherOutput,
      otherInputTokens: (sum?.otherInputTokens ?? 0) + otherInput,
      otherOutputTokens: (sum?.otherOutputTokens ?? 0) + otherOutput,
      plainTurns: (sum?.plainTurns ?? 0) + (claude === undefined ? 1 : 0),
      claudeInput: (sum?.claudeInput ?? 0) + claudeMain(usage.inputTokens),
      claudeCached: (sum?.claudeCached ?? 0) + claudeMain(usage.cachedInputTokens),
      claudeWritten: (sum?.claudeWritten ?? 0) + claudeMain(usage.cacheCreationTokens),
      claudeOutput: (sum?.claudeOutput ?? 0) + claudeMain(usage.outputTokens),
      claudeCost,
    });
  };
  const total = () => ({
    missingUsage,
    stillRunning,
    uncountedSubagents,
    subagentTokens,
    severalModels,
    models: [...models.values()].toSorted((left, right) => right.inputTokens - left.inputTokens),
  });
  return { add, total };
};

export type TurnSum = ReturnType<ReturnType<typeof startSum>["total"]>;

export const sumTurns = (payloads: ReadonlyArray<string>): TurnSum => {
  const sum = startSum();
  for (const payload of payloads) sum.add(decodeTurn(payload));
  return sum.total();
};

export interface Prices {
  readonly rates: RateTable;
  /** The user's own, by model name. */
  readonly overrides: RateTable;
  /** The user's "Map to" names. */
  readonly aliases: ReadonlyMap<string, string>;
}

/** The names that price a model: the user's "Map to" and own price first. */
const namesOf = (model: string, prices: Prices) => {
  // Some agents store "provider/model"; Usage knows such a model by what follows the slash.
  const slash = model.indexOf("/");
  const tail = slash === -1 ? model : model.slice(slash + 1);
  const alias =
    prices.aliases.get(model) ?? prices.aliases.get(tail) ?? prices.aliases.get(claudeName(model));
  const name = alias ?? model;
  const bare = name.slice(name.indexOf("/") + 1);
  const own = [name.trim(), bare.trim(), claudeName(bare)].find((candidate) =>
    prices.overrides.has(candidate),
  );
  return { name, bare, own, chosen: alias !== undefined || own !== undefined };
};

interface MainTokens {
  readonly model: string;
  /** Cached and written ones included. */
  readonly input: number;
  readonly cached: number;
  readonly written: number;
  readonly output: number;
}

/** The price of one model's tokens, looked up the way the Usage page names models. */
const priceModel = (tokens: MainTokens, prices: Prices) => {
  const { name, bare, own } = namesOf(tokens.model, prices);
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
        uncachedInputTokens: Math.max(0, tokens.input - tokens.cached - tokens.written),
        cachedInputTokens: tokens.cached,
        cacheCreationTokens: tokens.written,
        outputTokens: tokens.output,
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
export const priceSum = (
  sum: TurnSum,
  prices: Prices,
): Pick<TurnCost, "atLeast" | "models" | "usd" | "reasons"> => {
  const reasons = new Set<TurnCostReason>();
  if (sum.missingUsage) reasons.add("missingUsage");
  if (sum.stillRunning) reasons.add("stillRunning");
  if (sum.uncountedSubagents || sum.subagentTokens) reasons.add("subagents");
  if (sum.severalModels) reasons.add("severalModels");
  let usd: number | null = null;
  const models = sum.models.map((tokens) => {
    const shown = {
      model: tokens.model,
      inputTokens: tokens.inputTokens,
      cachedInputTokens: tokens.cachedInputTokens,
      cacheWriteTokens: tokens.cacheWriteTokens,
      outputTokens: tokens.outputTokens,
    };
    const model = tokens.model;
    if (model === null) {
      reasons.add("noModel");
      return { ...shown, usd: null };
    }
    // With the user's own price or "Map to" for the main model, its tokens are priced that way and
    // Claude's figure for it is dropped. Its own subagents then stay unpriced, as before.
    const mainChosen = namesOf(model, prices).chosen;
    let claudeUsd: number | null = null;
    for (const entry of tokens.claudeCost) {
      if (entry.whole) {
        if (!mainChosen) claudeUsd = (claudeUsd ?? 0) + entry.usd;
        continue;
      }
      if (mainChosen) reasons.add("subagents");
      if (namesOf(entry.model, prices).chosen) {
        if (!entry.main) reasons.add("subagents");
      } else if (!mainChosen || !entry.main) {
        claudeUsd = (claudeUsd ?? 0) + entry.usd;
      }
    }
    const replaced = mainChosen ? 0 : 1;
    let listUsd: number | null = null;
    if (mainChosen || tokens.plainTurns > 0) {
      const price = priceModel(
        {
          model,
          input: tokens.inputTokens - tokens.otherInputTokens - replaced * tokens.claudeInput,
          cached: tokens.cachedInputTokens - replaced * tokens.claudeCached,
          written: tokens.cacheWriteTokens - replaced * tokens.claudeWritten,
          output: tokens.outputTokens - tokens.otherOutputTokens - replaced * tokens.claudeOutput,
        },
        prices,
      );
      listUsd = price.usd;
      if (listUsd === null) reasons.add(prices.rates.size === 0 ? "noPrices" : "unpriced");
      else if (price.longPrompt) reasons.add("longPrompt");
    }
    const modelUsd =
      listUsd === null && claudeUsd === null ? null : (listUsd ?? 0) + (claudeUsd ?? 0);
    if (modelUsd !== null) usd = (usd ?? 0) + modelUsd;
    return { ...shown, usd: modelUsd };
  });
  return { atLeast: reasons.size > 0, models, usd, reasons: [...reasons] };
};

export const priceTurns = (payloads: ReadonlyArray<string>, prices: Prices) =>
  priceSum(sumTurns(payloads), prices);
