/**
 * What a patch in OpenCode's format does to which files. It has to read the format exactly as `packages/util/src/patch.ts` of OpenCode
 * 2.7.0 does: the lock judges the files named here, and docker/clot-tools.mjs applies the same parsed patch.
 */
export interface Chunk {
  oldLines: string[];
  newLines: string[];
  changeContext?: string;
  endOfFile?: boolean;
}
export type Hunk = { type: "add"; path: string; contents: string } | { type: "delete"; path: string } | { type: "update"; path: string; movePath?: string; chunks: Chunk[] };

const isBoundary = (line: string) => line === "*** End Patch" || ["*** Add File: ", "*** Delete File: ", "*** Update File: "].some((header) => line.startsWith(header));
const stripHeredoc = (input: string) => input.match(/^(?:cat\s+)?<<(['"]?)(\w+)\1\s*\n([\s\S]*?)\n\2\s*$/)?.[3] ?? input;

/** The patch's hunks; throws with what is wrong with it. */
export function parsePatch(text: string): Hunk[] {
  const lines = stripHeredoc(text.trim())
    .split("\n")
    .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  const invalid = (index: number, reason?: string): Error =>
    new Error(
      reason
        ? `Invalid hunk at line ${index + 1}: ${reason}`
        : `Invalid hunk at line ${index + 1}: '${lines[index]?.trim() ?? ""}' is not a valid hunk header. Valid hunk headers: '*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'`,
    );
  if (lines[0]?.trim() !== "*** Begin Patch") throw new Error("The first line of the patch must be '*** Begin Patch'");
  const end = lines.length - 1;
  if (end < 1 || lines[end]!.trim() !== "*** End Patch") throw new Error("The last line of the patch must be '*** End Patch'");
  const hunks: Hunk[] = [];
  let index = 1;
  const pathOf = (header: string, prefix: string) => {
    const path = header.slice(prefix.length).trim();
    if (path === "") throw invalid(index, "it names no file");
    return path;
  };
  while (index < end) {
    const header = lines[index]!.trim();
    if (index === 1 && header.startsWith("*** Environment ID:") && header.slice("*** Environment ID:".length).trim()) {
      index++;
    } else if (header.startsWith("*** Add File: ")) {
      const path = pathOf(header, "*** Add File: ");
      let contents = "";
      for (index++; index < end && !isBoundary(lines[index]!.trim()); index++) {
        if (!lines[index]!.startsWith("+")) throw invalid(index, `Invalid Add File line for '${path}': expected a line starting with '+', got '${lines[index]!.trim()}'`);
        contents += `${lines[index]!.slice(1)}\n`;
      }
      hunks.push({ type: "add", path, contents });
    } else if (header.startsWith("*** Delete File: ")) {
      const path = pathOf(header, "*** Delete File: ");
      const next = lines[index + 1]!.trim();
      if (index + 1 < end && !isBoundary(next)) throw invalid(index + 1, next.startsWith("*** ") ? undefined : `Unexpected line after Delete File '${path}': '${next}'. Delete hunks do not contain body lines`);
      hunks.push({ type: "delete", path });
      index++;
    } else if (header.startsWith("*** Update File: ")) {
      const path = pathOf(header, "*** Update File: ");
      const at = index;
      index++;
      while (lines[index]?.trimEnd() === "*** End of File") index++;
      const move = lines[index]?.trimEnd();
      let movePath: string | undefined;
      if (move === "*** Move to:" || move?.startsWith("*** Move to: ")) {
        movePath = move.slice("*** Move to: ".length).trim();
        if (!movePath) throw invalid(index, `Move destination for '${path}' must not be empty`);
        index++;
      }
      const chunks: Chunk[] = [];
      const empty = (chunk: Chunk | undefined) => chunk !== undefined && chunk.oldLines.length === 0 && chunk.newLines.length === 0;
      const unexpected = (line: string) => `Unexpected line found in update hunk: '${line}'. Every line should start with ' ' (context line), '+' (added line), or '-' (removed line)`;
      let afterEnd = false;
      for (; index < end; index++) {
        const line = lines[index]!;
        const trimmed = line.trimEnd();
        const marker = trimmed === "@@" || trimmed.startsWith("@@ ");
        if (afterEnd) {
          if (trimmed === "") continue;
          if (isBoundary(trimmed)) break;
          if (!marker) throw invalid(index, `Expected update hunk to start with a @@ context marker, got: '${line}'`);
          afterEnd = false;
        }
        const last = chunks.at(-1);
        if (trimmed === "*** End of File") {
          if (empty(last)) throw invalid(index, "Update hunk does not contain any lines");
          if (last) {
            last.endOfFile = true;
            afterEnd = true;
          }
          continue;
        }
        if (isBoundary(trimmed)) break;
        if (marker) {
          if (empty(last)) throw invalid(index, unexpected(line));
          chunks.push({ oldLines: [], newLines: [], ...(trimmed === "@@" ? {} : { changeContext: trimmed.slice(3) }) });
          continue;
        }
        const chunk = last ?? (chunks.push({ oldLines: [], newLines: [] }), chunks[0]!);
        if (line === "" || line.startsWith(" ")) {
          chunk.oldLines.push(line.slice(1));
          chunk.newLines.push(line.slice(1));
        } else if (line.startsWith("-")) chunk.oldLines.push(line.slice(1));
        else if (line.startsWith("+")) chunk.newLines.push(line.slice(1));
        else throw invalid(index, empty(chunk) ? unexpected(line) : `Expected update hunk to start with a @@ context marker, got: '${line}'`);
      }
      if (chunks.length === 0) throw invalid(at, `Update file hunk for path '${path}' is empty`);
      if (empty(chunks.at(-1))) throw invalid(index, "Update hunk does not contain any lines");
      hunks.push({ type: "update", path, ...(movePath === undefined ? {} : { movePath }), chunks });
    } else throw invalid(index);
  }
  if (hunks.length === 0) throw new Error("patch rejected: empty patch");
  return hunks;
}
