// What the night is given, what its steps save and what its agents answer.

const { nightData } = Dume;

export const MINUTE = 60_000;

export const HOUR = 60 * MINUTE;

const Text = Schema.String.check(Schema.isPattern(/\S/));

const Positive = Schema.Number.check(Schema.isGreaterThan(0));

const Commands = Schema.Array(Text);

const Model = Schema.Struct({ instanceId: Text, model: Text });

export const Task = Schema.Struct({
  title: Text,
  text: Text,
  /** At least one for a task that changes code. Empty for a test task. */
  checks: Commands,
  /** `test` looks and reports: no commit, checks or pull request. */
  kind: Schema.optional(Schema.Literal("test")),
  /** Numbers of earlier tasks, from 1. All must be combined first. */
  needs: Schema.optional(Schema.Array(Schema.Int)),
  /** Protected files this task may change, as paths from the repository's root. */
  mayChange: Schema.optional(Schema.Array(Text)),
  /** What must be captured from the running app before the task can be ready. */
  proof: Schema.optional(Schema.Literals(["screenshot", "recording"])),
});

export const Input = Schema.Struct({
  /** The repository's folder, as it is added to Dum-E. */
  project: Text,
  /** Left out: the one in `settings.json`. */
  builder: Schema.optional(Model),
  /** Reads each checked change. Another model than the builder's. */
  reviewer: Schema.optional(Model),
  tasks: Schema.Array(Task).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
  setup: Schema.optional(Commands),
  /** What every task starts from: the project folder's HEAD when left out. */
  base: Schema.optional(Text),
  /** Where the secret scan reads a push would go. */
  remote: Schema.optional(Text),
  limits: Schema.optional(
    Schema.Struct({
      taskMinutes: Schema.optionalKey(Positive),
      turnMinutes: Schema.optionalKey(Positive),
      checkMinutes: Schema.optionalKey(Positive),
      nightHours: Schema.optionalKey(Positive),
      session: Schema.optionalKey(Positive),
      longer: Schema.optionalKey(Positive),
      points: Schema.optionalKey(Positive),
    }),
  ),
  /** `false` pushes nothing and opens no pull requests, as in a trial left to itself. */
  pullRequests: Schema.optional(Schema.Boolean),
  /** `false` leaves the build thread's line off the merge commits. */
  threadLinks: Schema.optional(Schema.Boolean),
  /** `false` leaves out the reviewer model's line about the night. */
  writtenSummary: Schema.optional(Schema.Boolean),
  /** A dev copy's free Replay agent may stand in for Claude or Codex. */
  trial: Schema.optional(Schema.Boolean),
});

export const Night = Schema.Struct({
  project: Schema.String,
  base: Schema.String,
  date: Schema.String,
  remote: Schema.String,
  builder: Model,
  reviewer: Model,
  setup: Commands,
  tasks: Schema.Array(Task),
  limits: Schema.Struct({
    taskMinutes: Schema.Number,
    turnMinutes: Schema.Number,
    checkMinutes: Schema.Number,
    nightHours: Schema.Number,
    session: Schema.Number,
    longer: Schema.Number,
    /** Absent in a night approved before this cap, which then has none. */
    points: Schema.optionalKey(Schema.Number),
  }),
  trial: Schema.Boolean,
  askedAt: Schema.Number,
  /** The night's own branch, `overnight/<date>`. */
  branch: Schema.String,
  threadLinks: Schema.Boolean,
  /** Absent in a night approved before pull requests, which then pushes nothing. */
  pullRequests: Schema.optional(Schema.Boolean),
  /** Absent in a night approved before there was a line, which then writes none. */
  writtenSummary: Schema.optional(Schema.Boolean),
  // From `settings.json`, read once with the input. Absent when it says nothing.
  protect: Schema.optional(Commands),
  never: Schema.optional(Commands),
  mayAssume: Schema.optional(Commands),
  builderNote: Schema.optional(Schema.String),
  reviewerNote: Schema.optional(Schema.String),
});

export type NightOf = typeof Night.Type & {
  /** Each account's longer limits when the night began. */
  readonly began?: typeof Weekly.Type | undefined;
};

export const Built = Schema.Struct({
  status: Schema.Literals(["done", "blocked", "tests_look_wrong"]),
  commit: Schema.optional(Schema.String),
  note: Schema.optional(Schema.String),
});

export const Tested = Schema.Struct({
  what: Schema.String,
  ok: Schema.Boolean,
  detail: Schema.optional(Schema.String),
});

export const TestRun = Schema.Struct({
  status: Schema.Literals(["tested", "blocked"]),
  commit: Schema.optional(Schema.String),
  items: Schema.optional(Schema.Array(Tested)),
  note: Schema.optional(Schema.String),
});

const Finding = Schema.Struct({
  file: Schema.String,
  line: Schema.Int,
  problem: Schema.String,
  reproduce: Schema.String,
  blocking: Schema.Boolean,
});

export const Review = Schema.Struct({
  status: Schema.Literals(["reviewed", "blocked"]),
  commit: Schema.optional(Schema.String),
  /** Left out only by a reviewer that is blocked. */
  findings: Schema.optional(Schema.Array(Finding)),
  note: Schema.optional(Schema.String),
});

export const Proved = Schema.Struct({
  status: Schema.Literals(["proved", "blocked"]),
  commit: Schema.optional(Schema.String),
  note: Schema.optional(Schema.String),
});

/** What was captured of a task, and the thread that captured it. */
export const Proof = Schema.Struct({
  threadId: Schema.String,
  files: Schema.Array(nightData.ProofFile),
  note: Schema.optional(Schema.String),
});

/** What a test task reported, once it can be passed on. */
export const Reported = Schema.Struct({
  now: Schema.Number,
  reason: Schema.optional(Schema.String),
  items: Schema.Array(Tested),
  proof: Schema.optional(Proof),
});

export const Captured = Schema.Struct({
  now: Schema.Number,
  reason: Schema.optional(Schema.String),
  proof: Schema.optional(Proof),
});

export const Checked = Schema.Struct({
  ok: Schema.Boolean,
  /** The branch's commit, when it has one. */
  tip: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  /** What failed, when it is something the builder may fix. */
  failure: Schema.optional(Schema.String),
  ms: Schema.Number,
});

export const Reviewed = Schema.Struct({
  now: Schema.Number,
  /** Why there is no review to go by. */
  reason: Schema.optional(Schema.String),
  findings: Schema.Array(Finding),
});

export const Outcome = Schema.Struct({
  task: Schema.Number,
  title: Schema.String,
  status: Schema.Literals(["combined", "tested", "parked", "skipped", "not_run"]),
  /** What a test task tried, bugs and all. */
  tests: Schema.optional(Schema.Array(Tested)),
  reason: Schema.optional(Schema.String),
  branch: Schema.optional(Schema.String),
  commit: Schema.optional(Schema.String),
  threadId: Schema.optional(Schema.String),
  /** Fix rounds used. */
  rounds: Schema.optional(Schema.Number),
  /** What the last review found that does not block. */
  findings: Schema.optional(Schema.Array(Finding)),
  /** The merge commit on the night's branch. */
  merge: Schema.optional(Schema.String),
  /** The builder could not go on without an answer: `reason` holds its question. */
  asked: Schema.optional(Schema.Literals(["blocked", "tests_look_wrong"])),
  /** The task's pull request and what its CI said last. */
  pr: Schema.optional(
    Schema.Struct({
      url: Schema.String,
      ci: Schema.Literals(["passing", "failing", "pending", "none"]),
    }),
  ),
  proof: Schema.optional(Proof),
  /** When the task's first turn began and its last one ended, in epoch milliseconds. */
  time: Schema.optional(Schema.Struct({ from: Schema.Number, to: Schema.Number })),
  /** Why there is no pull request, or why CI was left failing. */
  prNote: Schema.optional(Schema.String),
  /** What the task's own branch changes, not the merge. */
  size: Schema.optional(
    Schema.Struct({ files: Schema.Number, added: Schema.Number, removed: Schema.Number }),
  ),
});

export type TaskOutcome = typeof Outcome.Type;

/**
 * What the night's threads used, and each account's weekly limit around it. `price` is what the
 * tokens would cost at public API prices, which a subscription does not pay.
 */
export const Used = Schema.Struct({
  atLeast: Schema.Boolean,
  models: Schema.Array(
    Schema.Struct({
      model: Schema.String,
      inputTokens: Schema.Number,
      cachedInputTokens: Schema.Number,
      outputTokens: Schema.Number,
    }),
  ),
  price: Schema.optional(
    Schema.Struct({ atLeast: Schema.Boolean, usd: Schema.NullOr(Schema.Number) }),
  ),
  limits: Schema.optional(
    Schema.Array(
      Schema.Struct({ account: Schema.String, before: Schema.Number, after: Schema.Number }),
    ),
  ),
});

/** A night's reading of its accounts' weekly and monthly limits. */
export const Weekly = Schema.Array(
  Schema.Struct({
    account: Schema.String,
    window: Schema.String,
    percent: Schema.Number,
    resetsAt: Schema.optionalKey(Schema.String),
    /** Of an account's limits, the one the report names. */
    shown: Schema.optionalKey(Schema.Boolean),
  }),
);

export const MainSchema = Schema.Struct({
  branch: Schema.String,
  local: Schema.NullOr(Schema.String),
  remote: Schema.optional(Schema.NullOr(Schema.String)),
});

/** A look at the default branch: what moved, and whether the remote could be read. */
export const Looked = Schema.Struct({
  moved: Schema.optional(Schema.String),
  read: Schema.Boolean,
});

export const branchOf = (date: string, number: number) => `overnight-task/${date}-${number}`;

export type Role = (typeof Model)["Type"];

export interface Resume {
  readonly thread: { readonly threadId: string } | undefined;
  readonly rounds: number;
  readonly spent: number;
  readonly before: string | undefined;
  readonly failures: ReadonlyArray<string>;
  readonly feedback: string;
  readonly sentBack: string;
}
