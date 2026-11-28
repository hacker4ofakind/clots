/** A ```claritee fence in a Markdown text. */
export interface Fence {
  /** Which ```claritee fence this is, counting from 0 (a ```claritee-source fence, and fences of any other language, do not count). */
  index: number;
  /** The fence as written, backticks included, from its first character to its last (or to the end of the text when it never closes). */
  start: number;
  end: number;
  /** What is between the fences. */
  source: string;
  /** The line of the text the source begins on, counting from 1. */
  startLine: number;
  /** False when the text ended with the fence still open. */
  closed: boolean;
}

const OPEN = /^( {0,3})(`{3,}|~{3,})[ \t]*([^\s`]*)[^`]*$/;

/**
 * The ```claritee fences of a text, found the way Markdown finds fences: an opening of three or more backticks (or tildes)
 * with the language `claritee` and no more than three spaces before it, closed by a line of at least as many of the same
 * character. A fence of another language that holds ```claritee in its text is not one, and neither is ```claritee-source.
 */
export function findFences(text: string): Fence[] {
  const lines = text.split("\n");
  const out: Fence[] = [];
  let offset = 0;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const m = OPEN.exec(line.replace(/\r$/, ""));
    if (!m) {
      offset += line.length + 1;
      i += 1;
      continue;
    }
    const marker = m[2];
    const lang = m[3];
    const closing = new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}[ \\t]*$`);
    const start = offset;
    let j = i + 1;
    let body = "";
    let end = text.length;
    let closed = false;
    let position = offset + line.length + 1;
    const bodyStart = position;
    for (; j < lines.length; j += 1) {
      if (closing.test(lines[j].replace(/\r$/, ""))) {
        closed = true;
        end = position + lines[j].length;
        body = text.slice(bodyStart, Math.max(bodyStart, position - 1));
        j += 1;
        break;
      }
      position += lines[j].length + 1;
    }
    if (!closed) body = text.slice(Math.min(bodyStart, text.length));
    if (lang === "claritee") out.push({ index: out.length, start, end, source: body.replace(/\r\n/g, "\n"), startLine: i + 2, closed });
    offset = closed ? end + 1 : text.length;
    i = closed ? j : lines.length;
  }
  return out;
}

/** The text with the fence at `fence` replaced by `replacement` (a whole fence, backticks included). */
export function replaceFence(text: string, fence: Fence, replacement: string): string {
  return text.slice(0, fence.start) + replacement + text.slice(fence.end);
}

/** The text of the fence itself, as written. */
export function fenceText(text: string, fence: Fence): string {
  return text.slice(fence.start, fence.end);
}

/** The text with every ```claritee fence turned into ```claritee-source, so a report's widgets are shown as code. */
export function demoteFences(text: string): string {
  const fences = findFences(text);
  let out = text;
  for (const f of [...fences].reverse()) {
    const raw = out.slice(f.start, f.end);
    out = out.slice(0, f.start) + raw.replace(/^( {0,3})(`{3,}|~{3,})([ \t]*)claritee/, "$1$2$3claritee-source") + out.slice(f.end);
  }
  return out;
}

/** What the main session is told when a worker's report held a widget. */
export const WORKER_WIDGET_LINE = "[The report held a widget, shown above as source: widgets are for the user, and workers have no way to show one. Write your own for the user if one helps.]";
