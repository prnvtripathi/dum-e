// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads recorded provider output.
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import {
  addClaudeLedgerUsage,
  claudeLedgerDelta,
  claudeModelLedger,
  normalizeClaudeTurnTokenUsage,
} from "./ClaudeTurnTokenUsage.ts";
import {
  accumulateCodexTurnTokenUsage,
  noteCodexReroute,
  completeCodexTurnTokenUsage,
  getCodexTurnAccumulator,
  makeCodexTurnTokenUsageState,
} from "./CodexTurnTokenUsage.ts";

const breakdown = (input: number, cached: number, output: number) => ({
  totalTokens: input + output,
  inputTokens: input,
  cachedInputTokens: cached,
  outputTokens: output,
  reasoningOutputTokens: 0,
});
const update = (total: ReturnType<typeof breakdown>, last = total) => ({
  total,
  last,
  modelContextWindow: 200_000,
});

describe("billable native turn usage", () => {
  it("adds each Codex response once and excludes the prior resumed history", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "turn";
    const first = update(breakdown(1010, 505, 102), breakdown(10, 5, 2));
    accumulateCodexTurnTokenUsage(state, "turn", first);
    accumulateCodexTurnTokenUsage(state, "turn", first);
    accumulateCodexTurnTokenUsage(
      state,
      "turn",
      update(breakdown(1030, 515, 108), breakdown(20, 10, 6)),
    );
    expect(completeCodexTurnTokenUsage(state, "turn", true)).toEqual({
      usageStatus: "complete",
      usageScope: "main_agent",
      hasSubagents: false,
      inputTokens: 30,
      cachedInputTokens: 15,
      outputTokens: 8,
      reasoningTokens: 0,
    });
  });

  it("does not count a response twice after a late Codex snapshot from the previous turn", () => {
    const state = makeCodexTurnTokenUsageState();
    const previous = update(breakdown(100, 40, 20));
    state.activeTurnId = "current";
    // A restored report can still provide the first baseline, before this turn reports usage.
    accumulateCodexTurnTokenUsage(state, "previous", previous);
    accumulateCodexTurnTokenUsage(
      state,
      "current",
      update(breakdown(140, 60, 25), breakdown(30, 15, 4)),
    );
    accumulateCodexTurnTokenUsage(state, "previous", previous);
    accumulateCodexTurnTokenUsage(
      state,
      "current",
      update(breakdown(170, 75, 29), breakdown(30, 15, 4)),
    );
    expect(completeCodexTurnTokenUsage(state, "current", true)).toMatchObject({
      usageStatus: "complete",
      inputTokens: 70,
      cachedInputTokens: 35,
      outputTokens: 9,
    });
  });

  it("keeps previous responses when compaction resets Codex cumulative counters", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "turn";
    accumulateCodexTurnTokenUsage(state, "turn", update(breakdown(100, 40, 20)));
    accumulateCodexTurnTokenUsage(state, "turn", update(breakdown(20, 5, 3)));
    getCodexTurnAccumulator(state, "turn").hasSubagents = true;
    expect(completeCodexTurnTokenUsage(state, "turn", false)).toMatchObject({
      usageStatus: "partial",
      hasSubagents: true,
      inputTokens: 120,
      cachedInputTokens: 45,
      outputTokens: 23,
    });
  });

  it("counts Claude cached input inside total input and bounds thinking output", () => {
    expect(
      normalizeClaudeTurnTokenUsage(
        {
          subtype: "success",
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 40,
            cache_creation_input_tokens: 10,
            output_tokens: 20,
            output_tokens_details: { thinking_tokens: 25 },
          },
        },
        true,
        "completed",
      ),
    ).toEqual({
      usageStatus: "complete",
      usageScope: "main_agent",
      hasSubagents: true,
      inputTokens: 150,
      cachedInputTokens: 40,
      cacheCreationTokens: 10,
      outputTokens: 20,
      reasoningTokens: 20,
    });
  });

  it.each(["failed", "interrupted", "completed"] as const)(
    "retains measured Claude steering usage as partial after %s without final usage",
    (status) => {
      expect(
        normalizeClaudeTurnTokenUsage(
          status === "completed" ? { subtype: "success" } : undefined,
          true,
          status,
          [
            { input_tokens: 100, cache_read_input_tokens: 40, output_tokens: 20 },
            { input_tokens: 5, cache_read_input_tokens: 2, output_tokens: 3 },
          ],
        ),
      ).toEqual({
        usageStatus: "partial",
        usageScope: "main_agent",
        hasSubagents: true,
        inputTokens: 147,
        cachedInputTokens: 42,
        outputTokens: 23,
      });
    },
  );

  it.each([undefined])(
    "keeps unavailable Claude usage unavailable without measured segments (%s)",
    (usage) => {
      expect(
        normalizeClaudeTurnTokenUsage({ subtype: "success", usage }, false, "completed")
          .usageStatus,
      ).toBe("unavailable");
    },
  );

  it("measures Claude ledger growth only from a known, nondecreasing baseline", () => {
    const ledger = (output: number) =>
      claudeModelLedger({ "claude-sonnet-4-6": { inputTokens: 100, outputTokens: output } });
    expect(claudeLedgerDelta(ledger(10), ledger(25))).toMatchObject({
      inputTokens: 0,
      outputTokens: 15,
    });
    expect(claudeLedgerDelta(ledger(25), ledger(10))).toBeUndefined();
    expect(claudeLedgerDelta(undefined, ledger(10))).toBeUndefined();
    expect(claudeModelLedger({})).toBeUndefined();
  });

  // The results one real session reported, by line of its recording.
  const recorded = (fixture: string, line: number) =>
    claudeModelLedger(
      JSON.parse(
        NodeFS.readFileSync(
          new URL(`../../testkit/fixtures/${fixture}/claude_transcript.ndjson`, import.meta.url),
          "utf8",
        ).split("\n")[line - 1]!,
      ).frame.modelUsage,
    );

  it("takes Claude's cost as the growth since the last result, subagents included", () => {
    const fixture = "claude_background_subagent_after_root";
    const growth = claudeLedgerDelta(recorded(fixture, 107), recorded(fixture, 136))!;
    expect(growth.cost!.get("claude-sonnet-4-6")).toBeCloseTo(0.62662 - 0.40324, 4);
    const nested = claudeLedgerDelta(new Map(), recorded("claude_nested_subagent_model", 104))!;
    expect([...nested.cost!.keys()].toSorted()).toEqual([
      "claude-haiku-4-5-20251001",
      "claude-sonnet-4-6",
    ]);
  });

  it("has no cost after a resume, a /clear or rollback, or for a guessed price", () => {
    // Resumed with nothing to compare against.
    expect(claudeLedgerDelta(undefined, recorded("thread_rollback", 13))).toBeUndefined();
    // The totals start over, as they do on rollback and /clear.
    expect(
      claudeLedgerDelta(recorded("thread_rollback", 13), recorded("thread_rollback", 23)),
    ).toBeUndefined();
    const model = (costUSD: number, output: number, costBasis?: string) =>
      claudeModelLedger({ m: { inputTokens: 1, outputTokens: output, costUSD, costBasis } });
    // Only the money went back, or it is a guess: the tokens still count.
    for (const now of [model(0.5, 9), model(2, 9, "unknown")]) {
      const growth = claudeLedgerDelta(model(1, 3), now)!;
      expect(growth.outputTokens).toBe(6);
      expect(growth.cost).toBeUndefined();
    }
    // One segment without a figure leaves the whole turn without one.
    const known = claudeLedgerDelta(model(1, 3), model(2, 9));
    const guessed = claudeLedgerDelta(model(1, 3), model(2, 9, "unknown"));
    expect(addClaudeLedgerUsage(known, guessed)!.cost).toBeUndefined();
    expect(addClaudeLedgerUsage(known, known)!.cost!.get("m")).toBe(2);
  });

  it("tells the models of a Claude turn apart only when they add up to it", () => {
    const ledger = claudeLedgerDelta(new Map(), recorded("claude_nested_subagent_model", 104))!;
    const usage = (input: number) =>
      normalizeClaudeTurnTokenUsage(
        { subtype: "success", usage: { input_tokens: input, output_tokens: 1 } },
        true,
        "completed",
        [],
        { rootModels: new Set(["claude-sonnet-4-6"]), ledger },
      );
    const split = usage(1);
    expect(split.byModel!.map((entry) => entry.model).toSorted()).toEqual([
      "claude-haiku-4-5-20251001",
      "claude-sonnet-4-6",
    ]);
    const sum = (field: "inputTokens" | "outputTokens") =>
      split.byModel!.reduce((total, entry) => total + entry[field], 0);
    expect(sum("inputTokens")).toBe(split.inputTokens! + split.otherUsage!.inputTokens);
    expect(sum("outputTokens")).toBe(split.outputTokens! + split.otherUsage!.outputTokens);
    // More than the ledger knows of.
    expect(usage(1_000_000_000).byModel).toBeUndefined();
    // One model and nothing beside it is the turn itself.
    const plain = claudeLedgerDelta(
      new Map(),
      claudeModelLedger({ m: { inputTokens: 5, outputTokens: 3 } }),
    );
    expect(
      normalizeClaudeTurnTokenUsage(
        { subtype: "success", usage: { input_tokens: 5, output_tokens: 3 } },
        false,
        "completed",
        [],
        { ledger: plain },
      ).byModel,
    ).toBeUndefined();
  });

  it("keeps what a Codex turn used before it was sent to another model", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "turn";
    accumulateCodexTurnTokenUsage(state, "turn", update(breakdown(100, 40, 20)));
    noteCodexReroute(state, "turn", "model-a");
    accumulateCodexTurnTokenUsage(
      state,
      "turn",
      update(breakdown(150, 50, 25), breakdown(50, 10, 5)),
    );
    expect(completeCodexTurnTokenUsage(state, "turn", true, "model-b")).toMatchObject({
      inputTokens: 150,
      models: ["model-a", "model-b"],
      byModel: [
        { model: "model-a", inputTokens: 100, cachedInputTokens: 40, outputTokens: 20 },
        { model: "model-b", inputTokens: 50, cachedInputTokens: 10, outputTokens: 5 },
      ],
    });
    // Sent on before it used anything, the turn has one model.
    state.activeTurnId = "next";
    noteCodexReroute(state, "next", "model-a");
    accumulateCodexTurnTokenUsage(
      state,
      "next",
      update(breakdown(160, 50, 26), breakdown(10, 0, 1)),
    );
    expect(completeCodexTurnTokenUsage(state, "next", true, "model-b")).not.toHaveProperty(
      "byModel",
    );
  });

  it("adds Claude steering segments to the final measured result once", () => {
    expect(
      normalizeClaudeTurnTokenUsage(
        { subtype: "success", usage: { input_tokens: 5, output_tokens: 3 } },
        false,
        "completed",
        [{ input_tokens: 4, output_tokens: 2 }],
      ),
    ).toMatchObject({ usageStatus: "complete", inputTokens: 9, outputTokens: 5 });
  });
});
