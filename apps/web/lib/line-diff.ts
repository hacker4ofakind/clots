export interface DiffLine {
  kind: "same" | "removed" | "added";
  text: string;
}

/** Past this many line pairs the table below is not built: the whole old text is shown as removed and the whole new text as added. */
const MAX_CELLS = 4_000_000;

/**
 * A line diff of two texts: the lines both share stay as they are, the rest are removed (only in `before`) or added (only in `after`).
 * Longest common subsequence, with a removal listed before the addition that replaces it. Line endings do not count as a difference.
 */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);

  // The lines both ends share need no table.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const head = a.slice(0, start).map((text): DiffLine => ({ kind: "same", text }));
  const tail = a.slice(endA).map((text): DiffLine => ({ kind: "same", text }));
  const x = a.slice(start, endA);
  const y = b.slice(start, endB);
  return [...head, ...middle(x, y), ...tail];
}

function middle(x: string[], y: string[]): DiffLine[] {
  const removed = (lines: string[]) => lines.map((text): DiffLine => ({ kind: "removed", text }));
  const added = (lines: string[]) => lines.map((text): DiffLine => ({ kind: "added", text }));
  if (x.length === 0 || y.length === 0 || (x.length + 1) * (y.length + 1) > MAX_CELLS) return [...removed(x), ...added(y)];

  // lcs[i][j]: the length of the longest common run of x[i..] and y[j..].
  const width = y.length + 1;
  const lcs = new Uint32Array((x.length + 1) * width);
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) {
      lcs[i * width + j] = x[i] === y[j] ? lcs[(i + 1) * width + j + 1]! + 1 : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) {
      out.push({ kind: "same", text: x[i]! });
      i++;
      j++;
    } else if (lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!) {
      out.push({ kind: "removed", text: x[i]! });
      i++;
    } else {
      out.push({ kind: "added", text: y[j]! });
      j++;
    }
  }
  return [...out, ...removed(x.slice(i)), ...added(y.slice(j))];
}

/** Where the first run of changed lines starts (the one nearest the top), or -1 when the texts match. */
export function firstChange(lines: DiffLine[]): number {
  return lines.findIndex((line) => line.kind !== "same");
}
