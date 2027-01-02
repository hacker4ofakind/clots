import { parentPort } from "node:worker_threads";
import { lint, type LintScope } from "@clots/claritee";

parentPort?.postMessage({ ready: true });

/** Lints what the pool sends, in a thread of its own, so a source that makes the checker slow can never stall a Clot. */
parentPort?.on("message", (m: { id: number; source: string; scope: LintScope }) => {
  parentPort!.postMessage({ id: m.id, diagnostics: lint(m.source, m.scope) });
});
