import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as NightData from "../workflows/nightData.ts";
import { priceProjects } from "./projectCost.ts";
import { priceTurns } from "./turnCost.ts";
import { resolveModelAliases } from "./usageAggregation.ts";
import { createOverrideRateTable, parseRateTable } from "./usagePricing.ts";

const rates = parseRateTable({
  "model-a": {
    input_cost_per_token: 10e-6,
    output_cost_per_token: 20e-6,
    cache_read_input_token_cost: 1e-6,
    cache_creation_input_token_cost: 12e-6,
  },
  "model-long": {
    input_cost_per_token: 1e-6,
    output_cost_per_token: 2e-6,
    input_cost_per_token_above_200k_tokens: 2e-6,
    output_cost_per_token_above_200k_tokens: 4e-6,
  },
});
const prices = { rates, overrides: createOverrideRateTable({}), aliases: resolveModelAliases({}) };

const turn = (usage: object, model: string | null = "model-a", status = "completed") =>
  JSON.stringify({
    model,
    status,
    turnTokenUsage: {
      usageStatus: "complete",
      usageScope: "main_agent",
      hasSubagents: false,
      ...usage,
    },
  });

// 1000 in, of which 600 cached and 100 written, and 50 out.
const full = {
  inputTokens: 1000,
  cachedInputTokens: 600,
  cacheCreationTokens: 100,
  outputTokens: 50,
};
const FULL_USD = 300 * 10e-6 + 600 * 1e-6 + 100 * 12e-6 + 50 * 20e-6;

describe("what turns would cost", () => {
  it("prices cached, written, plain and output tokens once each, per model", () => {
    const cost = priceTurns([turn(full), turn(full), turn(full, "model-long")], prices);
    expect(cost.atLeast).toBe(true);
    expect(cost.reasons).toEqual(["longPrompt"]);
    expect(cost.models.map((model) => model.model)).toEqual(["model-a", "model-long"]);
    expect(cost.models[0]).toMatchObject({
      inputTokens: 2000,
      cachedInputTokens: 1200,
      cacheWriteTokens: 200,
      outputTokens: 100,
    });
    expect(cost.models[0]!.usd).toBeCloseTo(2 * FULL_USD, 12);
    expect(priceTurns([turn(full)], prices)).toMatchObject({ atLeast: false, reasons: [] });
  });

  it("does not use the long-prompt price for a sum of many requests", () => {
    const cost = priceTurns(
      [turn({ inputTokens: 500_000, outputTokens: 0 }, "model-long")],
      prices,
    );
    expect(cost.usd).toBeCloseTo(0.5, 12);
    expect(cost.reasons).toEqual(["longPrompt"]);
  });

  it.each([
    ["a turn with no numbers", turn({ usageStatus: "unavailable" }), "missingUsage"],
    ["a turn with some numbers", turn({ ...full, usageStatus: "partial" }), "missingUsage"],
    ["subagents nobody counted", turn({ ...full, hasSubagents: true }), "subagents"],
    ["a running turn", turn({ usageStatus: "unavailable" }, "model-a", "running"), "stillRunning"],
    ["a model with no price", turn(full, "model-b"), "unpriced"],
    ["no model name", turn(full, null), "noModel"],
  ])("says at least for %s", (_name, payload, reason) => {
    const cost = priceTurns([turn(full), payload], prices);
    expect(cost.atLeast).toBe(true);
    expect(cost.reasons).toContain(reason);
    expect(cost.usd).toBeGreaterThanOrEqual(FULL_USD);
  });

  it("shows subagent tokens without pricing them", () => {
    const cost = priceTurns(
      [turn({ ...full, hasSubagents: true, otherUsage: { inputTokens: 5000, outputTokens: 7 } })],
      prices,
    );
    expect(cost.models[0]).toMatchObject({ inputTokens: 6000, outputTokens: 57 });
    expect(cost.usd).toBeCloseTo(FULL_USD, 12);
    expect(cost.reasons).toEqual(["subagents"]);
  });

  it("leaves out local commands", () => {
    expect(priceTurns([turn({ ...full, localCommand: true })], prices)).toMatchObject({
      atLeast: false,
      models: [],
      usd: null,
    });
  });

  it("never makes a missing price $0", () => {
    const empty = { ...prices, rates: parseRateTable({}) };
    for (const cost of [
      priceTurns([turn(full)], empty),
      priceTurns([turn(full, "model-b")], prices),
      priceTurns([turn(full, null)], prices),
      priceTurns([turn({ usageStatus: "unavailable" })], prices),
    ]) {
      expect(cost.usd).toBeNull();
    }
    expect(priceTurns([turn(full)], empty).reasons).toEqual(["noPrices"]);
  });

  it("uses your own price and Map to names, also without a price list", () => {
    const own = {
      rates: parseRateTable({}),
      overrides: createOverrideRateTable({
        "my-model": { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 1 },
      }),
      aliases: resolveModelAliases({ preview: "my-model" }),
    };
    for (const model of ["my-model", "preview", "vendor/my-model"]) {
      expect(priceTurns([turn(full, model)], own).usd).toBeCloseTo(1050e-6, 12);
    }
  });

  it("finds a provider-prefixed model by its own name", () => {
    expect(priceTurns([turn(full, "vendor/model-a")], prices).usd).toBeCloseTo(FULL_USD, 12);
  });

  it("counts the same tokens as the night does", () => {
    const payloads = [
      turn(full),
      turn({ ...full, hasSubagents: true, otherUsage: { inputTokens: 5, outputTokens: 7 } }),
      turn(full, null),
    ];
    const night = NightData.usedTokens(payloads);
    const thread = priceTurns(payloads, prices);
    expect(night.models).toEqual(
      thread.models.map(({ model, inputTokens, cachedInputTokens, outputTokens }) => ({
        model: model ?? "unknown model",
        inputTokens,
        cachedInputTokens,
        outputTokens,
      })),
    );
  });

  // A turn whose subagents Claude priced: 0.5 for the main model, 0.25 for another one.
  const claude = turn({
    ...full,
    hasSubagents: true,
    otherUsage: { inputTokens: 5000, outputTokens: 7 },
    claudeCost: [
      { model: "model-a", usd: 0.5 },
      { model: "helper", usd: 0.25 },
    ],
  });
  const own = { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 1 };

  it("takes Claude's figure in place of the turn's list price, never beside it", () => {
    expect(priceTurns([claude], prices)).toMatchObject({ usd: 0.75, atLeast: false });
    expect(priceTurns([claude, turn(full)], prices).usd).toBeCloseTo(0.75 + FULL_USD, 12);
    // A main model the figure does not name is priced from its tokens, without the figure.
    const other = priceTurns(
      [
        turn({
          ...full,
          hasSubagents: true,
          otherUsage: { inputTokens: 1, outputTokens: 1 },
          claudeCost: [{ model: "helper", usd: 9 }],
        }),
      ],
      prices,
    );
    expect(other.usd).toBeCloseTo(FULL_USD, 12);
    expect(other.reasons).toEqual(["subagents"]);
  });

  const part = (model: string, inputTokens: number, more: object = {}) => ({
    model,
    inputTokens,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    ...more,
  });

  it("prices each model a turn used at its own price", () => {
    const two = {
      ...prices,
      rates: parseRateTable({
        "model-a": { input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 },
        "model-b": { input_cost_per_token: 10e-6, output_cost_per_token: 10e-6 },
      }),
    };
    const split = turn({
      inputTokens: 2_000_000,
      outputTokens: 0,
      models: ["model-a", "model-b"],
      byModel: [part("model-a", 1_000_000), part("model-b", 1_000_000)],
    });
    const cost = priceTurns([split, turn({ inputTokens: 10, outputTokens: 0 })], two);
    expect(cost).toMatchObject({ atLeast: false, reasons: [] });
    expect(cost.usd).toBeCloseTo(11 + 10e-6, 12);
    expect(cost.models.map(({ model, inputTokens }) => [model, inputTokens])).toEqual([
      ["model-a", 1_000_010],
      ["model-b", 1_000_000],
    ]);
    // One of them has no price: the other's is the least it can be.
    const half = priceTurns([split], {
      ...prices,
      rates: parseRateTable({
        "model-a": { input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 },
      }),
    });
    expect(half).toMatchObject({ usd: 1, atLeast: true, reasons: ["unpriced"] });
  });

  it("says at least for several models that were not told apart", () => {
    const cost = priceTurns([turn({ ...full, models: ["model-a", "model-b"] })], prices);
    expect(cost).toMatchObject({ atLeast: true, reasons: ["severalModels"] });
    expect(cost.usd).toBeCloseTo(FULL_USD, 12);
  });

  it("prices a model's subagents at your own price, and the rest at Claude's figure", () => {
    const split = turn(
      {
        ...full,
        hasSubagents: true,
        otherUsage: { inputTokens: 1_000_000, outputTokens: 0 },
        models: ["claude-a"],
        claudeCost: [
          { model: "claude-a", usd: 0.5 },
          { model: "helper", usd: 0.25 },
        ],
        byModel: [
          part("claude-a", 901_000, {
            cachedInputTokens: 600,
            cacheCreationTokens: 100,
            outputTokens: 50,
          }),
          part("helper", 100_000),
        ],
      },
      "claude-a[1m]",
    );
    expect(priceTurns([split], prices)).toMatchObject({ usd: 0.75, atLeast: false });
    const mine = priceTurns([split], {
      ...prices,
      overrides: createOverrideRateTable({ "claude-a": own }),
    });
    expect(mine).toMatchObject({ atLeast: false, reasons: [] });
    expect(mine.usd).toBeCloseTo(901_050e-6 + 0.25, 12);
    expect(mine.models.map(({ model }) => model)).toEqual(["claude-a[1m]", "helper"]);
    const helper = priceTurns([split], {
      ...prices,
      overrides: createOverrideRateTable({ helper: own }),
    });
    expect(helper).toMatchObject({ atLeast: false, reasons: [] });
    expect(helper.usd).toBeCloseTo(0.5 + 0.1, 12);
  });

  it("lets your own price win for the model it covers", () => {
    const main = priceTurns([claude], {
      ...prices,
      overrides: createOverrideRateTable({ "model-a": own }),
    });
    expect(main.usd).toBeCloseTo(1050e-6 + 0.25, 12);
    expect(main.reasons).toEqual(["subagents"]);
    const helper = priceTurns([claude], {
      ...prices,
      overrides: createOverrideRateTable({ helper: own }),
    });
    expect(helper).toMatchObject({ usd: 0.5, reasons: ["subagents"] });
  });

  it.live("lets the server do other work while it prices many turns", () =>
    Effect.gen(function* () {
      const rows = Array.from({ length: 5_000 }, (_, index) => ({
        projectId: "p",
        threadId: `t${index % 50}`,
        title: "p",
        deleted: 0,
        payload: turn(full),
      }));
      let turnsOfTheLoop = 0;
      const count = () => {
        turnsOfTheLoop += 1;
        next = setImmediate(count);
      };
      let next = setImmediate(count);
      const [project] = yield* priceProjects(rows, prices);
      clearImmediate(next);
      expect(turnsOfTheLoop).toBeGreaterThan(5);
      expect(project).toMatchObject({ threads: 50, uncountedThreads: 0, atLeast: false });
      expect(project!.usd).toBeCloseTo(5_000 * FULL_USD, 9);
    }),
  );
});
