import { describe, expect, it } from "vite-plus/test";

import { findSecrets } from "./secretPatterns.ts";

// Built at run time: a key written out here would stop this repository's own push.
const run = (length: number, seed = "aB3dEF5gH7jK9mN1pQ2rS4tU6vW8xY0zA") =>
  seed.repeat(12).slice(0, length);
const githubToken = `ghp_${run(36)}`;
const header = `-----BEGIN PRIVATE KEY-----`;

describe("findSecrets", () => {
  it.each([
    ["a token", `const t = "${githubToken}";`, "GitHub token"],
    ["a token after an escaped newline", `{"env":"A=1\\n${githubToken}"}`, "GitHub token"],
    [
      "a Slack app token",
      `xapp-1-A${run(10, "0B2C4D6E8F")}-${run(13, "1234567890")}-${run(64, "0a1b2c3d4e5f")}`,
      "Slack token",
    ],
    ["a Slack refresh token", `xoxe-1-${run(146)}`, "Slack token"],
    ["a rotating Slack token", `xoxe.xoxp-1-${run(160)}`, "Slack token"],
    ["an AWS access key", `AKIA${run(16, "Q7RTZ2MKPW")}`, "AWS access key"],
    ["a private key header", `  ${header}  `, "Private key"],
    ["a private key escaped onto one line", `"${header}\\n${run(40)}\\n"`, "Private key"],
    [
      "a private key on one line with spaces",
      `KEY="${header} ${run(40)} ${run(40)}"`,
      "Private key",
    ],
  ])("finds %s", (_name, line, label) => {
    expect(findSecrets(line).map((found) => found.label)).toEqual([label]);
  });

  it.each([
    ["a repeated placeholder", `ghp_${"x".repeat(36)}`],
    ["an AWS placeholder", `AKIA${"X".repeat(16)}`],
    ["the AWS documentation key", `AKIAIOSFODNN7EXAMPLE`],
    ["a token inside a longer word", `x${githubToken}`],
    ["code that only names the header", `const header = "${header}";`],
  ])("leaves %s", (_name, line) => {
    expect(findSecrets(line)).toEqual([]);
  });
});
