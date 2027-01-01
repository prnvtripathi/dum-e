// What the morning report asks of the server at the end of a night: what the night's threads used,
// and a model's line about it. Neither may fail a night.
import * as NodeOS from "node:os";

import { type ModelSelection } from "@dume/contracts/modelSelection";
import { ProviderInstanceId } from "@dume/contracts/providerInstance";
import { findSecrets } from "@dume/shared/secretPatterns";
import { graphemePrefix } from "@dume/shared/graphemes";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { toSafeThreadAttachmentSegment } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectNotes from "../project/ProjectNotes.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as UsageService from "../usage/UsageService.ts";
import { readTurns, sumTurns } from "../usage/turnCost.ts";
import { checkOptions } from "./options.ts";

export const WRITTEN_LENGTH = 400;
const WRITE_TIMEOUT = "90 seconds";
const NOTES_PER_THREAD = 3;
const NOTE_LENGTH = 300;
const FACTS_LENGTH = 6_000;

/** What the tokens would cost at public API prices on the day of the night. Never recomputed. */
const NightPrice = Schema.Struct({
  atLeast: Schema.Boolean,
  /** Null where unknown, which is not 0. */
  usd: Schema.NullOr(Schema.Number),
});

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
  /** Absent where nothing was counted or the prices could not be read. */
  price: Schema.optional(NightPrice),
});
export type UsedTokens = typeof UsedTokens.Type;

/** What an agent's browser tools saved: the night's proof that something was looked at. */
export const ProofFile = Schema.Struct({
  kind: Schema.Literals(["screenshot", "recording"]),
  path: Schema.String,
});
export type ProofFile = typeof ProofFile.Type;

export interface ProofOptions {
  readonly threadId: string;
  /** Epoch milliseconds: what was saved before it does not count. */
  readonly since: number;
}

const PROOF_FILES = 8;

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
    /** The screenshots and recordings the thread saved, newest last. */
    readonly proof: (options: ProofOptions) => Effect.Effect<ReadonlyArray<ProofFile>>;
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
  proof: Effect.fn("NightData.proof")(function* () {
    return yield* Effect.succeed([]);
  }),
});

/** The night's view of the shared sum. Saved results keep this shape. */
export const usedTokens = (payloads: ReadonlyArray<string>): UsedTokens => {
  const sum = sumTurns(payloads);
  return {
    atLeast: sum.missingUsage || sum.stillRunning || sum.uncountedSubagents,
    models: sum.models.map((model) => ({
      model: model.model ?? "unknown model",
      inputTokens: model.inputTokens,
      cachedInputTokens: model.cachedInputTokens,
      outputTokens: model.outputTokens,
    })),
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
  const usage = yield* UsageService.UsageService;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const proof = Effect.fn("NightData.proof")(function* ({ threadId, since }: ProofOptions) {
    const segment = toSafeThreadAttachmentSegment(threadId);
    if (segment === null) return [];
    const recording = new RegExp(`^${segment}-[0-9a-f-]{36}-(webm|mp4)\\.(webm|mp4)$`);
    const places = [
      {
        kind: "screenshot" as const,
        folder: config.browserArtifactsDir,
        takes: (name: string) =>
          name.startsWith("browser-screenshot-") && name.endsWith(`--${segment}.png`),
      },
      {
        kind: "recording" as const,
        folder: config.attachmentsDir,
        takes: (name: string) => recording.test(name),
      },
    ];
    const found: Array<ProofFile & { readonly at: number }> = [];
    for (const { kind, folder, takes } of places) {
      // A folder nothing was saved in yet is not there.
      const names = yield* fileSystem
        .readDirectory(folder)
        .pipe(Effect.orElseSucceed(() => [] as Array<string>));
      for (const name of names.filter(takes)) {
        const file = path.join(folder, name);
        const stat = yield* fileSystem.stat(file).pipe(Effect.option);
        if (Option.isNone(stat) || stat.value.type !== "File" || Number(stat.value.size) === 0) {
          continue;
        }
        const at = Option.getOrUndefined(stat.value.mtime)?.getTime() ?? 0;
        if (at >= since) found.push({ kind, path: file, at });
      }
    }
    // The newest of each kind, so that many screenshots never push a recording out.
    return places.flatMap(({ kind }) =>
      found
        .filter((file) => file.kind === kind)
        .toSorted((left, right) => left.at - right.at)
        .slice(-PROOF_FILES)
        .map((file) => ({ kind, path: file.path })),
    );
  });

  const used = Effect.fn("NightData.used")(function* (threadIds: ReadonlyArray<string>) {
    const rows = yield* readTurns(threadIds).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.orDie,
    );
    const sum = usedTokens(rows.map((row) => row.payload));
    // A thread that ran and has no turn stored is use nobody counted.
    const seen = new Set(rows.map((row) => row.threadId));
    const unstored = threadIds.some((id) => !seen.has(id));
    const price =
      sum.models.length === 0
        ? undefined
        : yield* usage.priceStoredTurns(rows.map((row) => row.payload)).pipe(
            Effect.map((cost) => ({ atLeast: cost.atLeast || unstored, usd: cost.usd })),
            Effect.catch((error) =>
              Effect.logInfo("The night's price was not read", error).pipe(Effect.as(undefined)),
            ),
          );
    return {
      ...sum,
      atLeast: sum.atLeast || unstored,
      ...(price === undefined ? {} : { price }),
    };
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

  return NightData.of({ used, write, proof });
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
  ProofFile,
  proof: (options: ProofOptions) =>
    Effect.flatMap(NightData, (service) => {
      checkOptions("nightData.proof", options, ["threadId", "since"]);
      if (typeof options?.threadId !== "string" || typeof options.since !== "number") {
        throw new Error("nightData.proof needs `threadId` and `since`.");
      }
      return service.proof(options);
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
