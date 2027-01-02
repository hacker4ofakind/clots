import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { lint, type Diagnostic, type LintScope } from "@clots/claritee";

export type LintFn = (source: string, scope: LintScope) => Promise<Diagnostic[]>;

/** The checker, called in this thread. For tests, where nothing is hostile. */
export const inlineLint: LintFn = async (source, scope) => lint(source, scope);

export const LINT_TIMEOUT_MS = 500;
/** How long a new thread may take to start, which a busy machine makes slow and no source is to blame for. */
const START_TIMEOUT_MS = 15_000;

const timedOut = (): Diagnostic[] => [{ severity: "error", rule: "lint-timeout", line: 1, column: 1, message: "Checking this took too long (more than half a second): it is too big or too tangled. Make it smaller and simpler." }];

/**
 * Runs the checker in a worker thread, one source at a time, each with half a second from when the thread is up. One that takes longer has the thread
 * stopped and replaced, and is answered with an error the Clot can act on; the sources waiting behind it are not lost.
 */
export class LintPool {
  private worker: Worker | undefined;
  private ready = false;
  private queue: { id: number; source: string; scope: LintScope; resolve: (d: Diagnostic[]) => void }[] = [];
  private current: { id: number; resolve: (d: Diagnostic[]) => void; timer: NodeJS.Timeout } | undefined;
  private nextId = 1;
  private closed = false;

  constructor(
    private o: { timeoutMs?: number; entry?: string } = {},
  ) {}

  readonly lint: LintFn = (source, scope) =>
    new Promise((resolve) => {
      if (this.closed) return resolve(lint(source, scope));
      this.queue.push({ id: this.nextId++, source, scope, resolve });
      this.pump();
    });

  private spawn(): Worker {
    const worker = new Worker(this.o.entry ?? fileURLToPath(new URL("./lint-worker.ts", import.meta.url)));
    worker.on("message", (m: { ready: true } | { id: number; diagnostics: Diagnostic[] }) => {
      if ("ready" in m) {
        if (this.worker !== worker) return;
        this.ready = true;
        if (this.current) {
          clearTimeout(this.current.timer);
          this.current.timer = this.limit();
        }
        return;
      }
      if (this.current?.id !== m.id) return;
      clearTimeout(this.current.timer);
      const { resolve } = this.current;
      this.current = undefined;
      resolve(m.diagnostics);
      this.pump();
    });
    // A thread that dies on its own answers what it was asked with the timeout error, and the next source gets a new one.
    worker.on("error", () => this.replace());
    worker.on("exit", () => {
      if (this.worker === worker) this.replace();
    });
    worker.unref();
    return worker;
  }

  private replace(): void {
    const dead = this.worker;
    this.worker = undefined;
    this.ready = false;
    void dead?.terminate().catch(() => undefined);
    if (this.current) {
      clearTimeout(this.current.timer);
      const { resolve } = this.current;
      this.current = undefined;
      resolve(timedOut());
    }
    this.pump();
  }

  private limit = (): NodeJS.Timeout => setTimeout(() => this.replace(), this.ready ? (this.o.timeoutMs ?? LINT_TIMEOUT_MS) : START_TIMEOUT_MS);

  private pump(): void {
    if (this.current || this.queue.length === 0 || this.closed) return;
    const next = this.queue.shift()!;
    this.worker ??= this.spawn();
    this.current = { id: next.id, resolve: next.resolve, timer: this.limit() };
    this.worker.postMessage({ id: next.id, source: next.source, scope: next.scope });
  }

  close(): void {
    this.closed = true;
    void this.worker?.terminate().catch(() => undefined);
    for (const q of this.queue) q.resolve(timedOut());
    this.queue = [];
  }
}
