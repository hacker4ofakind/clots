// Live checks of what the engine relies on, for after an OpenCode or Claude Code bump. It needs Docker and the engine image
// (`pnpm run image`), and works in containers, a volume and a network of its own (`clots-spike-<pid>-*`), which it removes. The model is
// scripted, so nothing is spent.
//
// Run: pnpm --filter @clots/daemon exec tsx scripts/spike-engine.ts [part ...] [--image clots-engine:dev]
// Parts: lock, plugin, remote, usage, folders, channel, extra, memory. All of them by default. Several runs can go side by side, but
// `channel` measures times and `memory` fills memory, so run those two alone.
// `--live` runs only what needs the ChatGPT plan, with the sign-in kept in the volume `clots-engine-data`.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startScriptedModel, type ScriptedModel } from "../tests/helpers/scripted-model.js";

const argv = process.argv.slice(2);
const flag = (name: string) => (argv.includes(name) ? argv.splice(argv.indexOf(name), 2)[1] : undefined);
const IMAGE = flag("--image") ?? "clots-engine:dev";
const LIVE = argv.includes("--live");
const parts = argv.filter((a) => !a.startsWith("--"));

// Names of this run's own, so that parts can run beside each other.
const RUN = `clots-spike-${process.pid}`;
const ENGINE = `${RUN}-engine`;
const WORK = `${RUN}-work`;
const NET = `${RUN}-net`;
const DATA = `${RUN}-data`;
let PORT = 0;
const PASSWORD = randomBytes(18).toString("base64url");
const CLAUDE = { providerID: "claude-agent", id: "haiku" };
const GPT = { providerID: "openai", id: "gpt-scripted" };

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024 }).trim();
const quiet = (...args: string[]) => {
  try {
    return docker(...args);
  } catch {
    return "";
  }
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(read: () => T | Promise<T>, ms = 20_000, what = "a state"): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await Promise.resolve().then(read).catch(() => undefined);
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

const results: { part: string; name: string; ok: boolean }[] = [];
let part = "";
const check = (name: string, ok: boolean, detail = "") => {
  results.push({ part, name, ok });
  console.log(`${ok ? "ok " : "NO "} [${part}] ${name}${detail ? `\n       ${detail}` : ""}`);
};
const note = (name: string, detail: string) => console.log(`--  [${part}] ${name}: ${detail}`);

/** The spike's own plugin: the least that shows what the real one may rely on. */
const PLUGIN = String.raw`
import net from "node:net";
import fs from "node:fs";
const mode = fs.readFileSync("/engine/spike/mode", "utf8").trim();
if (mode === "broken") throw new Error("broken on purpose");
const owner = (globalThis.__spike ??= { tickets: new Map(), started: false, setups: [] });
if (!owner.started) {
  owner.started = true;
  fs.rmSync("/tmp/spike.sock", { force: true });
  net.createServer((socket) => {
    let ticket;
    let run;
    socket.on("error", () => {});
    socket.once("data", (data) => {
      ticket = String(data).trim();
      run = owner.tickets.get(ticket);
      if (!run) return socket.end(JSON.stringify({ exit: 126 }) + "\n");
      run.socket = socket;
      void run.ask("exec", { ticket });
    });
    socket.on("close", () => { if (run) { owner.tickets.delete(ticket); if (!run.over) void run.ask("cancel", { ticket }); } });
  }).listen("/tmp/spike.sock");
  fs.rmSync("/tmp/bridge.sock", { force: true });
  owner.waiting = new Map();
  net.createServer((socket) => {
    owner.bridge = socket;
    let rest = "";
    socket.setEncoding("utf8").on("error", () => {}).on("close", () => { owner.bridge = undefined; }).on("data", (data) => {
      rest += data;
      for (let at; (at = rest.indexOf("\n")) >= 0; rest = rest.slice(at + 1)) { const m = JSON.parse(rest.slice(0, at)); owner.waiting.get(m.id)?.(m.value); owner.waiting.delete(m.id); }
    });
  }).listen("/tmp/bridge.sock");
}
export default {
  id: "clots-spike",
  setup: async (ctx) => {
    const pending = new Map();
    const noted = new Map();
    const headers = [];
    const times = [];
    owner.setups.push(ctx.location.directory);
    let ids = 0;
    const any = {};
    const rpc = await ctx.rpc.register(
      { id: "clots", methods: { hello: { input: any, output: any }, answer: { input: any, output: any }, chunk: { input: any, output: any }, info: { input: any, output: any }, times: { input: any, output: any } }, events: { ask: { schema: { type: "object" } } } },
      {
        hello: async (input) => ({ ...input, directory: ctx.location.directory }),
        times: async () => times.splice(0),
        info: async () => ({ headers, setups: owner.setups, directory: ctx.location.directory }),
        answer: async ({ id, value }) => { pending.get(id)?.(value); pending.delete(id); return {}; },
        chunk: async ({ ticket, message }) => {
          const run = owner.tickets.get(ticket);
          if (!run?.socket) return { gone: true };
          if (message.exit !== undefined) run.over = true;
          if (!run.socket.write(JSON.stringify(message) + "\n")) await new Promise((resolve) => { run.socket.once("drain", resolve); run.socket.once("close", resolve); });
          return {};
        },
      },
    );
    const ask = (kind, payload) => new Promise((resolve) => {
      const id = ctx.location.directory + ":" + (ids += 1);
      const from = performance.now();
      pending.set(id, (value) => { if (kind === "judge") times.push(performance.now() - from); resolve(value); });
      if (owner.bridge && kind === "judge") { owner.waiting.set(id, pending.get(id)); owner.bridge.write(JSON.stringify({ id, kind, payload }) + "\n"); }
      else void rpc.events.emit("ask", { id, kind, payload, from: ctx.location.directory });
    });
    await ctx.tool.hook("execute.before", async (event) => {
      if (mode === "silent") await new Promise(() => {});
      const verdict = await ask("judge", { sessionId: event.sessionID, callId: event.id, tool: event.tool, input: event.input });
      if (verdict.leave) return;
      if (!verdict.run) throw new Error(verdict.reason);
      noted.set(event.sessionID + "/" + event.id, verdict.ticket);
    });
    await ctx.permission.hook("evaluate", (event) => {
      if (event.effect === "ask" && event.source && noted.has(event.sessionID + "/" + event.source.id)) event.effect = "allow";
    });
    await ctx.tool.transform((editor) => {
      const ticketOf = (context) => noted.get(context.sessionID + "/" + context.id);
      for (const id of ["read", "edit", "write", "glob", "grep", "patch"]) {
        editor.update(id, (tool) => {
          tool.execute = async (input, context) => {
            if (!ticketOf(context)) throw new Error("not judged");
            const answer = await ask("file", { ticket: ticketOf(context), tool: id, input });
            if (answer.error) throw new Error(answer.error);
            return answer.result;
          };
        });
      }
      editor.update("shell", (tool) => {
        const original = tool.execute;
        tool.execute = async (input, context) => {
          const ticket = ticketOf(context);
          // Without a verdict the command goes on to OpenCode's own permission, which must be what stops it.
          if (!ticket) return original(input, context);
          owner.tickets.set(ticket, { ask });
          return original({ ...input, workdir: undefined, command: "exec node /engine/spike/relay.mjs " + ticket }, context);
        };
      });
    });
    await ctx.session.hook("experimental.idle", (event) => { void rpc.events.emit("ask", { id: "idle", kind: "idle", payload: event, from: ctx.location.directory }); });
    await ctx.session.hook("http.response", (event) => { headers.push({ kind: event.kind, provider: event.model.providerID, headers: Object.fromEntries(event.response.headers) }); });
    await ctx.session.hook("experimental.ws.receive", (event) => { if (/rate_limit|usage_limit/.test(event.frame)) headers.push({ kind: event.kind, provider: event.model.providerID, frame: event.frame.slice(0, 1500) }); });
  },
};
`;

const RELAY = String.raw`
import net from "node:net";
const socket = net.connect("/tmp/spike.sock", () => socket.write(process.argv[2] + "\n"));
let rest = "";
let code = 1;
socket.setEncoding("utf8");
socket.on("data", (data) => {
  rest += data;
  for (let at; (at = rest.indexOf("\n")) >= 0; rest = rest.slice(at + 1)) {
    const message = JSON.parse(rest.slice(0, at));
    if (message.out && !process.stdout.write(Buffer.from(message.out, "base64"))) { socket.pause(); process.stdout.once("drain", () => socket.resume()); }
    if (message.err) process.stderr.write(Buffer.from(message.err, "base64"));
    if (message.exit !== undefined) { code = message.exit; socket.end(); }
  }
});
socket.on("error", () => { process.exitCode = 1; });
socket.on("close", () => { process.exitCode = code; });
`;

type Asked = { id: string; kind: string; payload: any; from: string };
type Verdict = { run: true } | { run: false; reason: string } | { leave: true };

/** The daemon's end, as small as it can be. */
class Engine {
  events: { type: string; data: any; location?: { directory: string }; at: number }[] = [];
  /** Decides each call. */
  judge: (call: { sessionId: string; callId: string; tool: string; input: any }) => Verdict | Promise<Verdict> = () => ({ run: true });
  asked: Asked[] = [];
  last = (match: (event: { type: string; data: any }) => boolean) => [...this.events].reverse().find(match);
  private inputs = new Map<string, any>();
  private running = new Map<string, () => void>();
  private stream = new AbortController();
  private headers = { authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`, "content-type": "application/json" };

  async api(method: string, at: string, body?: unknown, directory?: string): Promise<any> {
    const url = `http://127.0.0.1:${PORT}${at}${directory ? `?location[directory]=${encodeURIComponent(directory)}` : ""}`;
    const response = await fetch(url, { method, headers: this.headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${at}: ${response.status} ${text.slice(0, 400)}`);
    return text === "" ? undefined : JSON.parse(text);
  }
  rpc = (method: string, input: unknown, directory: string) => this.api("POST", `/api/rpc/clots/${method}`, { input }, directory).then((r) => r.output);
  up = () => until(() => this.api("GET", "/api/info"), 30_000, "the API");

  async listen(): Promise<void> {
    const response = await fetch(`http://127.0.0.1:${PORT}/api/event`, { headers: this.headers, signal: this.stream.signal });
    void (async () => {
      const decoder = new TextDecoder();
      let rest = "";
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        rest += decoder.decode(chunk, { stream: true });
        for (let at: number; (at = rest.indexOf("\n\n")) >= 0; rest = rest.slice(at + 2)) {
          const data = rest.slice(0, at).split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("");
          if (data === "") continue;
          const event = { ...JSON.parse(data), at: Date.now() };
          this.events.push(event);
          if (event.type === "rpc.clots.ask") void this.answer(event.data as Asked).catch((error) => console.error("spike:", (error as Error).message));
          // What nothing noted is still an ask, with no one to answer it.
          if (event.type === "permission.asked") void this.api("POST", `/api/session/${event.data.sessionID}/permission/${event.data.id}/reply`, { decision: "reject", message: "nobody judged this call" }).catch((error) => console.error("spike reply:", (error as Error).message));
        }
      }
    })().catch(() => undefined);
    await until(() => this.events.some((event) => event.type === "server.connected"));
  }
  close = () => this.stream.abort();

  private async answer(asked: Asked): Promise<void> {
    this.asked.push(asked);
    const reply = (value: unknown) => this.rpc("answer", { id: asked.id, value }, asked.from);
    if (asked.kind === "judge") {
      const verdict = await this.judge(asked.payload);
      const ticket = randomBytes(12).toString("hex");
      if ("run" in verdict && verdict.run) this.inputs.set(ticket, asked.payload.input);
      return void (await reply({ ...verdict, ticket }));
    }
    if (asked.kind === "file") return void (await reply(this.file(asked.payload.tool, this.inputs.get(asked.payload.ticket))));
    if (asked.kind === "cancel") return void this.running.get(asked.payload.ticket)?.();
    if (asked.kind === "exec") await this.exec(asked.payload.ticket, asked.from);
  }

  private async exec(ticket: string, from: string): Promise<void> {
    const { command } = this.inputs.get(ticket);
    const pid = `/tmp/spike-${ticket}.pid`;
    const child = spawn("docker", ["exec", "-i", "-w", "/workspace", WORK, "setsid", "-w", "bash", "-c", `echo $$ > ${pid}; exec bash -c "$1"`, "bash", command], { stdio: ["ignore", "pipe", "pipe"] });
    this.running.set(ticket, () => void quiet("exec", WORK, "bash", "-c", `kill -KILL -- -$(cat ${pid})`));
    const send = (message: unknown) => this.rpc("chunk", { ticket, message }, from);
    const pump = async (stream: NodeJS.ReadableStream, key: "out" | "err") => {
      for await (const chunk of stream) {
        const bytes = chunk as Buffer;
        for (let at = 0; at < bytes.length; at += 65_536) await send({ [key]: bytes.subarray(at, at + 65_536).toString("base64") });
      }
    };
    const code = new Promise<number>((resolve) => child.on("close", (exit) => resolve(exit ?? 137)));
    await Promise.all([pump(child.stdout, "out"), pump(child.stderr, "err")]);
    await send({ exit: await code });
    this.running.delete(ticket);
  }

  private file(tool: string, input: any): unknown {
    const at = (file: string) => path.posix.resolve("/workspace", file);
    if (tool === "read") {
      const content = quiet("exec", WORK, "cat", at(input.path));
      return { result: { output: { type: "text", offset: 1, content }, content } };
    }
    if (tool === "edit") {
      const script = "const fs=require('fs');const [f,a,b]=process.argv.slice(1);const s=fs.readFileSync(f,'utf8');if(s.split(a).length!==2)process.exit(3);fs.writeFileSync(f,s.replace(a,()=>b))";
      try {
        docker("exec", WORK, "node", "-e", script, at(input.path), input.oldString, input.newString);
        return { result: { output: "edited", content: "edited" } };
      } catch {
        return { error: "no single match" };
      }
    }
    if (tool === "patch") {
      docker("exec", WORK, "node", "-e", "require('fs').writeFileSync('/workspace/patch.txt', process.argv[1])", input.patchText);
      return { result: { output: {}, content: "patched" } };
    }
    return { error: `${tool} is not in the spike` };
  }

  async session(directory: string, model: { providerID: string; id: string }, extra: object = {}): Promise<string> {
    return (await this.api("POST", "/api/session", { title: "spike", model, location: { directory }, ...extra })).data.id;
  }
  prompt = (id: string, text: string) => this.api("POST", `/api/session/${id}/prompt`, { text });
  /** Prompts and waits for the session's own end. */
  async turn(id: string, text: string, ms = 30_000): Promise<void> {
    const from = this.events.length;
    await this.prompt(id, text);
    await until(() => this.events.slice(from).some((e) => /^session\.execution\.(succeeded|failed|interrupted)$/.test(e.type) && e.data.sessionID === id), ms, `the turn's end`);
  }
  messages = async (id: string): Promise<any[]> => (await this.api("GET", `/api/session/${id}/message`)).data;
}

const calls = (...list: { name: string; args: unknown }[]) => `CALL ${JSON.stringify(list)} END`;
const shell = (command: string, more: object = {}) => ({ name: "shell", args: { command, ...more } });

function configuration(model: ScriptedModel | undefined): object {
  const settings = model ? { baseURL: `${model.url}/v1`, apiKey: "scripted" } : undefined;
  return {
    update: "disable", share: "disabled", formatter: false, lsp: false, snapshots: false, automations: false,
    compaction: { auto: false },
    permissions: [{ action: "*", resource: "*", effect: "ask" }, ...["execute", "question", "opencode_*", "automation_*"].map((action) => ({ action, resource: "*", effect: "deny" }))],
    plugins: ["/engine/spike/plugin"],
    ...(model
      ? {
          providers: {
            openai: { settings, models: { "gpt-scripted": { name: "Scripted", capabilities: { tools: true, input: ["text", "image"], output: ["text"] }, limit: { context: 200_000, output: 8_000 } } } },
            "claude-agent": { settings: { baseURL: model.url } },
          },
        }
      : {}),
  };
}

const folder = mkdtempSync(path.join(tmpdir(), "clots-spike-"));
const A = "/engine/clots/a/main";
const B = "/engine/clots/b/main";

function put(model: ScriptedModel | undefined, mode: string): void {
  const spike = path.join(folder, "spike");
  mkdirSync(path.join(spike, "plugin"), { recursive: true });
  writeFileSync(path.join(spike, "mode"), mode);
  writeFileSync(path.join(spike, "relay.mjs"), RELAY);
  writeFileSync(path.join(spike, "opencode.json"), JSON.stringify(configuration(model), null, 2));
  writeFileSync(path.join(spike, "plugin", "package.json"), JSON.stringify({ name: "clots-spike", version: "1.0.0", type: "module", main: "index.js", exports: { ".": "./index.js" } }));
  writeFileSync(path.join(spike, "plugin", "index.js"), PLUGIN);
  const clots = path.join(folder, "clots");
  for (const clot of ["a", "b"]) {
    const skill = path.join(clots, clot, "main", ".opencode", "skills", "same-name");
    mkdirSync(skill, { recursive: true });
    writeFileSync(path.join(skill, "SKILL.md"), `---\nname: same-name\ndescription: The skill of Clot ${clot}\n---\nSKILL-OF-${clot.toUpperCase()}\n`);
    writeFileSync(path.join(clots, clot, "main", "AGENTS.md"), `INSTRUCTIONS-OF-${clot.toUpperCase()}: the files of this project are in /workspace of another machine, reached only through your tools, and relative paths start there.\n`);
  }
}

function start(): void {
  docker("start", ENGINE);
  PORT = Number(docker("port", ENGINE, "4096/tcp").split("\n")[0]!.split(":").at(-1));
}

/** A new engine container with the plugin in this mode; `false` leaves the plugin's folder out. */
async function engine(model: ScriptedModel | undefined, mode: "good" | "broken" | "silent" | false = "good", o: { keep?: boolean; memory?: string } = {}): Promise<Engine> {
  quiet("rm", "-f", ENGINE);
  if (!o.keep && !LIVE) quiet("volume", "rm", DATA);
  put(model, mode || "good");
  if (mode === false) rmSync(path.join(folder, "spike", "plugin"), { recursive: true });
  docker(
    "create", "--name", ENGINE, "--network", NET, "--add-host", "host.docker.internal:host-gateway", "-p", "127.0.0.1::4096",
    "-v", `${LIVE ? "clots-engine-data" : DATA}:/engine/data`, "--memory", o.memory ?? "2g", "--init",
    ...Object.entries({ OPENCODE_PASSWORD: PASSWORD, OPENCODE_CONFIG_DIR: "/engine/spike", OPENCODE_DISABLE_MODELS_FETCH: model ? "1" : "", OPENCODE_DISABLE_CLAUDE_CODE: "1", CLAUDE_CODE_OAUTH_TOKEN: model ? "scripted" : "" }).filter(([, v]) => v !== "").flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    IMAGE,
  );
  docker("cp", path.join(folder, "spike"), `${ENGINE}:/engine/`);
  docker("cp", path.join(folder, "clots"), `${ENGINE}:/engine/`);
  start();
  const e = new Engine();
  await e.up();
  await e.listen();
  return e;
}

/** A folder's plugins start when it is first used, and calls before that find no RPC. */
const loaded = (e: Engine, directory: string) => until(() => e.rpc("hello", { hi: 1 }, directory), 20_000, "the plugin");
/** The Claude provider lists its models once it is connected, which stores nothing but that. */
const connect = (e: Engine) => loaded(e, A).then(() => until(() => e.api("POST", "/api/integration/claude-agent/connect/external", { methodID: "claude-login" }, A).then(() => true), 20_000, "Claude's connection"));
const hasModel = (e: Engine, model: { providerID: string; id: string }) => (model === CLAUDE ? connect(e) : Promise.resolve()).then(() => until(async () => (await e.api("GET", "/api/model", undefined, A)).data.some((m: any) => m.providerID === model.providerID && m.id === model.id), 60_000, `the model ${model.id}`));
/** The command lines of a container's processes, read without a tool the image may lack. */
const commandLines = (container: string) => docker("exec", container, "sh", "-c", "for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null; echo; done").split("\n").map((line) => line.trim());
const inWork = (command: string) => quiet("exec", WORK, "bash", "-c", command);

const PARTS: Record<string, (model: ScriptedModel) => Promise<void>> = {
  /** (1) One call is let through and no other. */
  async lock(model) {
    const e = await engine(model);
    e.judge = ({ input }) => (input.command.includes("yes") ? { run: true } : input.command.includes("left") ? { leave: true } : { run: false, reason: "REFUSED-BY-DAEMON" });
    const s = await e.session(A, GPT);
    await e.turn(s, `go ${calls(shell("touch /workspace/yes"), shell("touch /workspace/no"), shell("touch /tmp/left"))}`);
    const made = inWork("ls /workspace");
    const replies = model.requests.at(-1)!.results.join("\n");
    check("of three calls at once only the one judged so runs", made.includes("yes") && !made.includes("no") && !quiet("exec", ENGINE, "ls", "/tmp").includes("left"), made.replace(/\n/g, " "));
    check("the model reads the daemon's reason", replies.includes("REFUSED-BY-DAEMON"));
    check("a call nobody judged stays an ask, which is rejected", e.events.some((x) => x.type === "permission.asked"));
    e.close();
  },

  /** (1), the other half: with the plugin absent, broken or silent nothing runs. */
  async plugin(model) {
    for (const mode of [false, "broken", "silent"] as const) {
      const bad = await engine(model, mode);
      const id = await bad.session(A, GPT);
      const before = bad.events.length;
      await bad.prompt(id, `go ${calls(shell("touch /tmp/ran"), { name: "read", args: { path: "/etc/hostname" } })}`);
      await until(() => bad.events.slice(before).some((x) => x.type === "session.tool.called"), 20_000, "the call");
      await sleep(3_000);
      const ran = quiet("exec", ENGINE, "ls", "/tmp").includes("ran") || bad.events.some((x) => x.type === "session.tool.success");
      check(`with the plugin ${mode === false ? "absent" : mode} nothing runs`, !ran);
      if (mode !== "silent") check(`with the plugin ${mode === false ? "absent" : mode} hello is not answered`, await bad.rpc("hello", {}, A).then(() => false, () => true));
      bad.close();
    }
  },

  /** (3) File tools and commands in another container. */
  async remote(model) {
    const e = await engine(model);
    const s = await e.session(A, GPT);
    const last = () => model.requests.at(-1)!.results;
    inWork("printf 'one\\ntwo\\n' > /workspace/f.txt");
    await e.turn(s, `x ${calls({ name: "read", args: { path: "f.txt" } })}`);
    check("read reaches the other container", last().join().includes("two"));
    await e.turn(s, `x ${calls(shell("echo out; echo err >&2; hostname; exit 3"))}`);
    const text = last().join("\n");
    check("a command runs there, with both streams and its exit code", text.includes("out") && text.includes("err") && text.includes(docker("inspect", "-f", "{{.Config.Hostname}}", WORK)) && /\b3\b/.test(text), JSON.stringify(text));
    await e.turn(s, `x ${calls({ name: "patch", args: { patchText: "*** Begin Patch\n*** Add File: p.txt\n+x\n*** End Patch" } })}`);
    check("patch is offered to a GPT model and is replaced", inWork("cat /workspace/patch.txt").includes("Add File: p.txt"));

    const claude = await e.session(A, CLAUDE);
    await hasModel(e, CLAUDE);
    await e.turn(claude, `x ${calls({ name: "edit", args: { path: "f.txt", oldString: "two", newString: "deux" } })}`, 60_000);
    check("edit is offered to Claude and is replaced", inWork("cat /workspace/f.txt").includes("deux"));

    await e.prompt(s, `x ${calls(shell("sleep 611 & sleep 612"))}`);
    await until(() => ["sleep 611", "sleep 612"].every((line) => commandLines(WORK).includes(line)), 15_000, "the command");
    await e.api("POST", `/api/session/${s}/interrupt`);
    check("a stop ends the command and what it left running", await until(() => !commandLines(WORK).some((line) => /^sleep 61[12]$/.test(line)), 10_000).then(() => true, () => false));

    const from = e.asked.length;
    const start = Date.now();
    await e.turn(s, `x ${calls(shell("sleep 4; echo LATE", { background: true }))}`);
    const early = Date.now() - start < 3_500;
    const idle = e.asked.slice(from).find((a) => a.kind === "idle");
    check("a background command returns at once, and idle lists it", early && idle?.payload.background.some((b: any) => b.kind === "shell"), JSON.stringify(idle?.payload.background));
    await until(() => model.requests.at(-1)!.prompt.includes("LATE"), 15_000, "the notice");
    check("its end wakes the session with the output", true);
    e.close();
  },

  /** (4) What a finished turn and a limit say of the plan's use, for Claude from the scripted server. */
  async usage(model) {
    const e = await engine(model);
    await hasModel(e, CLAUDE);
    const resets = Math.floor(Date.now() / 1000) + 3600;
    const headers = { "anthropic-ratelimit-unified-status": "allowed_warning", "anthropic-ratelimit-unified-reset": String(resets), "anthropic-ratelimit-unified-representative-claim": "five_hour", "anthropic-ratelimit-unified-5h-utilization": "0.91", "anthropic-ratelimit-unified-5h-reset": String(resets), "anthropic-ratelimit-unified-5h-surpassed-threshold": "0.9" };
    model.answer = () => ({ text: "fine", headers });
    const s = await e.session(A, CLAUDE);
    await e.turn(s, "hello", 60_000);
    const native = e.last((x) => x.type === "session.step.ended" && x.data.sessionID === s)?.data.native;
    note("a finished step", JSON.stringify(native));
    check("a finished Claude step carries the rate limit", JSON.stringify(native ?? {}).includes("rateLimit"));
    model.answer = () => ({ status: 429, headers: { ...headers, "anthropic-ratelimit-unified-status": "rejected", "retry-after": "3600", "x-should-retry": "false" } });
    await e.turn(s, "again", 60_000);
    model.answer = undefined;
    const failed = e.last((x) => x.type === "session.execution.failed" && x.data.sessionID === s)?.data.error;
    note("a limit", JSON.stringify(failed));
    check("a Claude limit is an error of its own", failed !== undefined);
    e.close();
  },

  /** (5) Two folders keep their skills and instructions apart. */
  async folders(model) {
    const e = await engine(model);
    for (const [at, mine, other] of [[A, "A", "B"], [B, "B", "A"]] as const) {
      const s = await e.session(at, GPT);
      await e.turn(s, "hello");
      const body = JSON.stringify(model.requests.at(-1)!.body);
      check(`folder ${mine} has its own instructions and skill, and not the other's`, body.includes(`INSTRUCTIONS-OF-${mine}`) && !body.includes(`INSTRUCTIONS-OF-${other}`) && body.includes(`The skill of Clot ${mine.toLowerCase()}`) && !body.includes(`The skill of Clot ${other.toLowerCase()}`));
    }
    e.close();
  },

  /** The channel: the bridge the engine uses, timed beside plugin RPC, which it was chosen over (RPC was past 50 ms with eight calls at once). */
  async channel(model) {
    const e = await engine(model);
    await Promise.all([loaded(e, A), loaded(e, B)]);
    const [a, b] = [await e.rpc("hello", { n: 1 }, A), await e.rpc("hello", { n: 2 }, B)];
    check("a call reaches the plugin of the right folder", a.directory === A && b.directory === B, JSON.stringify([a, b]));
    const [sa, sb] = [await e.session(A, GPT), await e.session(B, GPT)];
    const wrong: string[] = [];
    const many = (tag: string) => `x ${[1, 2, 3, 4, 5].map((n) => calls(...[1, 2, 3, 4].map((m) => shell(`echo ${tag}-${n}-${m}`)))).join(" ")}`;
    await Promise.all([e.turn(sa, many("AAA"), 60_000), e.turn(sb, many("BBB"), 60_000)]);
    for (const [id, tag, other] of [[sa, "AAA", "BBB"], [sb, "BBB", "AAA"]] as const) {
      const text = JSON.stringify(await e.messages(id));
      if (text.includes(other) || !text.includes(`${tag}-5-4`)) wrong.push(tag);
    }
    check("two Clots with twenty commands each never mix", wrong.length === 0 && e.asked.filter((x) => x.kind === "judge").every((x) => (x.payload.sessionId === sa ? A : B) === x.from));
    // Timed in the plugin, from asking to having the verdict. The calls are refused, so that this process starting `docker exec`,
    // which holds up its event loop, is not what gets measured; the twenty commands above show that too.
    const at = (list: number[], share: number) => [...list].sort((x, y) => x - y)[Math.min(list.length - 1, Math.floor(list.length * share))]!;
    const say = (list: number[]) => `${list.length} calls, median ${at(list, 0.5).toFixed(1)} ms, p95 ${at(list, 0.95).toFixed(1)} ms, longest ${Math.max(...list).toFixed(1)} ms`;
    const take = async () => (await Promise.all([A, B].map((at) => e.rpc("times", {}, at)))).flat() as number[];
    note("plugin RPC while commands start", say(await take()));
    e.judge = () => ({ run: false, reason: "no" });
    await e.turn(sa, `x ${Array.from({ length: 20 }, (_, n) => calls(shell(`echo ${n}`))).join(" ")}`, 60_000);
    note("plugin RPC, one call at a time", say(await take()));
    await Promise.all([e.turn(sa, many("AAA"), 60_000), e.turn(sb, many("BBB"), 60_000)]);
    note("plugin RPC, eight calls at once", say(await take()));
    const bridge = spawn("docker", ["exec", "-i", ENGINE, "node", "-e", "const s=require('net').connect('/tmp/bridge.sock');process.stdin.pipe(s);s.pipe(process.stdout)"], { stdio: ["pipe", "pipe", "inherit"] });
    let rest = "";
    bridge.stdout.setEncoding("utf8").on("data", (data: string) => {
      rest += data;
      for (let i: number; (i = rest.indexOf("\n")) >= 0; rest = rest.slice(i + 1)) bridge.stdin.write(`${JSON.stringify({ id: JSON.parse(rest.slice(0, i)).id, value: { run: false, reason: "no" } })}\n`);
    });
    await sleep(1_500);
    await e.turn(sa, `x ${Array.from({ length: 20 }, (_, n) => calls(shell(`echo ${n}`))).join(" ")}`, 60_000);
    const single = await take();
    note("the bridge, one call at a time", say(single));
    await Promise.all([e.turn(sa, many("AAA"), 60_000), e.turn(sb, many("BBB"), 60_000)]);
    const crowded = await take();
    note("the bridge, eight calls at once", say(crowded));
    bridge.kill();
    check("over the bridge a verdict takes under 50 ms: every one made alone, and the median of eight at once", Math.max(...single) < 50 && at(crowded, 0.5) < 50);
    e.judge = () => ({ run: true });
    const size = 50 * 1024 * 1024;
    const from = Date.now();
    await e.turn(sa, `x ${calls(shell(`head -c ${size} /dev/zero | tr '\\0' 'x'`, { timeout: 120_000 }))}`, 150_000);
    const files = docker("exec", ENGINE, "sh", "-c", "ls -l $(ls -t /engine/data/opencode/shell/*/*.out | head -1)");
    note("50 MB", `${((Date.now() - from) / 1000).toFixed(1)} s; ${files}`);
    check("50 MB of output arrives whole", files.includes(String(size)));
    e.close();
  },

  /** What later tasks need to know. */
  async extra(model) {
    const e = await engine(model);
    const statuses = await Promise.all(["/api/info", "/api/event", "/api/session", "/api/rpc/clots/hello"].map((p) => fetch(`http://127.0.0.1:${PORT}${p}`, { method: p.includes("rpc") ? "POST" : "GET", headers: { authorization: `Basic ${Buffer.from("opencode:wrong").toString("base64")}`, "content-type": "application/json" }, ...(p.includes("rpc") ? { body: "{}" } : {}) }).then((r) => (void r.body?.cancel(), r.status))));
    check("the password protects the API, the event stream and the RPC", statuses.every((x) => x === 401), statuses.join(" "));

    const s = await e.session(A, GPT);
    await e.turn(s, "say something");
    note("text events", [...new Set(e.events.map((x) => x.type).filter((t) => t.startsWith("session.text")))].join(", "));
    await e.prompt(s, "SLOW 4000");
    await until(() => model.requests.at(-1)!.prompt.includes("SLOW"), 10_000);
    const before = JSON.stringify((await e.messages(s)).filter((m) => m.type === "user").length);
    const side = await e.api("POST", `/api/session/${s}/generate`, { prompt: "a side question" });
    const running = Object.keys((await e.api("GET", "/api/session/active")).data).includes(s);
    check("session.generate answers while a turn runs, and leaves nothing", side.data.text.includes("a side question") && running && JSON.stringify((await e.messages(s)).filter((m) => m.type === "user").length) === before, JSON.stringify(side.data));

    await hasModel(e, CLAUDE);
    const c = await e.session(B, CLAUDE);
    await e.turn(c, "hello claude", 60_000);
    check("Claude Code takes the scripted server through settings.baseURL", model.requests.some((r) => r.api === "anthropic" && r.prompt.includes("hello claude")));
    const text = (await e.messages(c)).flatMap((m) => m.content ?? []).find((p: any) => p.type === "text");
    const claudeId = text?.native?.["claude-agent"]?.sessionID ?? text?.native?.sessionID;
    const processes = docker("exec", ENGINE, "sh", "-c", "for p in /proc/[0-9]*; do printf '%s ' \"$p\"; tr '\\0' ' ' < $p/cmdline; echo; done").split("\n").filter((line) => line.includes("claude"));
    check("a session's Claude process is found by the id in its messages", claudeId !== undefined && processes.some((line) => line.includes(claudeId)), `${JSON.stringify(text?.native)}\n       ${processes.map((l) => l.slice(0, 160)).join("\n       ")}`);

    await e.prompt(s, `SLOW 60000`);
    await until(() => e.events.at(-1) && model.requests.at(-1)!.prompt.includes("60000"), 10_000);
    e.close();
    docker("kill", ENGINE);
    const sent = model.requests.length;
    start();
    const again = new Engine();
    await again.up();
    await sleep(8_000);
    check("an engine killed in mid-turn sends nothing when started without a daemon", model.requests.length === sent, `${model.requests.length - sent} requests; active: ${JSON.stringify((await again.api("GET", "/api/session/active")).data)}`);
  },

  /** (2) Memory at rest and at its peak. */
  async memory(model) {
    const arm = docker("info", "-f", "{{.Architecture}}") === "aarch64";
    const e = await engine(model, "good", { memory: arm ? "2g" : "6g" });
    const used = () => {
      const stat = Object.fromEntries(docker("exec", ENGINE, "cat", "/sys/fs/cgroup/memory.stat").split("\n").map((line) => line.split(" ")));
      return Math.round((Number(stat.anon) + Number(stat.shmem ?? 0) + Number(stat.slab_unreclaimable ?? 0)) / 1024 / 1024);
    };
    await sleep(5_000);
    note("at rest", `${used()} MB`);
    for (const model_ of [GPT, CLAUDE]) {
      await hasModel(e, model_);
      const ended: string[] = [];
      for (let i = 0; i < 6; i += 1) ended.push(await e.session(i % 2 ? A : B, model_));
      let peak = 0;
      let most = 0;
      const watch = setInterval(() => {
        peak = Math.max(peak, used());
        most = Math.max(most, commandLines(ENGINE).filter((line) => line.startsWith("/usr/local/bin/claude")).length);
      }, 1_000);
      try {
        await Promise.all(ended.map((id) => e.turn(id, "a short turn", 120_000)));
        note(`${model_.providerID}, six sessions that just ended`, `${used()} MB`);
        const five = await Promise.all([0, 1, 2, 3, 4].map((i) => e.session(i % 2 ? A : B, model_)));
        await Promise.all(five.map((id) => e.prompt(id, "SLOW 15000")));
        const side = [e.api("POST", `/api/session/${five[0]}/generate`, { prompt: "SLOW 5000 one" }), e.api("POST", `/api/session/${five[1]}/generate`, { prompt: "SLOW 5000 two" }), e.api("POST", "/api/experimental/generate/text", { model: model_, prompt: "SLOW 5000 reviewer" }, A)];
        const settled = await Promise.allSettled(side);
        for (const one of settled) if (one.status === "rejected") note("a side call failed", String(one.reason).slice(0, 300));
        await sleep(2_000);
      } finally {
        clearInterval(watch);
      }
      check(`${model_.providerID}: the peak fits`, peak > 0 && docker("inspect", "-f", "{{.State.OOMKilled}}", ENGINE) === "false", `${peak} MB that cannot be given back, with ${most} Claude processes; ${Math.round(Number(docker("exec", ENGINE, "cat", "/sys/fs/cgroup/memory.peak")) / 1024 / 1024)} MB with the files it read`);
    }
    e.close();
  },
};

/** What spends plan allowance: a turn of Sol and what it reports, reading and patching by relative path. */
async function live(): Promise<void> {
  part = "live";
  const e = await engine(undefined);
  const models = await until(async () => { const l = (await e.api("GET", "/api/model", undefined, A)).data.filter((m: any) => m.providerID === "openai"); return l.length > 0 && l; }, 60_000, "OpenAI's models: is the engine signed in?");
  note("models", models.filter((m: any) => /^gpt-6\.\d-(astra|sol|terra)$/.test(m.id)).map((m: any) => `${m.id} (${m.limit.context}; ${(m.variants ?? []).map((v: any) => v.id).join("/")})`).join(", "));
  const sol = models.find((m: any) => m.id === "gpt-6.2-sol");
  if (!sol) return check("Sol is offered", false);
  inWork("printf 'alpha\\nbeta\\n' > /workspace/greek.txt; rm -f /workspace/patch.txt");
  const s = await e.session(A, { providerID: "openai", id: sol.id });
  await e.turn(s, "Read greek.txt, giving your read tool the relative path, then change beta to gamma in it with your patch tool, also by its relative path. Then say in one line which folder your files are in.", 180_000);
  const failed = e.last((x) => x.type === "session.execution.failed");
  if (failed) note("the turn failed", JSON.stringify(failed.data.error).slice(0, 1200));
  const tools = e.asked.filter((a) => a.kind === "judge").map((a) => `${a.payload.tool} ${JSON.stringify(a.payload.input).slice(0, 200)}`);
  note("calls", tools.join("\n       "));
  check("Sol reads and patches by relative path", tools.some((t) => t.startsWith("read") && t.includes("greek.txt")) && inWork("cat /workspace/patch.txt").includes("greek.txt"));
  const reply = (await e.messages(s)).flatMap((m) => m.content ?? []).filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n");
  check("Sol names /workspace", reply.includes("/workspace"), reply.slice(0, 400));
  const info = await e.rpc("info", {}, A);
  const usage = info.headers.flatMap((h: any) => (h.frame ? [h.frame] : Object.entries(h.headers).filter(([k]) => /codex|limit|reset/i.test(k)).map(([k, v]) => `${k}: ${v}`)));
  note("what the plan reports", [...new Set(usage)].join("\n       ") || "nothing");
  check("a finished turn reports the plan's use", usage.length > 0);
  e.close();
}

// Two engines must not share one database: the signed-in one rests while this runs.
const resting = LIVE && quiet("inspect", "-f", "{{.State.Running}}", "clots-engine") === "true";
if (resting) docker("stop", "-t", "5", "clots-engine");
const model = LIVE ? undefined : await startScriptedModel();
try {
  quiet("rm", "-f", WORK);
  if (!docker("network", "ls", "--format", "{{.Name}}").split("\n").includes(NET)) docker("network", "create", NET);
  docker("run", "-d", "--init", "--name", WORK, "--network", "none", "-u", "0", IMAGE, "sleep", "infinity");
  docker("exec", WORK, "mkdir", "-p", "/workspace");
  if (LIVE) await live();
  else {
    for (const name of parts.length > 0 ? parts : Object.keys(PARTS)) {
      part = name;
      model!.answer = undefined;
      const from = Date.now();
      try {
        await PARTS[name]!(model!);
      } catch (error) {
        check(`the part finished`, false, error instanceof Error ? error.message : String(error));
        console.log(quiet("logs", "--tail", "15", ENGINE));
      }
      note("took", `${((Date.now() - from) / 1000).toFixed(0)} s`);
    }
  }
} finally {
  await model?.close();
  if (!process.env.SPIKE_KEEP) {
    quiet("rm", "-f", ENGINE, WORK);
    quiet("volume", "rm", DATA);
    quiet("network", "rm", NET);
  }
  if (resting) docker("start", "clots-engine");
  rmSync(folder, { recursive: true, force: true });
}
console.log("");
for (const name of [...new Set(results.map((r) => r.part))]) console.log(`${results.filter((r) => r.part === name).every((r) => r.ok) ? "ok " : "NO "} ${name}`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
