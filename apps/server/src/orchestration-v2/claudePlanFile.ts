// oxlint-disable effecttsgo/node-builtin-import -- a few local file facts, read while Claude waits.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** The real path of a folder, or of its parent when it does not exist yet. */
function realFolder(path: string): string | undefined {
  try {
    return NodeFS.realpathSync.native(path);
  } catch {
    try {
      // A link to nothing is still a link.
      if (NodeFS.lstatSync(path, { throwIfNoEntry: false }) !== undefined) return undefined;
      return NodePath.join(
        NodeFS.realpathSync.native(NodePath.dirname(path)),
        NodePath.basename(path),
      );
    } catch {
      return undefined;
    }
  }
}

/**
 * Whether Claude keeps its plan here: a Markdown file right in its `plans` folder, which no link
 * leads out of. Claude writes one while it plans.
 */
export function isClaudePlanFile(path: string, claudeConfigDir: string): boolean {
  if (!NodePath.isAbsolute(path) || NodePath.normalize(path) !== path) return false;
  const plans = NodePath.dirname(path);
  if (NodePath.extname(path) !== ".md" || NodePath.basename(plans) !== "plans") return false;
  const config = realFolder(claudeConfigDir);
  if (config === undefined || realFolder(plans) !== NodePath.join(config, "plans")) return false;
  try {
    const file = NodeFS.lstatSync(path, { throwIfNoEntry: false });
    return file === undefined || (file.isFile() && file.nlink === 1);
  } catch {
    return false;
  }
}
