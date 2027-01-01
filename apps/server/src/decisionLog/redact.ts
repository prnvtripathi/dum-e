import { findSecrets } from "@dume/shared/secretPatterns";
import * as NodeUtil from "node:util";

const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const PRIVATE_KEY_END = /-----END (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----/;

/**
 * Line breaks as `\n`, without terminal escapes or control characters, so that none can split a
 * key past a secret check.
 */
export const normalizeText = (text: string) =>
  NodeUtil.stripVTControlCharacters(text)
    .replace(/\r\n?|\u2028|\u2029/g, "\n")
    .replace(CONTROL_CHARACTERS, "");

/**
 * The text with every likely key replaced by `[removed: kind]`. A private key goes with its body,
 * up to its END line or the end of the text.
 */
export function removeSecrets(text: string): string {
  const lines = normalizeText(text).split("\n");
  const kept: Array<string> = [];
  let inPrivateKey = false;
  for (let line of lines) {
    if (inPrivateKey) {
      const end = PRIVATE_KEY_END.exec(line);
      if (end === null) continue;
      inPrivateKey = false;
      line = line.slice(end.index + end[0].length);
      if (line.trim() === "") continue;
    }
    let out = "";
    let from = 0;
    for (const span of findSecrets(line).toSorted((a, b) => a.start - b.start)) {
      if (span.end <= from) continue;
      if (span.start >= from) out += `${line.slice(from, span.start)}[removed: ${span.label}]`;
      from = span.end;
      if (span.label !== "Private key") continue;
      const end = PRIVATE_KEY_END.exec(line.slice(span.end));
      inPrivateKey = end === null;
      from = end === null ? line.length : span.end + end.index + end[0].length;
    }
    kept.push(out + line.slice(from));
  }
  return kept.join("\n");
}

/** Cuts to `max` characters. Call it only on text whose secrets are already gone. */
export function shorten(text: string, max: number) {
  if (text.length <= max) return { text, shortened: false };
  return { text: text.slice(0, max).replace(/[\ud800-\udbff]$/, ""), shortened: true };
}
