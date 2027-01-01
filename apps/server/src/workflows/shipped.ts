// Dum-E's own workflow files, written into the workflows folder so nobody copies them by hand. What
// the user changed stays: the files import each other, so then none of them is written.
// oxlint-disable effecttsgo/node-builtin-import -- a few small files, read and written once.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

declare const __DUME_WORKFLOW_FILES__: Record<string, string> | undefined;

/** What was last written here, by path. */
const RECORD = ".shipped.json";

/** The 1.1.0 files, which were copied in by hand and so have no record. */
const RELEASED: Readonly<Record<string, string>> = {
  "overnight.ts": "8280849efe715b7024e8e6da7f7e78149a98063f047d19abf2aab5701da8ea00",
  "overnight/combine.ts": "580ba28750e1cdf53263da8555feb86a0e85a1868e0aec9150e76bc6a356a9b1",
  "overnight/git.ts": "e8d7724eac10c2a5d0aae8b68f3b6ed74760a99f2e9aa8760c97267019de05e0",
  "overnight/ideas.ts": "5826854216e486e46dd461409a4320380c450535ff51120a22051b0d86450783",
  "overnight/prompts.ts": "2c1701967f1bed788e0f6fab3f3b33a08acc65985e48eddb5a2344bfb31942fc",
  "overnight/protected.ts": "35dfd8d9d0c283469f617d8e5bd3ef668f7276a35296d9d2866573484d0439b9",
  "overnight/run.ts": "657b66667d70d9ad26265eae01afd3aa482799b298db0bbc90e4bead678e6f5f",
  "overnight/settings.ts": "87c5be92cf7e86ba4739e4b2a14494f5f110b776f09471bb0179340180f2c5c6",
  "rule.ts": "53c594f3b21aa1e2bdf57e797a4cf44f9a85b9d2a4f14675b85a61ad1d4383d5",
  "tasks.ts": "186fa93f4a471877c5c7b81d40bd5e5a52847f9584fde1be99f1fbdfe5f43db4",
};

/** The files by their path in the workflows folder, embedded by `vp pack`. */
export function shippedFiles(): Readonly<Record<string, string>> {
  if (typeof __DUME_WORKFLOW_FILES__ !== "undefined") return __DUME_WORKFLOW_FILES__;
  const source = NodeURL.fileURLToPath(new URL("../../../../workflows/", import.meta.url));
  return Object.fromEntries(
    NodeFS.globSync("**/*.ts", { cwd: source })
      .filter((file) => !file.endsWith(".d.ts"))
      .map((file) => [
        file.replaceAll("\\", "/"),
        NodeFS.readFileSync(NodePath.join(source, file), "utf8"),
      ]),
  );
}

export const digest = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

const recorded = (directory: string): Record<string, string> => {
  try {
    return JSON.parse(NodeFS.readFileSync(NodePath.join(directory, RECORD), "utf8"));
  } catch {
    return {};
  }
};

/** Whether `file` or a folder on the way to it is a link, which a developer may have made. */
const linked = (directory: string, file: string) => {
  const parts = file.split("/");
  return parts.some((_, index) =>
    NodeFS.lstatSync(NodePath.join(directory, ...parts.slice(0, index + 1)), {
      throwIfNoEntry: false,
    })?.isSymbolicLink(),
  );
};

/**
 * Writes the files that are missing or still as Dum-E left them. Gives the ones that stopped it:
 * files that are someone's own, which then stay as they are along with the rest.
 */
export function installShipped(
  directory: string,
  files: Readonly<Record<string, string>> = shippedFiles(),
  released: Readonly<Record<string, string>> = RELEASED,
): ReadonlyArray<string> {
  const record = recorded(directory);
  const stale: Array<string> = [];
  const own: Array<string> = [];
  for (const [file, text] of Object.entries(files)) {
    if (linked(directory, file)) {
      own.push(file);
      continue;
    }
    const path = NodePath.join(directory, file);
    const now = NodeFS.existsSync(path) ? digest(NodeFS.readFileSync(path, "utf8")) : undefined;
    if (now === digest(text)) continue;
    if (now !== undefined && now !== record[file] && now !== released[file]) own.push(file);
    else stale.push(file);
  }
  if (own.length > 0) return own;
  if (stale.length === 0) return own;
  for (const file of stale) {
    const path = NodePath.join(directory, file);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, files[file]!);
  }
  const written = Object.fromEntries(
    Object.entries(files).map(([file, text]) => [file, digest(text)]),
  );
  NodeFS.writeFileSync(NodePath.join(directory, RECORD), JSON.stringify(written));
  return own;
}
