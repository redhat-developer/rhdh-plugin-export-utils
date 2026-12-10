import { isRecord } from "../../misc-utils.ts";

/** Recursively sort object keys and drop `undefined` values. */
function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entryValue]) => entryValue !== undefined)
        .map(([key, entryValue]) => [key, sortValue(entryValue)])
        .toSorted(([a], [b]) => String(a).localeCompare(String(b))),
    );
  }
  return value;
}

/** Compact canonical serialization — key order and formatting become irrelevant. */
export function canonicalize(value: unknown): string {
  /* v8 ignore next -- defensive: call sites always pass JSON-serializable values */
  return JSON.stringify(sortValue(value)) ?? "null";
}

/** Pretty (two-space) rendering of the canonical form — for diff output. */
export function prettyCanonical(value: unknown): string {
  /* v8 ignore next -- defensive: call sites always pass JSON-serializable values */
  return JSON.stringify(sortValue(value), null, 2) ?? "null";
}
/** Read a LCS table cell — indices are in range by construction. */
function cell(table: Uint16Array, width: number, i: number, j: number): number {
  /* v8 ignore next -- defensive: indices are bounded by the loop ranges */
  return table[i * width + j] ?? 0;
}

/** LCS table in row-major order: entry `(i * width) + j` holds the LCS length. */
function lcsLengths(oldLines: readonly string[], newLines: readonly string[]): Uint16Array {
  const width = newLines.length + 1;
  const table = new Uint16Array((oldLines.length + 1) * width);
  for (let i = oldLines.length - 1; i >= 0; i--) {
    for (let j = newLines.length - 1; j >= 0; j--) {
      table[i * width + j] =
        oldLines[i] === newLines[j]
          ? cell(table, width, i + 1, j + 1) + 1
          : Math.max(cell(table, width, i + 1, j), cell(table, width, i, j + 1));
    }
  }
  return table;
}

/** Walk the LCS table, emitting `-old`, `+new`, and ` ` context lines in order. */
function followDiff(
  oldLines: readonly string[],
  newLines: readonly string[],
  table: Uint16Array,
): string[] {
  const width = newLines.length + 1;
  const diff: string[] = [];
  let i = 0;
  let j = 0;
  while (i < oldLines.length && j < newLines.length) {
    if (oldLines[i] === newLines[j]) {
      diff.push(` ${oldLines[i]}`);
      i++;
      j++;
    } else if (cell(table, width, i + 1, j) >= cell(table, width, i, j + 1)) {
      diff.push(`-${oldLines[i]}`);
      i++;
    } else {
      diff.push(`+${newLines[j]}`);
      j++;
    }
  }
  while (i < oldLines.length) {
    diff.push(`-${oldLines[i]}`);
    i++;
  }
  while (j < newLines.length) {
    diff.push(`+${newLines[j]}`);
    j++;
  }
  return diff;
}

/**
 * LCS-based line diff. Emits `-old`, `+new`, and ` ` (space) context lines in
 * order, covering every input line — a unified diff with unlimited context.
 */
export function lineDiff(oldLines: readonly string[], newLines: readonly string[]): string[] {
  return followDiff(oldLines, newLines, lcsLengths(oldLines, newLines));
}
