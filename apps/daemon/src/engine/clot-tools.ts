import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { containerName } from "../agent/container.js";
import { parsePatch } from "./patch.js";
import type { ToolOutput } from "./protocol.js";

export type FileOp = "read" | "write" | "edit" | "patch" | "glob" | "grep" | "webfetch";
export const FILE_OPS: ReadonlySet<string> = new Set<FileOp>(["read", "write", "edit", "patch", "glob", "grep", "webfetch"]);

/** Where the helper is in the Clot image (docker/Dockerfile). */
export const CLOT_TOOLS = "/usr/local/lib/clot-tools.mjs";

export interface FileContext {
  /** The session's folder in the container. */
  cwd: string;
  /** Patterns of absolute paths a search leaves out (`hiddenFrom`). */
  hidden?: string[];
}

/** A rule's file pattern as a regular expression, meaning what `matchesFile` in permissions/match.ts means by it. */
export function patternSource(pattern: string): string {
  const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const body = (glob: string) => glob.split(/(\*+)/).map((part, index) => (index % 2 === 0 ? literal(part) : part.length > 1 ? ".*" : "[^/]*")).join("");
  const folder = pattern.endsWith("/**") ? pattern.slice(0, -3) : pattern.replace(/\/$/, "");
  return `^(?:${body(pattern)}|${body(folder)}(?:/.*)?)$`;
}

interface Waiting {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

const GONE = "The helper in the Clot's container ended during this call. Whether it was done is not known: check before doing it again.";

/** One helper process in one container, started when it is first needed and again after it ended. */
class Helper {
  private child: ChildProcessWithoutNullStreams | undefined;
  private waiting = new Map<number, Waiting>();
  private last = 0;

  constructor(private command: () => string[]) {}

  private start(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;
    const [program, ...args] = this.command() as [string, ...string[]];
    const child = spawn(program, args, { stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    let rest = "";
    let said = "";
    child.stdout.setEncoding("utf8").on("data", (data: string) => {
      const lines = (rest + data).split("\n");
      rest = lines.pop()!;
      for (const line of lines) {
        const message = JSON.parse(line) as { id: number; result?: unknown; error?: string };
        const waiting = this.waiting.get(message.id);
        this.waiting.delete(message.id);
        if (message.error !== undefined) waiting?.reject(new Error(message.error));
        else waiting?.resolve(message.result);
      }
    });
    child.stderr.setEncoding("utf8").on("data", (data: string) => (said = (said + data).slice(-500)));
    child.stdin.on("error", () => undefined);
    const over = () => {
      if (this.child !== child) return;
      this.child = undefined;
      if (said.trim() !== "") console.error(`[engine] a helper ended: ${said.trim()}`);
      const lost = [...this.waiting.values()];
      this.waiting.clear();
      for (const waiting of lost) waiting.reject(new Error(GONE));
    };
    child.on("error", over).on("close", over);
    return child;
  }

  call(op: string, input: unknown, context: object, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(new Error("The call was stopped."));
    const child = this.start();
    const id = (this.last += 1);
    return new Promise((resolve, reject) => {
      const stop = () => {
        this.waiting.delete(id);
        child.stdin.write(`${JSON.stringify({ id, stop: true })}\n`);
        reject(new Error("The call was stopped."));
      };
      const end = <T>(settle: (value: T) => void) => (value: T) => {
        signal?.removeEventListener("abort", stop);
        settle(value);
      };
      this.waiting.set(id, { resolve: end(resolve), reject: end(reject) });
      signal?.addEventListener("abort", stop, { once: true });
      child.stdin.write(`${JSON.stringify({ id, op, input, ...context })}\n`);
    });
  }

  end(): void {
    this.child?.kill();
  }
}

/** The file work of the engine's sessions, done by a helper in each Clot's own container. */
export class ClotTools {
  private helpers = new Map<string, Helper>();

  /** `command` starts a Clot's helper; a test gives one of its own. */
  constructor(private command: (clot: string) => string[] = (clot) => ["docker", "exec", "-i", "-u", "clot", containerName(clot), "node", CLOT_TOOLS]) {}

  private of(clot: string): Helper {
    let helper = this.helpers.get(clot);
    if (!helper) this.helpers.set(clot, (helper = new Helper(() => this.command(clot))));
    return helper;
  }

  /** Runs a call that was judged. A failure is the answer the model reads, never a throw. */
  async run(clot: string, op: FileOp, input: unknown, context: FileContext, signal?: AbortSignal): Promise<ToolOutput> {
    try {
      const given = op === "patch" ? { hunks: parsePatch((input as { patchText: string }).patchText) } : input;
      return (await this.of(clot).call(op, given, { cwd: context.cwd, hide: context.hidden?.map(patternSource) ?? [] }, signal)) as ToolOutput;
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** A path with its links followed. What cannot be told is a failure: the call it is asked for must then be refused. */
  async resolve(clot: string, file: string): Promise<string> {
    return ((await this.of(clot).call("resolve", { path: file }, { cwd: "/" })) as { path: string }).path;
  }

  /** The instruction files between a path and `root`, outermost first. */
  async instructions(clot: string, file: string, root: string): Promise<{ path: string; text: string }[]> {
    return ((await this.of(clot).call("instructions", { path: file, root }, { cwd: root })) as { files: { path: string; text: string }[] }).files;
  }

  /** Ends the helpers: a Clot's container was made anew, or the daemon stops. */
  close(clot?: string): void {
    for (const [name, helper] of this.helpers) if (clot === undefined || name === clot) helper.end();
  }
}
