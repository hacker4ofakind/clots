import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { containerName, inMainCheckout } from "../agent/container.js";
import type { Ticket } from "./judge.js";
import type { ExecChunk } from "./protocol.js";

const run = promisify(execFile);

/** Where the runner is in the Clot image (docker/Dockerfile), and where a command's whole output is kept for a week. */
export const CLOT_RUN = "/usr/local/lib/clot-run.mjs";
export const OUTPUT_DIR = "/tmp/clots-output";
const PIECE = 64 * 1024;

export interface ShellOptions {
  /** Takes a command's ticket, once. */
  take(ticket: string): Ticket | undefined;
  /** What a session's commands get in their environment: the tokens and values today's sessions get. */
  env(ticket: Ticket): Record<string, string>;
  /** The docker name of a Clot's container, and the runner in it; a test gives its own. */
  container?(clot: string): string;
  runner?: string;
  /** Marks every command of this run of the daemon. */
  runId?: string;
}

/** Runs the commands of the engine's sessions in their Clots' containers, by ticket. */
export class Shell {
  readonly runId: string;
  private running = new Map<string, { clot: string; session: string }>();
  /** Ended before they were started: a stop can overtake its command. */
  private cancelled = new Set<string>();

  constructor(private o: ShellOptions) {
    this.runId = o.runId ?? randomUUID();
  }

  private container = (clot: string): string => this.o.container?.(clot) ?? containerName(clot);

  /** What a ticket's command prints, and at last its exit code. A ticket that is unknown, used or not a command's runs nothing. */
  async *exec(id: string, signal?: AbortSignal): AsyncGenerator<ExecChunk> {
    const ticket = this.o.take(id);
    if (!ticket || this.cancelled.delete(id) || signal?.aborted) {
      yield { err: Buffer.from("Refused: this command was not approved, or was stopped.\n").toString("base64") };
      yield { exit: 126 };
      return;
    }
    const call = ticket.calls[0]!;
    const session = ticket.turn.request?.newSessionId ?? ticket.turn.request?.resume ?? ticket.sessionId;
    const env: Record<string, string> = { ...this.o.env(ticket), CLOTS_COMMAND: String(call.input.command), CLOTS_LOG: `${OUTPUT_DIR}/${id}.log`, CLOTS_TICKET: id, CLOTS_SESSION: session, CLOTS_RUN: this.runId };
    if (ticket.turn.kind === "worker" && !inMainCheckout(ticket.turn.cwd)) env.CLOTS_CONFINED = "1";
    // By name alone, so that no value is on a command line.
    const names = Object.keys(env).flatMap((key) => ["-e", key]);
    const child = spawn("docker", ["exec", "-u", "clot", "-w", call.cwd ?? ticket.turn.cwd, ...names, this.container(ticket.clot), "node", this.o.runner ?? CLOT_RUN, "run"], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    this.running.set(id, { clot: ticket.clot, session });
    const stop = () => void this.kill(ticket.clot, "CLOTS_TICKET", id);
    signal?.addEventListener("abort", stop, { once: true });
    // The two streams as one, in the order they arrive; each waits until its last piece was taken.
    const ready: ExecChunk[] = [];
    let wake: (() => void) | undefined;
    let taken: (() => void) | undefined;
    let open = 2;
    const pump = async (stream: AsyncIterable<Buffer>, key: "out" | "err") => {
      try {
        for await (const data of stream) {
          for (let from = 0; from < data.length; from += PIECE) ready.push({ [key]: data.subarray(from, from + PIECE).toString("base64") } as ExecChunk);
          wake?.();
          while (ready.length > 0) await new Promise<void>((resolve) => ((prior) => (taken = () => (prior?.(), resolve())))(taken));
        }
      } catch {
        // The process ended: its exit code says how.
      }
      open -= 1;
      wake?.();
    };
    const code = new Promise<number>((resolve) => child.on("error", () => resolve(127)).on("close", (exit) => resolve(exit ?? 137)));
    void pump(child.stdout, "out");
    void pump(child.stderr, "err");
    try {
      while (open > 0 || ready.length > 0) {
        const chunk = ready.shift();
        if (chunk) {
          yield chunk;
          if (ready.length === 0) {
            const go = taken;
            taken = undefined;
            go?.();
          }
        } else await new Promise<void>((resolve) => (wake = resolve));
      }
      yield { exit: await code };
    } finally {
      signal?.removeEventListener("abort", stop);
      this.running.delete(id);
      // Left before its end: nobody reads it any more.
      if (child.exitCode === null && child.signalCode === null) {
        stop();
        child.kill();
      }
    }
  }

  /** Ends a command and everything it started, or keeps it from starting. */
  async cancel(id: string): Promise<void> {
    const found = this.running.get(id);
    if (found) await this.kill(found.clot, "CLOTS_TICKET", id);
    else this.cancelled.add(id);
  }

  /** Ends every command of a session's turn, those left in the background too. */
  async killTurn(clot: string, session: string): Promise<void> {
    await this.kill(clot, "CLOTS_SESSION", session);
  }

  /** Ends what an earlier run of the daemon left in a Clot's container. */
  async sweep(clot: string): Promise<void> {
    await this.inside(clot, "sweep", this.runId);
  }

  /** The command's log under the ID the session knows it by. */
  async name(clot: string, ticket: string, id: string): Promise<void> {
    await run("docker", ["exec", "-u", "clot", this.container(clot), "ln", "-sfn", `${ticket}.log`, `${OUTPUT_DIR}/${id}.log`]);
  }

  private kill = (clot: string, name: string, value: string) => this.inside(clot, "kill", name, value);

  private async inside(clot: string, ...args: string[]): Promise<void> {
    await run("docker", ["exec", "-u", "clot", this.container(clot), "node", this.o.runner ?? CLOT_RUN, ...args], { timeout: 15_000 }).catch((error) => console.error(`[engine] ${args[0]} in ${clot} failed: ${error instanceof Error ? error.message.split("\n")[0] : error}`));
  }
}
