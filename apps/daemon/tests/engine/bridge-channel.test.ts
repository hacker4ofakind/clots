import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge, NO_VERDICT, type BridgeOptions, type Wire } from "../../src/engine/bridge.js";
import { LOST_ANSWER, type ExecChunk } from "../../src/engine/protocol.js";

/** The plugin's end, by hand: what it is sent, and a way to say something. */
class Plugin {
  got: Record<string, any>[] = [];
  private wires: { toPlugin: PassThrough; toDaemon: PassThrough }[] = [];
  connect = (): Wire => {
    const toPlugin = new PassThrough();
    const toDaemon = new PassThrough();
    let rest = "";
    toPlugin.on("data", (data) => {
      rest += String(data);
      for (let at: number; (at = rest.indexOf("\n")) >= 0; rest = rest.slice(at + 1)) this.got.push(JSON.parse(rest.slice(0, at)));
    });
    this.wires.push({ toPlugin, toDaemon });
    return { input: toPlugin, output: toDaemon, close: () => (toPlugin.destroy(), toDaemon.destroy()) };
  };
  get joined() {
    return this.wires.length;
  }
  say = (message: unknown) => void this.wires.at(-1)!.toDaemon.write(`${typeof message === "string" ? message : JSON.stringify(message)}\n`);
  request = (id: string, kind: string, payload: unknown) => this.say({ t: "req", id, folder: "/f", kind, payload });
  drop = () => void this.wires.at(-1)!.toDaemon.destroy();
  answer = (id: string) => this.got.find((m) => m.t === "res" && m.id === id);
}

const until = async (ready: () => unknown) => {
  for (let i = 0; i < 400 && !ready(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(ready()).toBeTruthy();
};
const call = (callId: string) => ({ sessionId: "s", callId, tool: "read", input: {} });

let bridge: Bridge;
const open = (o: Partial<BridgeOptions> = {}) => {
  const plugin = new Plugin();
  const logged: string[] = [];
  bridge = new Bridge({ connect: plugin.connect, retryMs: 5, log: (line) => logged.push(line), ...o });
  bridge.open();
  return { plugin, logged };
};
afterEach(() => bridge.close());

describe("answers", () => {
  it("are kept until their arrival is told of, and not for ever", async () => {
    const { plugin } = open({ keptMs: 40 });
    let runs = 0;
    bridge.on("after", async () => ((runs += 1), {}));
    const after = (id: string) => plugin.request(id, "after", { ...call("a"), ok: true });
    const answers = (id: string) => plugin.got.filter((m) => m.t === "res" && m.id === id).length;
    after("1");
    await until(() => answers("1") === 1);
    after("1");
    await until(() => answers("1") === 2);
    expect(runs).toBe(1);
    plugin.say({ t: "got", id: "1" });
    after("1");
    await until(() => runs === 2);
    await new Promise((resolve) => setTimeout(resolve, 80));
    after("1");
    await until(() => runs === 3);
  });

  it("gives two requests at once their own answers, whichever is ready first", async () => {
    const { plugin } = open();
    bridge.on("judge", async ({ callId }) => {
      await new Promise((resolve) => setTimeout(resolve, callId === "a" ? 30 : 1));
      return { run: false, reason: callId };
    });
    plugin.request("1", "judge", call("a"));
    plugin.request("2", "judge", call("b"));
    await until(() => plugin.answer("1") && plugin.answer("2"));
    expect(plugin.answer("1")!.value.reason).toBe("a");
    expect(plugin.answer("2")!.value.reason).toBe("b");
    expect(plugin.got[0]!.id).toBe("2");
  });

  it("drops a malformed line, and logs it without its content", async () => {
    const { plugin, logged } = open();
    bridge.on("judge", async () => ({ run: false, reason: "later" }));
    plugin.say('{"t":"req","secret":"hunter2"');
    plugin.say({ t: "nonsense", secret: "hunter2" });
    plugin.request("1", "judge", call("a"));
    await until(() => plugin.answer("1"));
    expect(logged).toHaveLength(2);
    expect(logged.join()).not.toContain("hunter2");
  });

  it("refuses a call when judging is late, throws, has no judge or was not asked properly", async () => {
    const { plugin } = open({ judgeMs: 20 });
    plugin.request("none", "judge", call("a"));
    await until(() => plugin.answer("none"));
    bridge.on("judge", async ({ callId }) => {
      if (callId === "throws") throw new Error("x");
      return new Promise(() => undefined);
    });
    plugin.request("late", "judge", call("late"));
    plugin.request("throws", "judge", call("throws"));
    plugin.request("bad", "judge", { tool: 1 });
    await until(() => plugin.answer("late") && plugin.answer("throws") && plugin.answer("bad"));
    for (const id of ["none", "late", "throws", "bad"]) expect(plugin.answer(id)!.value.run).toBe(false);
    expect(plugin.answer("late")!.value.reason).toBe(NO_VERDICT);
  });

  it("asks the plugin, and gives up when it does not answer", async () => {
    const { plugin } = open({ askMs: 40 });
    const hello = bridge.ask("/f", "hello", { startId: "x" });
    await until(() => plugin.got.length === 1);
    plugin.say({ t: "ans", id: plugin.got[0]!.id, value: { version: "v" } });
    expect(await hello).toEqual({ version: "v" });
    await expect(bridge.ask("/f", "hello", {})).rejects.toThrow("did not answer");
  });
});

describe("a lost channel", () => {
  it("does not give a verdict that was asked for before", async () => {
    const { plugin } = open();
    let decide = () => undefined as void;
    bridge.on("judge", () => new Promise((resolve) => (decide = () => resolve({ run: true, ticket: "t" }))));
    plugin.request("1", "judge", call("a"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    plugin.drop();
    await until(() => plugin.joined === 2);
    decide();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(plugin.answer("1")).toBeUndefined();
  });

  it("goes on with a running command: the rest arrives once, and it ran once", async () => {
    const { plugin } = open();
    let runs = 0;
    let goOn = () => undefined as void;
    bridge.exec(async function* (): AsyncGenerator<ExecChunk> {
      runs += 1;
      yield { out: "one" };
      yield { out: "two" };
      await new Promise<void>((resolve) => (goOn = resolve));
      yield { out: "three" };
      yield { exit: 0 };
    });
    plugin.request("1", "exec", { ticket: "t" });
    await until(() => plugin.got.length === 2);
    plugin.drop();
    await until(() => plugin.joined === 2);
    plugin.got.length = 0;
    // The first piece had arrived, the second was lost on the way.
    plugin.say({ t: "resume", id: "1", count: 1 });
    await until(() => plugin.got.length === 1);
    goOn();
    await until(() => plugin.answer("1"));
    expect(plugin.got.filter((m) => m.t === "piece").map((m) => [m.n, m.value])).toEqual([[1, { out: "two" }], [2, { out: "three" }], [3, { exit: 0 }]]);
    expect(plugin.got.at(-1)).toMatchObject({ t: "res", id: "1" });
    expect(runs).toBe(1);
  });

  it("gives a finished tool's answer again without running it again, until its turn is over", async () => {
    const { plugin } = open();
    let runs = 0;
    bridge.on("tool", async () => ((runs += 1), { content: "done" }));
    plugin.request("1", "tool", { ticket: "t" });
    await until(() => plugin.answer("1"));
    plugin.drop();
    await until(() => plugin.joined === 2);
    plugin.got.length = 0;
    plugin.say({ t: "resume", id: "1", count: 0 });
    await until(() => plugin.answer("1"));
    expect(plugin.answer("1")!.value).toEqual({ content: "done" });
    expect(runs).toBe(1);
    bridge.forget(["1"]);
    plugin.got.length = 0;
    plugin.say({ t: "resume", id: "1", count: 0 });
    await until(() => plugin.answer("1"));
    // As after a restart of the daemon: this one knows nothing of the request.
    expect(plugin.answer("1")!.error).toBe(LOST_ANSWER);
  });
});

describe("output", () => {
  it("holds a command back while too much of its output has not arrived, and lets a verdict past", async () => {
    const { plugin } = open({ windowBytes: 1000 });
    let made = 0;
    bridge.exec(async function* (): AsyncGenerator<ExecChunk> {
      for (; made < 50; made += 1) yield { out: "x".repeat(400) };
      yield { exit: 0 };
    });
    bridge.on("judge", async () => ({ run: false, reason: "no" }));
    plugin.request("1", "exec", { ticket: "t" });
    await until(() => plugin.got.length === 3);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(plugin.got).toHaveLength(3);
    plugin.request("2", "judge", call("a"));
    await until(() => plugin.answer("2"));
    while (!plugin.answer("1")) {
      plugin.say({ t: "seen", id: "1", count: plugin.got.filter((m) => m.t === "piece").length });
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect(plugin.got.filter((m) => m.t === "piece").map((m) => m.n)).toEqual(Array.from({ length: 51 }, (_, n) => n));
    expect(plugin.got.at(-1)).toMatchObject({ t: "res", id: "1" });
  });

  it("ends a command whose turn is over, waiting or not, and keeps and sends nothing more of it", async () => {
    const { plugin } = open({ windowBytes: 1000 });
    let made = 0;
    let ended = false;
    bridge.exec(async function* (): AsyncGenerator<ExecChunk> {
      try {
        for (; made < 100_000; made += 1) yield { out: "x".repeat(400) };
      } finally {
        ended = true;
      }
    });
    plugin.request("1", "exec", { ticket: "t" });
    await until(() => plugin.got.length === 3);
    bridge.forget(["1"]);
    await until(() => ended);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(made).toBeLessThan(5);
    expect(plugin.got).toHaveLength(3);
  });

  it("ends a command that prints nothing when its turn is over", async () => {
    const { plugin } = open();
    let started = false;
    let killed = false;
    bridge.exec(async function* (_request, { signal }): AsyncGenerator<ExecChunk> {
      started = true;
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => ((killed = true), resolve())));
      yield { exit: 137 };
    });
    plugin.request("1", "exec", { ticket: "t" });
    await until(() => started);
    bridge.forget(["1"]);
    await until(() => killed);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(plugin.got).toHaveLength(0);
  });
});
