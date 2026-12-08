import { createHash } from "node:crypto";
import { filePaths, hasComputedFilePath, imagePaths, parse, type Diagnostic, type LintScope } from "@clots/claritee";
import { findFences } from "@clots/claritee";
import type { LintFn } from "./lint-pool.js";

/** One ```claritee fence of a text, checked. */
export interface CheckedBlock {
  index: number;
  source: string;
  errors: Diagnostic[];
  warnings: Diagnostic[];
  /** The files it names, written out. */
  filePaths: string[];
  /** The pictures it names by a path in the container, written out (a Clapboard's own `assets/` excluded). */
  imagePaths: string[];
}

export type Checker = (text: string) => Promise<CheckedBlock[]>;

/**
 * Checks every ```claritee fence of a text: its syntax and rules (`lint`, with the base catalog), a fence that never closed, and
 * a `File` whose path is computed. Results are kept by source, so the same widget seen twice (when it is posted, and again when
 * its turn ends) is checked once.
 */
export function createChecker(lint: LintFn, scope: LintScope = "inline", capacity = 200): Checker {
  const cache = new Map<string, { errors: Diagnostic[]; warnings: Diagnostic[]; filePaths: string[]; imagePaths: string[] }>();
  return async (text) => {
    const out: CheckedBlock[] = [];
    for (const fence of findFences(text)) {
      if (!fence.closed) {
        out.push({ index: fence.index, source: fence.source, errors: [{ severity: "error", rule: "unclosed-fence", line: 1, column: 1, message: "This block never closes: end it with a line of three backticks." }], warnings: [], filePaths: [], imagePaths: [] });
        continue;
      }
      const key = createHash("sha1").update(`${scope}\0${fence.source}`).digest("hex");
      let hit = cache.get(key);
      if (!hit) {
        const diagnostics = await lint(fence.source, scope);
        // Parsed here only once the worker has found nothing wrong, so a source that was hard to check is never parsed in this thread.
        const ast = diagnostics.some((d) => d.severity === "error") ? undefined : parse(fence.source).ast;
        hit = {
          errors: diagnostics.filter((d) => d.severity === "error"),
          warnings: diagnostics.filter((d) => d.severity === "warning"),
          filePaths: ast && !hasComputedFilePath(ast) ? filePaths(ast) : [],
          imagePaths: ast ? imagePaths(ast) : [],
        };
        if (cache.size >= capacity) cache.delete(cache.keys().next().value!);
        cache.set(key, hit);
      }
      out.push({ index: fence.index, source: fence.source, ...hit });
    }
    return out;
  };
}
