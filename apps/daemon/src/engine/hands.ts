import type { Bridge } from "./bridge.js";
import { ClotTools, FILE_OPS, patternSource, type FileOp } from "./clot-tools.js";
import { EngineJudge, type JudgeDeps, type Ticket } from "./judge.js";
import type { ToolOutput } from "./protocol.js";
import { OUTPUT_DIR, Shell, type ShellOptions } from "./shell.js";

const NOT_APPROVED: ToolOutput = { error: "Refused: this call was not approved." };
const MOST_BYTES = 50 * 1024;
const MOST_LINES = 2_000;

export interface HandsOptions extends JudgeDeps, Pick<ShellOptions, "env" | "container" | "runId"> {
  tools?: ClotTools;
}

/** Everything a session on the engine does goes through here: each call is judged, and what it lets run is done in the Clot's container or by the daemon. */
export class EngineHands {
  readonly judge: EngineJudge;
  readonly tools: ClotTools;
  readonly shell: Shell;
  /** The instruction files each session was shown, by the session that read. */
  private shown = new Map<string, Set<string>>();

  constructor(private o: HandsOptions) {
    this.tools = o.tools ?? new ClotTools();
    this.judge = new EngineJudge(o);
    this.shell = new Shell({ take: (id) => this.judge.take(id, (tool) => tool === "shell"), env: o.env, container: o.container, runId: o.runId });
  }

  attach(bridge: Bridge): void {
    /** Which Clot a command's output belongs to, until its session knows it by its ID. */
    const commands = new Map<string, string>();
    bridge.on("judge", async (r) => {
      const answer = await this.judge.judge(r);
      if (answer.run && r.tool === "shell") commands.set(answer.ticket, (await this.o.turnOf(r.sessionId))?.clot ?? "");
      return answer;
    });
    bridge.on("after", (r) => this.judge.after(r));
    bridge.on("file", ({ ticket }) => this.file(ticket));
    bridge.on("tool", ({ ticket }) => this.tool(ticket));
    bridge.on("cancel", ({ ticket }) => this.shell.cancel(ticket));
    bridge.on("named", async ({ ticket, id }) => {
      const clot = commands.get(ticket);
      if (clot) await this.shell.name(clot, ticket, id).catch(() => undefined);
      commands.delete(ticket);
    });
    bridge.exec(({ ticket }, { signal }) => this.shell.exec(ticket, signal));
  }

  /** A session is gone for good. */
  forgetSession(sessionId: string): void {
    this.shown.delete(sessionId);
  }

  private async file(id: string): Promise<ToolOutput> {
    const ticket = this.judge.take(id, (tool) => FILE_OPS.has(tool) || tool === "skill");
    if (!ticket) return NOT_APPROVED;
    if (ticket.tool === "skill") return (await ticket.turn.skill?.(String(ticket.input.id))) ?? { error: `Unable to load skill ${String(ticket.input.id)}` };
    const answer = await this.tools.run(ticket.clot, ticket.tool as FileOp, ticket.input, { cwd: ticket.turn.cwd, hidden: ticket.hidden, real: ticket.real });
    return ticket.tool === "read" && answer.error === undefined ? this.withInstructions(ticket, answer) : answer;
  }

  /** The first time a session reads below a folder with instructions of its own, it gets those too. */
  private async withInstructions(ticket: Ticket, answer: ToolOutput): Promise<ToolOutput> {
    const shown = this.shown.get(ticket.sessionId) ?? new Set<string>();
    this.shown.set(ticket.sessionId, shown);
    const file = String(ticket.calls[0]!.input.file_path);
    const found = await this.tools.instructions(ticket.clot, ticket.real[0]?.[1] ?? file, ticket.turn.cwd).catch(() => []);
    shown.add(file);
    const fresh = found.filter(({ path }) => !shown.has(path) && !ticket.hidden.some((pattern) => new RegExp(patternSource(pattern)).test(path)));
    if (fresh.length === 0) return answer;
    for (const { path } of fresh) shown.add(path);
    const notes = fresh.map(({ path, text }) => ({ type: "text", text: `<system-reminder>\nInstructions for this part of the project, from ${path}:\n${text.trim()}\n</system-reminder>` }));
    return { ...answer, content: [...(typeof answer.content === "string" ? [{ type: "text", text: answer.content }] : (answer.content ?? [])), ...notes] };
  }

  private async tool(id: string): Promise<ToolOutput> {
    const ticket = this.judge.take(id, (tool) => tool.startsWith("mcp__"));
    if (!ticket) return NOT_APPROVED;
    const answer = (await ticket.turn.callTool?.(ticket.tool, ticket.input)) ?? { error: `Refused: ${ticket.tool} is not available in this turn.` };
    return this.cut(ticket, answer);
  }

  /** A long answer is kept whole in the Clot's container, where the session can read it: the engine's own copy is out of its reach. */
  private async cut(ticket: Ticket, answer: ToolOutput): Promise<ToolOutput> {
    const parts = typeof answer.content === "string" ? [{ type: "text", text: answer.content }] : (answer.content ?? []);
    const text = parts.flatMap((part) => (part.type === "text" ? [String((part as { text?: unknown }).text ?? "")] : [])).join("\n");
    const lines = text.split("\n");
    if (lines.length <= MOST_LINES && Buffer.byteLength(text) <= MOST_BYTES) return { ...answer, metadata: { ...answer.metadata, truncated: false } };
    const file = `${OUTPUT_DIR}/${ticket.id}.log`;
    const saved = await this.tools.save(ticket.clot, file, text).then(() => `The whole answer is in ${file}.`, () => "The whole answer could not be kept.");
    const half = (all: string[], from: "start" | "end") => {
      const kept: string[] = [];
      let bytes = 0;
      for (const line of from === "start" ? all : [...all].reverse()) {
        const cost = Buffer.byteLength(line) + 1;
        if (kept.length >= MOST_LINES / 2 || bytes + cost > MOST_BYTES / 2) {
          // One line longer than all there is room for still shows its beginning.
          if (kept.length === 0) kept.push(from === "start" ? line.slice(0, MOST_BYTES / 4) : line.slice(-MOST_BYTES / 4));
          break;
        }
        kept.push(line);
        bytes += cost;
      }
      return (from === "start" ? kept : kept.reverse()).join("\n");
    };
    const shown = `${half(lines, "start")}\n\n[This answer was cut: it has ${lines.length} lines, ${Buffer.byteLength(text)} bytes. ${saved}]\n\n${half(lines, "end")}`;
    return { ...answer, output: undefined, content: [{ type: "text", text: shown }, ...parts.filter((part) => part.type !== "text")], metadata: { ...answer.metadata, truncated: true } };
  }
}
