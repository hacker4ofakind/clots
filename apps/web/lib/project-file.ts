import { drawUnseen, hasUnseen, type ProjectFile } from "@clots/ui-api-schemas";

/**
 * One file of a project change in words and lines. Whatever differs is said, also what no line of a diff can show: a file
 * that is empty and one that is not there, a line ending, a last newline, a space at the end of a line.
 */
export interface FileChange {
  /** "New file", "Removed", "Moved here". */
  label: string;
  /** What it was called, or is from now on, for a file that moves. */
  other?: { label: string; path: string };
  /** Sentences for what the lines below do not show, or do not make plain. */
  facts: string[];
  before: string;
  after: string;
  /** A link's target is a path, not words. */
  code: boolean;
}

const endings = (text: string): "CRLF" | "LF" | "mixed" | undefined => {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/\n/g) ?? []).length;
  return lf === 0 ? undefined : crlf === lf ? "CRLF" : crlf === 0 ? "LF" : "mixed";
};
const ENDING = { CRLF: "Windows (CRLF)", LF: "Unix (LF)", mixed: "mixed" } as const;
const linesOf = (text: string) => text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
const flat = (line: string) => line.replace(/\s+/g, " ").trim();
const numbered = (lines: number[]) => `${lines.length === 1 ? "line" : "lines"} ${lines.slice(0, 8).join(", ")}${lines.length > 8 ? " and more" : ""}`;
const crlfLines = (text: string) => text.split("\n").slice(0, -1).flatMap((line, i) => (line.endsWith("\r") ? [i + 1] : []));
/** Every one of them, runs shortened: two different lists never read the same. */
const spans = (lines: number[]) => {
  const runs: [number, number][] = [];
  for (const n of lines) {
    if (runs.at(-1)?.[1] === n - 1) runs.at(-1)![1] = n;
    else runs.push([n, n]);
  }
  return lines.length === 0 ? "no line" : `${lines.length === 1 ? "line" : "lines"} ${runs.map(([a, b]) => (a === b ? a : `${a}-${b}`)).join(", ")}`;
};

/** What a file holds itself that would read as a mark of the card: a dot or an arrow at a line's end, or a bracket of a number. */
const LITERAL = /[·→](?=[ \t·→]*$)|⟦/;

/** A line with the spaces and tabs at its end drawn, where the other side has no such line. What it holds that looks like a mark goes by number. */
const drawn = (lines: string[], other: Set<string>) =>
  lines
    .map((line) =>
      line.replace(/⟦/g, "⟦U+27E6⟧").replace(/[ \t·→]+$/, (end) => end.replace(/[ \t·→]/g, (c) => (c === "·" ? "⟦U+00B7⟧" : c === "→" ? "⟦U+2192⟧" : other.has(line) ? c : c === " " ? "·" : "→"))),
    )
    .map(drawUnseen)
    .join("\n");

export function describeFile(f: ProjectFile): FileChange {
  const link = f.beforeMode === "120000" || f.afterMode === "120000";
  const label = f.movedFrom !== undefined ? "Moved here" : f.movedTo !== undefined ? "Moved away" : f.before === null ? (link ? "New link" : "New file") : f.after === null ? (link ? "Link removed" : "Removed") : "Changed";
  const other = f.movedFrom !== undefined ? { label: "from", path: f.movedFrom } : f.movedTo !== undefined ? { label: "to", path: f.movedTo } : undefined;
  const facts: string[] = [];
  if (f.before === null) facts.push(link ? `There is nothing at this path now. It becomes a link to the path below.` : f.after === "" ? "There is no such file now. The new one is empty." : "There is no such file now.");
  if (f.after === null) facts.push(link ? "The link goes. What it leads to stays." : f.before === "" ? "The file is empty, and it goes." : "The whole file goes.");
  if (f.beforeMode !== null && f.afterMode !== null && f.beforeMode !== f.afterMode) facts.push(f.afterMode === "120000" ? "An ordinary file becomes a link." : "A link becomes an ordinary file.");
  if (f.before !== null && f.after !== null) {
    if (f.after === "" && f.before !== "") facts.push("The file stays, and is empty.");
    if (f.before === "" && f.after !== "") facts.push("The file is there now, and is empty.");
    const [was, is] = [endings(f.before), endings(f.after)];
    if (was !== undefined && is !== undefined && was !== is) facts.push(`The line endings change from ${ENDING[was]} to ${ENDING[is]}${was === "mixed" || is === "mixed" ? "" : ", on every line"}.`);
  }
  // Where a file mixes them, no sentence about the whole says which line has which.
  if ([f.before, f.after].some((text) => text !== null && endings(text) === "mixed")) {
    const [was, is] = [crlfLines(f.before ?? ""), crlfLines(f.after ?? "")];
    // A last line with no newline has neither ending.
    if (f.before === null || f.after === null) facts.push(`It mixes line endings: Windows (CRLF) on ${spans(f.before === null ? is : was)}, Unix (LF) on the other lines that have one.`);
    else if (was.join() !== is.join()) facts.push(`Windows (CRLF) line endings were on ${spans(was)}, and are on ${spans(is)} now.`);
  }
  if (!link && f.after !== null && f.after !== "") {
    const [had, has] = [f.before === null || f.before === "" ? undefined : f.before.endsWith("\n"), f.after.endsWith("\n")];
    if (had === true && !has) facts.push("The newline at the end of the file goes.");
    else if (had === false && has) facts.push("A newline is added at the end of the file.");
    else if (had === undefined && !has) facts.push("It does not end with a newline.");
  }
  const unseen = linesOf(f.after ?? f.before ?? "").flatMap((line, i) => (hasUnseen(line) ? [i + 1] : []));
  if (unseen.length > 0) facts.push(`It holds characters that cannot be seen on ${numbered(unseen)}. They are drawn by their number, such as ⟦U+200B⟧.`);
  if ([f.before, f.after].some((text) => text !== null && linesOf(text).some((line) => LITERAL.test(line)))) facts.push("What the file itself has that looks like a mark used here is drawn by its number: a ⟦, or a dot or arrow at a line's end.");
  if (f.before !== null && f.after !== null) {
    const [a, b] = [linesOf(f.before), linesOf(f.after)];
    const [old, next] = [new Set(a), new Set(b)];
    const loose = new Set(a.filter((line) => !next.has(line)).map(flat));
    // The lines of the new text that say the same with other spaces: easily missed, so they are named.
    const spaced = b.flatMap((line, i) => (!old.has(line) && loose.has(flat(line)) ? [{ n: i + 1, line }] : []));
    const ended = spaced.filter(({ line }) => a.some((was) => was.trimEnd() === line.trimEnd()));
    const inner = spaced.filter((s) => !ended.includes(s));
    if (ended.length > 0) facts.push(`Only the spaces at the end change on ${numbered(ended.map((s) => s.n))}. They are drawn as dots, tabs as arrows.`);
    if (inner.length > 0) facts.push(`Only the spacing changes on ${numbered(inner.map((s) => s.n))}.`);
    return { label, ...(other ? { other } : {}), facts, before: drawn(a, next), after: drawn(b, old), code: link };
  }
  const only = f.before ?? f.after ?? "";
  const shown = drawn(linesOf(only), new Set());
  return { label, ...(other ? { other } : {}), facts, before: f.before === null ? "" : shown, after: f.after === null ? "" : shown, code: link };
}

/** The files of a change, a move as the one file it is: where it was, where it goes, and only what differs in it. */
export function describeFiles(files: ProjectFile[]): (FileChange & { path: string })[] {
  return files.flatMap((f) => {
    if (f.movedTo !== undefined && files.some((other) => other.movedFrom === f.path)) return [];
    const source = f.movedFrom === undefined ? undefined : files.find((other) => other.path === f.movedFrom);
    if (!source) return [{ path: f.path, ...describeFile(f) }];
    const change = describeFile({ op: "edit", path: f.path, beforeMode: source.beforeMode, afterMode: f.afterMode, before: source.before, after: f.after });
    return [{ path: f.path, ...change, label: "Moved", other: { label: "from", path: source.path }, facts: source.before === f.after ? ["Its text is unchanged."] : change.facts }];
  });
}
