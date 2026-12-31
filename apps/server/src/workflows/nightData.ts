// What the morning report asks of the server at the end of a night: what the night's threads used,
// and a model's line about it. Neither may fail a night, and neither holds money amounts.
import * as NodeOS from "node:os";

import { type ModelSelection } from "@dume/contracts/modelSelection";
import { ProviderInstanceId } from "@dume/contracts/providerInstance";
import { TurnTokenUsage } from "@dume/contracts/providerRuntime";
import { findSecrets } from "@dume/shared/secretPatterns";
import { graphemePrefix } from "@dume/shared/graphemes";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectNotes from "../project/ProjectNotes.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { checkOptions } from "./options.ts";

export const WRITTEN_LENGTH = 400;
const WRITE_TIMEOUT = "90 seconds";
const NOTES_PER_THREAD = 3;
const NOTE_LENGTH = 300;
const FACTS_LENGTH = 6_000;

export const UsedTokens = Schema.Struct({
  /** A turn of these threads reported no numbers, or not all of them. */
  atLeast: Schema.Boolean,
  models: Schema.Array(
    Schema.Struct({
      model: Schema.String,
      /** Cached ones included. */
      inputTokens: Schema.Number,
      cachedInputTokens: Schema.Number,
      outputTokens: Schema.Number,
    }),
  ),
});
export type UsedTokens = typeof UsedTokens.Type;

export interface SummaryOptions {
  /** A provider instance, as in Settings. */
  readonly instanceId: string;
  readonly model: string;
  /** What the night did. */
  readonly facts: string;
  /** The night's build threads, whose notes go with the facts. */
  readonly threadIds: ReadonlyArray<string>;
}

export class NightData extends Context.Service<
  NightData,
  {
    readonly used: (threadIds: ReadonlyArray<string>) => Effect.Effect<UsedTokens>;
    /** A line of plain text, or none when there is no line to trust. */
    readonly write: (options: SummaryOptions) => Effect.Effect<Option.Option<string>>;
  }
>()("dume/workflows/nightData") {}

/** For an engine built without them, as in tests. */
export const unavailableNightData = NightData.of({
  used: Effect.fn("NightData.used")(function* () {
    return yield* Effect.succeed({ atLeast: true, models: [] });
  }),
  write: Effect.fn("NightData.write")(function* () {
    return yield* Effect.succeed(Option.none<string>());
  }),
});

const decodeTurn = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      model: Schema.optional(Schema.String),
      turnTokenUsage: Schema.optional(TurnTokenUsage),
    }),
  ),
);

const encodeThreadIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/** The sum by model of what these turns reported. A missing number is not counted as zero use. */
export const sumTurns = (payloads: ReadonlyArray<string>): UsedTokens => {
  const models = new Map<string, UsedTokens["models"][number]>();
  let atLeast = false;
  for (const payload of payloads) {
    const turn = Option.getOrUndefined(decodeTurn(payload));
    const usage = turn?.turnTokenUsage;
    if (usage?.localCommand === true) continue;
    if (
      usage?.usageStatus !== "complete" ||
      (usage.hasSubagents && usage.otherUsage === undefined)
    ) {
      atLeast = true;
    }
    if (usage?.inputTokens === undefined && usage?.outputTokens === undefined) continue;
    const model = turn?.model ?? usage.models?.[0] ?? "unknown model";
    const sum = models.get(model);
    models.set(model, {
      model,
      inputTokens:
        (sum?.inputTokens ?? 0) + (usage.inputTokens ?? 0) + (usage.otherUsage?.inputTokens ?? 0),
      cachedInputTokens: (sum?.cachedInputTokens ?? 0) + (usage.cachedInputTokens ?? 0),
      outputTokens:
        (sum?.outputTokens ?? 0) +
        (usage.outputTokens ?? 0) +
        (usage.otherUsage?.outputTokens ?? 0),
    });
  }
  return {
    atLeast,
    models: [...models.values()].toSorted((left, right) => right.inputTokens - left.inputTokens),
  };
};

/** One line, without control or direction marks, cut to `length`. */
const plainLine = (text: string, length: number) =>
  graphemePrefix(
    text.replace(/[\s\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu, " ").trim(),
    length,
  );

const holdsKey = (text: string) => text.split("\n").some((line) => findSecrets(line).length > 0);

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const notes = yield* ProjectNotes.make;
  const writer = yield* TextGeneration.TextGeneration;

  const used = Effect.fn("NightData.used")(function* (threadIds: ReadonlyArray<string>) {
    const rows = yield* sql<{ readonly threadId: string; readonly payload: string }>`
      SELECT thread_id AS "threadId", payload_json AS payload
      FROM orchestration_v2_projection_provider_turns
      WHERE thread_id IN (SELECT value FROM json_each(${encodeThreadIds(threadIds)}))
    `.pipe(Effect.orDie);
    const sum = sumTurns(rows.map((row) => row.payload));
    // A thread that ran and has no turn stored is use nobody counted.
    const seen = new Set(rows.map((row) => row.threadId));
    return { ...sum, atLeast: sum.atLeast || threadIds.some((id) => !seen.has(id)) };
  });

  const write = Effect.fn("NightData.write")(
    function* (options: SummaryOptions) {
      const written = yield* notes.byThreads(options.threadIds, NOTES_PER_THREAD);
      const facts = [
        graphemePrefix(options.facts, FACTS_LENGTH),
        ...[...written.values()]
          .flat()
          .map((note) => `Note from the builder: ${plainLine(note, NOTE_LENGTH)}`),
      ].join("\n");
      // A key is sent to no model, so the line is left out rather than written around it.
      if (holdsKey(options.facts) || [...written.values()].flat().some(holdsKey)) {
        return Option.none<string>();
      }
      const modelSelection: ModelSelection = {
        instanceId: ProviderInstanceId.make(options.instanceId),
        model: options.model,
      };
      const answer = yield* writer.generateNightSummary({
        cwd: NodeOS.tmpdir(),
        facts,
        modelSelection,
      });
      if (holdsKey(answer.line)) return Option.none<string>();
      const line = plainLine(answer.line, WRITTEN_LENGTH);
      return line === "" || holdsKey(line) ? Option.none<string>() : Option.some(line);
    },
    // A step is not interruptible by itself, and the night must not wait on a slow model.
    Effect.interruptible,
    Effect.timeoutOption(WRITE_TIMEOUT),
    Effect.map(Option.flatten),
    Effect.catch((error) =>
      Effect.logInfo("No line was written about the night", error).pipe(
        Effect.as(Option.none<string>()),
      ),
    ),
  );

  return NightData.of({ used, write });
});

const stringList = (value: unknown) =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

/** Inside `step` only: both read what changes. */
export const nightData = {
  Used: UsedTokens,
  used: (threadIds: ReadonlyArray<string>) =>
    Effect.flatMap(NightData, (service) => {
      if (!stringList(threadIds)) throw new Error("nightData.used needs a list of thread ids.");
      return service.used(threadIds);
    }),
  write: (options: SummaryOptions) =>
    Effect.flatMap(NightData, (service) => {
      checkOptions("nightData.write", options, ["instanceId", "model", "facts", "threadIds"]);
      for (const key of ["instanceId", "model", "facts"] as const) {
        if (typeof options?.[key] !== "string" || options[key] === "") {
          throw new Error(`nightData.write needs \`${key}\`.`);
        }
      }
      if (!stringList(options.threadIds)) throw new Error("nightData.write needs `threadIds`.");
      return service.write(options);
    }),
};
