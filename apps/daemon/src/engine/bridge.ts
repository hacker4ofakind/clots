import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { fromPlugin, LOST_ANSWER, PROBE_TOOL, requestSchemas, type AskKind, type ExecChunk, type RequestKind, type Requests, type ToPlugin } from "./protocol.js";

/** One connection to the plugin: the stdio of `docker exec … bridge.mjs`. */
export interface Wire {
  input: Writable;
  output: Readable;
  close(): void;
}

export interface BridgeOptions {
  /** Opens a connection. It is opened again whenever it ends. */
  connect: () => Wire;
  log?: (line: string) => void;
  /** How long a verdict may take before the call is refused. */
  judgeMs?: number;
  /** How long an answer is kept whose arrival is not told of. */
  keptMs?: number;
  /** How long an answer of the plugin may take. */
  askMs?: number;
  retryMs?: number;
  /** Sent and not yet reported as arrived, for one command: past it the command waits. */
  windowBytes?: number;
}

type Handler<K extends RequestKind> = (request: Requests[K]["in"], from: { folder: string }) => Promise<Requests[K]["out"]>;
/** `signal` aborts when the turn is over: the handler kills the command then, which may be printing nothing. */
type ExecHandler = (request: Requests["exec"]["in"], from: { folder: string; signal: AbortSignal }) => AsyncIterable<ExecChunk>;

/** A request of the plugin, kept until its turn is over so that a lost answer can be given again. */
interface Kept {
  answer?: ToPlugin;
  /** A command's pieces that were not reported as arrived; the first has the number `first`. */
  pieces: { value: ExecChunk; bytes: number }[];
  first: number;
  bytes: number;
  room?: () => void;
  /** Aborted when its turn is over: nothing of it is kept or sent any more. */
  over: AbortController;
}

const JUDGE_MS = 10 * 60_000;
const KEPT_MS = 10 * 60_000;
const MAX_LINE = 64 * 1024 * 1024;
export const NO_VERDICT = "Refused: the daemon did not answer in time.";
export const NOT_JUDGED = "Refused: the daemon could not judge this call.";
/** The answer to the test call each folder is tried with. */
export const PROBE_REFUSAL = "Refused: this was a test of the lock.";

/**
 * The daemon's end of the channel. The plugin asks and is answered; a connection that is lost is made again, and what the plugin still
 * waits for it asks for once more, by the same id: an answer is worked out once. A verdict is the exception. It is never kept: the
 * plugin refuses a call whose verdict was lost.
 */
export class Bridge {
  private handlers: { [K in RequestKind]?: Handler<K> } = {};
  private onExec: ExecHandler | undefined;
  private wire: Wire | undefined;
  private stopped = false;
  private retry: NodeJS.Timeout | undefined;
  private kept = new Map<string, Kept>();
  private asked = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  /** Everything but output goes first. */
  private urgent: string[] = [];
  private bulk: { id: string; line: string }[] = [];
  private blocked = false;

  constructor(private o: BridgeOptions) {}

  on<K extends Exclude<RequestKind, "exec">>(kind: K, handle: Handler<K>): void {
    (this.handlers as Record<string, unknown>)[kind] = handle;
  }

  /** Runs a ticket's command; what it yields reaches the relay in order. */
  exec(handle: ExecHandler): void {
    this.onExec = handle;
  }

  open(): void {
    if (this.stopped || this.wire) return;
    const wire = this.o.connect();
    this.wire = wire;
    this.urgent = [];
    this.bulk = [];
    this.blocked = false;
    let rest = "";
    wire.output.setEncoding("utf8");
    wire.output.on("data", (data: string) => {
      rest += data;
      for (let at: number; (at = rest.indexOf("\n")) >= 0; rest = rest.slice(at + 1)) this.read(rest.slice(0, at), wire);
      if (rest.length > MAX_LINE) {
        this.log("a line without an end; the connection is made again");
        wire.close();
      }
    });
    const lost = () => {
      if (this.wire !== wire) return;
      this.wire = undefined;
      wire.close();
      for (const [id, waiting] of this.asked) {
        clearTimeout(waiting.timer);
        this.asked.delete(id);
        waiting.reject(new Error("the channel to the engine was lost"));
      }
      if (!this.stopped) this.retry = setTimeout(() => this.open(), this.o.retryMs ?? 250);
    };
    wire.output.on("close", lost).on("end", lost).on("error", lost);
    wire.input.on("close", lost).on("error", lost);
    wire.input.on("drain", () => {
      if (this.wire !== wire) return;
      this.blocked = false;
      this.flush();
    });
  }

  /** It may be opened again after it was closed. */
  reopen(): void {
    this.stopped = false;
  }

  close(): void {
    this.stopped = true;
    clearTimeout(this.retry);
    const wire = this.wire;
    this.wire = undefined;
    wire?.close();
    for (const waiting of this.asked.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(new Error("the engine was stopped"));
    }
    this.asked.clear();
  }

  /** Asks the plugin of a folder. */
  ask(folder: string, kind: AskKind, payload: unknown, ms = this.o.askMs ?? 10_000): Promise<unknown> {
    if (!this.wire) return Promise.reject(new Error("there is no channel to the engine"));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.asked.delete(id);
        reject(new Error(`the engine's plugin did not answer ${kind}`));
      }, ms);
      this.asked.set(id, { resolve, reject, timer });
      this.send({ t: "ask", id, folder, kind, payload });
    });
  }

  /** The turn these requests belong to is over: their answers are not needed again, and a command among them that still runs is ended. */
  forget(ids: Iterable<string>): void {
    const gone = new Set(ids);
    for (const id of gone) {
      const entry = this.kept.get(id);
      if (!entry) continue;
      this.kept.delete(id);
      entry.over.abort();
      entry.pieces = [];
      entry.bytes = 0;
      entry.room?.();
    }
    this.bulk = this.bulk.filter(({ id }) => !gone.has(id));
  }

  private log(line: string): void {
    (this.o.log ?? ((text) => console.warn(`[engine] ${text}`)))(line);
  }

  private read(line: string, wire: Wire): void {
    if (this.wire !== wire || line.trim() === "") return;
    let message;
    try {
      message = fromPlugin.parse(JSON.parse(line));
    } catch {
      // Its content can be a person's text or a file's: only its size is told.
      return this.log(`dropped a malformed message of ${line.length} characters`);
    }
    if (message.t === "ans") {
      const waiting = this.asked.get(message.id);
      if (!waiting) return;
      this.asked.delete(message.id);
      clearTimeout(waiting.timer);
      if (message.error !== undefined) waiting.reject(new Error(message.error));
      else waiting.resolve(message.value);
    } else if (message.t === "seen") this.arrived(message.id, message.count);
    else if (message.t === "got") this.release(message.id);
    else if (message.t === "resume") this.resume(message.id, message.count);
    else void this.handle(message);
  }

  private async handle({ id, folder, kind, payload }: { id: string; folder: string; kind: RequestKind; payload?: unknown }): Promise<void> {
    // Asked again after a lost channel: the first one's answer goes out when it is there, and nothing is done twice.
    const known = this.kept.get(id);
    if (known) return void (known.answer && this.send(known.answer));
    const parsed = requestSchemas[kind].safeParse(payload);
    if (!parsed.success) {
      this.log(`refused a malformed ${kind} request`);
      return this.send(kind === "judge" ? { t: "res", id, value: { run: false, reason: NOT_JUDGED } } : { t: "res", id, error: `malformed ${kind} request` });
    }
    if (kind === "judge") return this.judge(id, folder, parsed.data as Requests["judge"]["in"]);
    const entry: Kept = { pieces: [], first: 0, bytes: 0, over: new AbortController() };
    this.kept.set(id, entry);
    let answer: ToPlugin;
    try {
      if (kind === "exec") {
        if (!this.onExec) throw new Error("nothing runs commands yet");
        for await (const chunk of this.onExec(parsed.data as Requests["exec"]["in"], { folder, signal: entry.over.signal })) {
          await this.piece(id, entry, chunk);
          if (entry.over.signal.aborted) return;
        }
        answer = { t: "res", id };
      } else {
        const handler = this.handlers[kind] as Handler<typeof kind> | undefined;
        if (!handler) throw new Error(`nothing answers ${kind} yet`);
        answer = { t: "res", id, value: await handler(parsed.data as never, { folder }) };
      }
    } catch (error) {
      answer = { t: "res", id, error: error instanceof Error ? error.message : String(error) };
    }
    if (entry.over.signal.aborted) return;
    entry.answer = answer;
    // One whose arrival is never told of is not held for ever.
    setTimeout(() => this.release(id), this.o.keptMs ?? KEPT_MS).unref();
    this.send(answer);
  }

  private release(id: string): void {
    if (this.kept.get(id)?.answer) this.kept.delete(id);
  }

  private async judge(id: string, folder: string, request: Requests["judge"]["in"]): Promise<void> {
    if (request.tool === PROBE_TOOL) return this.send({ t: "res", id, value: { run: false, reason: PROBE_REFUSAL } });
    const wire = this.wire;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<Requests["judge"]["out"]>((resolve) => {
      timer = setTimeout(() => resolve({ run: false, reason: NO_VERDICT }), this.o.judgeMs ?? JUDGE_MS);
    });
    const verdict = await Promise.race([Promise.resolve().then(() => this.handlers.judge?.(request, { folder }) ?? { run: false as const, reason: NOT_JUDGED }), late]).catch((error) => {
      this.log(`judging a call failed: ${error instanceof Error ? error.message : String(error)}`);
      return { run: false as const, reason: NOT_JUDGED };
    });
    clearTimeout(timer);
    // The plugin refused it when the connection it was asked on went.
    if (this.wire === wire) this.send({ t: "res", id, value: verdict });
  }

  private async piece(id: string, entry: Kept, value: ExecChunk): Promise<void> {
    if (entry.over.signal.aborted) return;
    const bytes = "out" in value ? value.out.length : "err" in value ? value.err.length : 0;
    entry.pieces.push({ value, bytes });
    entry.bytes += bytes;
    this.send({ t: "piece", id, n: entry.first + entry.pieces.length - 1, value });
    while (entry.bytes >= (this.o.windowBytes ?? 1024 * 1024) && !entry.over.signal.aborted) await new Promise<void>((resolve) => (entry.room = resolve));
  }

  private arrived(id: string, count: number): void {
    const entry = this.kept.get(id);
    if (!entry) return;
    while (entry.first < count && entry.pieces.length > 0) {
      entry.bytes -= entry.pieces.shift()!.bytes;
      entry.first += 1;
    }
    entry.room?.();
  }

  /** The plugin joined again and still waits for this one, of which `count` pieces had arrived. */
  private resume(id: string, count: number): void {
    const entry = this.kept.get(id);
    // Another daemon was asked: whether it was carried out is not known here.
    if (!entry) return this.send({ t: "res", id, error: LOST_ANSWER });
    this.arrived(id, count);
    entry.pieces.forEach(({ value }, index) => this.send({ t: "piece", id, n: entry.first + index, value }));
    if (entry.answer) this.send(entry.answer);
  }

  private send(message: ToPlugin): void {
    if (!this.wire) return;
    const line = `${JSON.stringify(message)}\n`;
    // A command's end must not overtake its output.
    const behind = message.t === "piece" || (message.t === "res" && (this.kept.get(message.id)?.pieces.length ?? 0) > 0);
    if (behind) this.bulk.push({ id: message.id, line });
    else this.urgent.push(line);
    this.flush();
  }

  private flush(): void {
    while (this.wire && !this.blocked) {
      const line = this.urgent.shift() ?? this.bulk.shift()?.line;
      if (line === undefined) return;
      this.blocked = !this.wire.input.write(line);
    }
  }
}
