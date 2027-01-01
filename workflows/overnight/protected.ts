// What a night's task may not change unless the approved task names the file: whatever decides
// whether its own work passes, or what the next agent is told.
import { git } from "./git.ts";

/** Protected also when new. */
const ALWAYS: ReadonlyArray<readonly [string, RegExp]> = [
  ["a CI file", /(^|\/)(\.github|\.circleci|\.buildkite)\//],
  ["a CI file", /(^|\/)(\.gitlab-ci\.yml|azure-pipelines\.yml|Jenkinsfile)$/],
  ["agent instructions", /(^|\/)(AGENTS|AGENTS\.override|CLAUDE|CLAUDE\.local|GEMINI)\.md$/i],
  ["agent instructions", /(^|\/)(\.claude|\.codex|\.agents|\.cursor|\.opencode)(\/|$)/],
  ["agent instructions", /(^|\/)(\.cursorrules|opencode\.jsonc?)$/],
  [
    "test or build settings",
    /(^|\/)(jest|vitest|vite|playwright|cypress|karma|ava|eslint)\.(config|workspace|setup)(\.[^/]*)?$/,
  ],
  ["test or build settings", /(^|\/)tsconfig[^/]*\.json$/],
  [
    "test or build settings",
    /(^|\/)(\.mocharc[^/]*|\.eslintrc[^/]*|\.oxlintrc\.json|biome\.jsonc?|pytest\.ini|tox\.ini|setup\.cfg|pyproject\.toml|conftest\.py|Makefile|justfile)$/,
  ],
  [
    "something that runs at setup or in Git",
    /(^|\/)(\.npmrc|\.pnpmfile\.[cm]?js|dume\.json|\.gitattributes|lefthook\.ya?ml)$/,
  ],
  ["a Git hook", /(^|\/)(\.husky|\.githooks|\.vite-hooks)\//],
];

/** Protected only once they exist: new tests are welcome. */
const TESTS = [
  /(^|\/)(__tests__|__snapshots__|__mocks__|tests?|specs?|fixtures)\//,
  /\.(test|spec)\.[^/]+$/,
  /(_test|_spec)\.[^/]+$/,
  /(^|\/)test_[^/]*\.py$/,
  /Tests?\.(java|kt|cs)$/,
];

/** The parts of a package.json that say what runs. */
const RUN_KEYS = ["scripts", "jest", "vitest"];

async function runParts(cwd: string, commit: string, file: string): Promise<string | undefined> {
  try {
    const manifest = JSON.parse(await git(cwd, "show", `${commit}:${file}`));
    return JSON.stringify(RUN_KEYS.map((key) => manifest[key] ?? null));
  } catch {
    return undefined;
  }
}

/**
 * Whether `file` is one of `paths`, or inside one. Case and accents' spelling are ignored, as a Mac
 * ignores them.
 */
const under = (file: string, paths: ReadonlyArray<string>) => {
  const fold = (path: string) => path.normalize("NFC").toLowerCase().replace(/\/$/, "");
  const name = fold(file);
  return paths.map(fold).some((path) => name === path || name.startsWith(`${path}/`));
};

/**
 * The changes from `base` to `commit` that may not be made, one line each: `never` ones, and
 * protected ones that nothing in `mayChange` allows.
 */
export async function protectedChanges(input: {
  readonly cwd: string;
  readonly base: string;
  readonly commit: string;
  readonly mayChange: ReadonlyArray<string>;
  /** The person's own, from `settings.json`. */
  readonly protect?: ReadonlyArray<string> | undefined;
  readonly never?: ReadonlyArray<string> | undefined;
}): Promise<ReadonlyArray<string>> {
  const { cwd, base, commit, mayChange, protect = [], never = [] } = input;
  // Without rename detection a rename is its delete and its add, and each is judged.
  const raw = await git(cwd, "diff", "--raw", "-z", "--no-renames", "--no-abbrev", base, commit);
  const fields = raw.split("\0");
  const found: Array<string> = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [oldMode, newMode, , , status] = fields[index]!.slice(1).split(" ");
    const file = fields[index + 1]!;
    if (under(file, never)) {
      found.push(`${file} (never to be changed)`);
      continue;
    }
    if (mayChange.includes(file)) continue;
    const added = status === "A";
    let why = under(file, protect) ? "protected in your settings" : undefined;
    why ??= ALWAYS.find(([, pattern]) => pattern.test(file))?.[0];
    if (!why && !added && TESTS.some((pattern) => pattern.test(file))) why = "an existing test";
    // A link can stand in for a whole folder of tests, and a submodule brings its own code.
    if (!why && (newMode === "120000" || newMode === "160000")) why = "a link or submodule";
    if (!why && /(^|\/)package\.json$/.test(file) && !added) {
      const before = await runParts(cwd, base, file);
      const after = status === "D" ? undefined : await runParts(cwd, commit, file);
      if (before === undefined || before !== after || oldMode !== newMode) {
        why = "scripts in package.json";
      }
    }
    if (why) found.push(`${file} (${why})`);
  }
  return found;
}
