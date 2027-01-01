// The night's words and numbers, for its result.
import { quotaCheck } from "./guards.ts";
import { cut } from "./prompts.ts";
import { type NightOf, type TaskOutcome, Used, Weekly } from "./types.ts";

const { step, nightData } = Dume;

/** How full each of the night's accounts is for the week and month, left out when it cannot be read. */
export const weekly = (night: NightOf, name: string) =>
  step.try(
    name,
    { returns: Weekly },
    Effect.gen(function* () {
      const read: Array<(typeof Weekly.Type)[number]> = [];
      for (const who of [night.builder, night.reviewer]) {
        // No cap of the night's: a reading is wanted however full the account is.
        const room = yield* quotaCheck(
          { trial: night.trial, limits: { ...night.limits, session: 100, longer: 100 } },
          who,
        );
        const account = who.instanceId;
        for (const window of room.ok ? room.windows : []) {
          if (window.kind !== "weekly" && window.kind !== "monthly") continue;
          // The two roles may share an account, and then most of its limits.
          if (read.some((each) => each.account === account && each.window === window.id)) continue;
          const shown =
            window.kind === "weekly" &&
            !read.some((each) => each.account === account && each.shown);
          read.push({
            account,
            window: window.id,
            percent: window.usedPercent,
            ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
            ...(shown ? { shown } : {}),
          });
        }
      }
      return read;
    }),
  );

/** The night's use, and its line. Neither may keep the result from being saved. */
export const reportExtras = Effect.fnUntraced(function* (
  night: NightOf,
  input: {
    readonly threads: ReadonlyArray<string>;
    readonly builds: ReadonlyArray<string>;
    readonly before: (typeof Weekly)["Type"];
    readonly facts: string;
  },
) {
  const after = yield* weekly(night, "limits-end");
  const tokens = yield* step.try(
    "used",
    {
      returns: Schema.Struct({
        atLeast: Used.fields.atLeast,
        models: Used.fields.models,
        price: Used.fields.price,
      }),
    },
    Effect.suspend(() => nightData.used(input.threads)),
  );
  const limits = (after.outcome === "done" ? after.value : []).flatMap((now) => {
    if (now.shown !== true) return [];
    const then = input.before.find(
      (each) => each.account === now.account && each.window === now.window,
    );
    return then === undefined
      ? []
      : [{ account: now.account, before: then.percent, after: now.percent }];
  });
  const used =
    tokens.outcome === "done"
      ? { ...tokens.value, ...(limits.length === 0 ? {} : { limits }) }
      : undefined;
  if (night.writtenSummary !== true) return { used, written: undefined };
  const wrote = yield* step.try(
    "written",
    { returns: Schema.Struct({ line: Schema.optional(Schema.String) }) },
    Effect.gen(function* () {
      const room = yield* quotaCheck(night, night.reviewer);
      if (!room.ok) return {};
      const line = yield* nightData.write({
        instanceId: night.reviewer.instanceId,
        model: night.reviewer.model,
        facts: input.facts,
        threadIds: input.builds,
      });
      return Option.isSome(line) ? { line: line.value } : {};
    }),
  );
  return { used, written: wrote.outcome === "done" ? wrote.value.line : undefined };
});

const firstLine = (text: string) => cut(text.split("\n", 1)[0]!, 200);

/** The night in words, which the run page and its lists show first. */
export const summarize = (
  night: NightOf,
  tasks: ReadonlyArray<TaskOutcome>,
  tip: string | undefined,
  main: string,
) => {
  const count = tasks.filter((task) => task.status === "combined").length;
  const bugs = (task: TaskOutcome) => {
    const found = task.tests?.filter((item) => !item.ok).length ?? 0;
    return task.status === "tested" ? ` [${found} bug(s) found]` : "";
  };
  return [
    tip === undefined
      ? `Nothing was combined, so ${night.branch} was not made.`
      : `${count} of ${tasks.length} task(s) combined into ${night.branch}, at ${tip.slice(0, 10)}. ${night.branch} is not pushed.`,
    ...tasks.map(
      (task) =>
        `${task.task}. ${task.status.replace("_", " ")}: ${task.title.replace(/\s+/g, " ")}${bugs(task)}${task.reason === undefined ? "" : ` (${firstLine(task.reason)})`}${task.pr === undefined ? "" : ` ${task.pr.url} CI ${task.pr.ci}`}${task.prNote === undefined ? "" : ` (${firstLine(task.prNote)})`}`,
    ),
    main,
  ].join("\n");
};
