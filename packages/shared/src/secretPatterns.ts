/**
 * Key types with a distinctive shape, shared by the composer's paste detection and the scan
 * before a push. Matching by shape misses passwords and keys with no fixed form.
 */
export interface KeyShape {
  /** What the person is told was found. */
  readonly label: string;
  /** The variable a pasted key is saved as. Shapes without one are only looked for in pushes. */
  readonly envName: string | null;
  /** Unanchored. Group 1 is the documented prefix; group 2, if any, is the random part. */
  readonly source: string;
  /** The random part's alphabet, checked so names and placeholders don't match. */
  readonly body: "alnum" | "letters" | null;
}

export const KEY_SHAPES: ReadonlyArray<KeyShape> = [
  {
    label: "OpenRouter API key",
    envName: "OPENROUTER_API_KEY",
    source: "(sk-or-v1-)[0-9a-f]{64}",
    body: null,
  },
  {
    label: "Anthropic API key",
    envName: "ANTHROPIC_API_KEY",
    source: "(sk-ant-(?:api03|admin01)-)([A-Za-z0-9_-]{93})AA",
    body: "alnum",
  },
  {
    label: "Claude Code token",
    envName: "CLAUDE_CODE_OAUTH_TOKEN",
    source: "(sk-ant-oat01-)[A-Za-z0-9_-]{80,120}",
    body: "alnum",
  },
  {
    label: "OpenAI API key",
    envName: "OPENAI_API_KEY",
    source:
      "(sk-(?:proj|svcacct|admin)-)(?:[A-Za-z0-9_-]{74}|[A-Za-z0-9_-]{58})T3BlbkFJ(?:[A-Za-z0-9_-]{74}|[A-Za-z0-9_-]{58})",
    body: "alnum",
  },
  {
    label: "OpenAI API key",
    envName: "OPENAI_API_KEY",
    source: "(sk-)[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}",
    body: "alnum",
  },
  {
    label: "GitHub token",
    envName: "GITHUB_TOKEN",
    source: "(gh[pousr]_)[A-Za-z0-9]{36}",
    body: "alnum",
  },
  {
    label: "GitHub token",
    envName: "GITHUB_TOKEN",
    source: "(github_pat_)[A-Za-z0-9]{22}_[A-Za-z0-9]{59}",
    body: "alnum",
  },
  {
    label: "Google API key",
    envName: "GOOGLE_API_KEY",
    source: "(AIza)[0-9A-Za-z_-]{35}",
    body: "alnum",
  },
  {
    label: "Groq API key",
    envName: "GROQ_API_KEY",
    source: "(gsk_)[A-Za-z0-9]{52}",
    body: "alnum",
  },
  { label: "xAI API key", envName: "XAI_API_KEY", source: "(xai-)[A-Za-z0-9]{80}", body: "alnum" },
  {
    label: "Hugging Face token",
    envName: "HF_TOKEN",
    source: "(hf_)[A-Za-z]{34}",
    body: "letters",
  },
  {
    label: "Perplexity API key",
    envName: "PERPLEXITY_API_KEY",
    source: "(pplx-)[A-Za-z0-9]{48}",
    body: "alnum",
  },
  {
    label: "Replicate API token",
    envName: "REPLICATE_API_TOKEN",
    source: "(r8_)[A-Za-z0-9]{37}",
    body: "alnum",
  },
  {
    label: "Stripe secret key",
    envName: "STRIPE_SECRET_KEY",
    source: "((?:sk|rk)_(?:live|test)_)[A-Za-z0-9]{24,247}",
    body: "alnum",
  },
  { label: "npm token", envName: "NPM_TOKEN", source: "(npm_)[A-Za-z0-9]{36}", body: "alnum" },
  {
    label: "Linear API key",
    envName: "LINEAR_API_KEY",
    source: "(lin_api_)[A-Za-z0-9]{40}",
    body: "alnum",
  },
  {
    label: "SendGrid API key",
    envName: "SENDGRID_API_KEY",
    source: "(SG\\.)[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}",
    body: "alnum",
  },
  {
    label: "Slack token",
    envName: "SLACK_TOKEN",
    source: "(xox[bp]-)\\d{6,}-\\d{6,}(?:-\\d{6,})?-[A-Za-z0-9]{24,64}",
    body: null,
  },
  // Slack's app and refresh tokens are looked for in pushes only.
  {
    label: "Slack token",
    envName: null,
    source: "(xapp-)\\d-[A-Z0-9]{8,}-\\d{6,}-[a-f0-9]{32,}",
    body: null,
  },
  {
    label: "Slack token",
    envName: null,
    source: "(xoxe(?:\\.xox[bp])?-)\\d-[A-Za-z0-9-]{40,}",
    body: null,
  },
  // An access key ID is no secret alone, but it only turns up beside one.
  { label: "AWS access key", envName: null, source: "((?:AKIA|ASIA))[A-Z0-9]{16}", body: null },
  {
    // The header alone on its line, or followed by key data: code that only names the header is left.
    label: "Private key",
    envName: null,
    source:
      "(-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----)(?=\\s*$|(?:(?:\\\\r)?\\\\n|[ \\t]+)[A-Za-z0-9+/]{16})",
    body: null,
  },
];

// Cheap rejection for the many lines that hold no prefix at all.
const ANY_PREFIX =
  /sk-|sk_|rk_|gh[pousr]_|github_pat_|AIza|gsk_|xai-|hf_|pplx-|r8_|npm_|lin_api_|SG\.|xapp-|xox[bpe]|AKIA|ASIA|PRIVATE KEY/;

const SEARCHES = KEY_SHAPES.map((shape) => ({
  shape,
  // A token is not a match inside a longer one.
  pattern: new RegExp(
    shape.label === "Private key"
      ? shape.source
      : // An escaped newline or tab, as in JSON, also starts a token.
        `(?:(?<![A-Za-z0-9_-])|(?<=\\\\[nrt]))${shape.source}(?![A-Za-z0-9_-])`,
    "g",
  ),
}));

// Looser than paste detection: a missed key is worse here than one extra question. Placeholders
// repeat a few characters, and names have neither digits nor runs of capitals.
function plausible(shape: KeyShape, match: RegExpExecArray) {
  if (shape.label === "AWS access key") {
    return !match[0].endsWith("EXAMPLE") && new Set(match[0].slice(4)).size >= 5;
  }
  if (shape.body === null) return true;
  const body = match[2] ?? match[0].slice((match[1] ?? "").length);
  return new Set(body).size >= 10 && /\d|[A-Z]{2}/.test(body);
}

export interface SecretSpan {
  readonly label: string;
  readonly start: number;
  readonly end: number;
}

/** Every likely key in one line of text. The spans say where; the key itself is never copied out. */
export function findSecrets(line: string): ReadonlyArray<SecretSpan> {
  if (!ANY_PREFIX.test(line)) return [];
  const found: Array<SecretSpan> = [];
  for (const { shape, pattern } of SEARCHES) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(line); match !== null; match = pattern.exec(line)) {
      if (!plausible(shape, match)) continue;
      found.push({ label: shape.label, start: match.index, end: match.index + match[0].length });
    }
  }
  return found;
}
