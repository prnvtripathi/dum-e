// The notes in a project's ideas folder: `.md` files straight inside it, read and never changed.
// oxlint-disable effecttsgo/node-builtin-import -- plain Node: a workflow file may import nothing from Dum-E.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** The names, in order. No links, dot-files or folders. */
export const ideaNames = (folder: string) =>
  NodeFS.readdirSync(folder, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() && !entry.name.startsWith(".") && entry.name.toLowerCase().endsWith(".md"),
    )
    .map((entry) => entry.name)
    .sort();

/**
 * The file's text, or "too long" when it holds more than `bytes`. The opened file is what is
 * checked, so a link or pipe swapped in after the listing is not followed, and nothing past the
 * limit is read.
 */
export function readIdea(folder: string, name: string, bytes: number) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
  const file = NodeFS.openSync(NodePath.join(folder, name), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    if (!NodeFS.fstatSync(file).isFile()) throw new Error("It is not a file.");
    const held = Buffer.alloc(bytes + 1);
    let length = 0;
    for (;;) {
      const read = NodeFS.readSync(file, held, length, held.length - length, null);
      length += read;
      if (read === 0 || length === held.length) break;
    }
    return length > bytes ? ("too long" as const) : { text: held.toString("utf8", 0, length) };
  } finally {
    NodeFS.closeSync(file);
  }
}
