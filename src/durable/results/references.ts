// Whether a result directory is still referenced by any context, fork or pending delivery of the space.
import { join, resolve, sep } from "node:path";
import { ReferenceText } from "../../core/reference-text.ts";
import { resultsRoot } from "./files.ts";

/** Windows volumes usually compare names without case; folding there only adds matches, so it keeps more. */
const fold = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;

/** Conservative matching: references may occur in message text, tool details or attachment originals.
 * Build once per maintenance pass of a space; every member, queued item and receipt reuses it. */
export function resultReferences(values: readonly unknown[]): ReferenceText {
  return new ReferenceText(() => fold(values.map(value => JSON.stringify(value)).join("\n").replaceAll("\\\\", "\\").replaceAll("/", sep)), sep);
}

/** Same answer as searching the whole reference text for each result path under `baseDir`. */
export function referencedResults(
  baseDir: string,
  registered: readonly string[],
  references: ReferenceText,
): Set<string> {
  const root = resolve(resultsRoot(baseDir));
  const prefix = fold(root + sep);
  return new Set(registered.filter(name => references.includes(fold(join(root, name)), prefix)));
}
