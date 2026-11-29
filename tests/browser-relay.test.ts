import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { registerBrowserStream, RfbInputFilter } from "../src/browser/relay.js";
import { EventBus } from "../src/ui-api/events.js";
import { UiApi } from "../src/ui-api/server.js";

const SECRET = "relay-secret";

// RFB client messages as noVNC sends them.
const handshake = () => Buffer.concat([Buffer.from("RFB 003.008\n"), Buffer.from([1]), Buffer.from([1])]);
const keyEvent = () => Buffer.from([4, 1, 0, 0, 0, 0, 0, 65]);
const qemuKey = () => Buffer.from([255, 0, 0, 1, 0, 0, 0, 38, 0, 0, 0, 30]);
const pointer = () => Buffer.from([5, 1, 0, 10, 0, 20]);
const fbRequest = () => Buffer.from([3, 1, 0, 0, 0, 0, 5, 0, 3, 32]);
const setPixelFormat = () => Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.alloc(16, 7)]);
const setEncodings = (n: number) => Buffer.concat([Buffer.from([2, 0, 0, n]), Buffer.alloc(4 * n, 9)]);
const continuous = () => Buffer.from([150, 1, 0, 0, 0, 0, 5, 0, 3, 32]);
const fence = (payload: string) => Buffer.concat([Buffer.from([248, 0, 0, 0, 0, 0, 0, 1, payload.length]), Buffer.from(payload)]);
const xvp = () => Buffer.from([250, 0, 1, 2]);
const desktopSize = () => Buffer.concat([Buffer.from([251, 0, 5, 0, 3, 32, 1, 0]), Buffer.alloc(16, 1)]);
function cutText(text: string): Buffer {
  const body = Buffer.from(text);
  const head = Buffer.alloc(8);
  head[0] = 6;
  head.writeInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}
/** ClientCutText with a negative length: the extended clipboard. `flags` is the flags word, `rest` the bytes after it. */
function extClipboard(flags: number, rest = Buffer.alloc(4, 2)): Buffer {
  const head = Buffer.alloc(12);
  head[0] = 6;
  head.writeInt32BE(-(4 + rest.length), 4);
  head.writeUInt32BE(flags >>> 0, 8);
  return Buffer.concat([head, rest]);
}
const CAPS = 1 << 24;
const PROVIDE = 1 << 28;
const FORMAT_TEXT = 1;

const concat = (parts: Buffer[]) => Buffer.concat(parts);

describe("RfbInputFilter", () => {
  const filterOf = (can: () => boolean) => {
    const f = new RfbInputFilter(can);
    expect(concat(f.push(handshake()))).toEqual(handshake());
    return f;
  };

  it("passes the handshake through untouched, however it is split", () => {
    const f = new RfbInputFilter(() => false);
    const hs = handshake();
    const out = concat([...f.push(hs.subarray(0, 5)), ...f.push(hs.subarray(5, 13)), ...f.push(hs.subarray(13))]);
    expect(out).toEqual(hs);
    expect(f.closed).toBe(false);
  });

  it("drops key, pointer, extended key and clipboard messages while control is the Clot's", () => {
    const f = filterOf(() => false);
    for (const m of [keyEvent(), qemuKey(), pointer(), cutText("secret text"), cutText(""), extClipboard(PROVIDE | FORMAT_TEXT, Buffer.from("zlib data here"))]) expect(concat(f.push(m))).toEqual(Buffer.alloc(0));
    expect(f.closed).toBe(false);
    // The stream stays in step: a message after the dropped ones still arrives whole.
    expect(concat(f.push(fbRequest()))).toEqual(fbRequest());
  });

  it("always forwards the extended clipboard capability announcement", () => {
    const f = filterOf(() => false);
    const caps = extClipboard(CAPS | FORMAT_TEXT, Buffer.from([0, 0, 0xff, 0xff]));
    expect(concat(f.push(caps))).toEqual(caps);
    // Caps together with a provide action is clipboard data, not an announcement.
    expect(concat(f.push(extClipboard(CAPS | PROVIDE | FORMAT_TEXT)))).toEqual(Buffer.alloc(0));
    // A request or peek is not the announcement either.
    expect(concat(f.push(extClipboard((1 << 25) | FORMAT_TEXT)))).toEqual(Buffer.alloc(0));
  });

  it("forwards every input message while control is the user's", () => {
    const f = filterOf(() => true);
    for (const m of [keyEvent(), qemuKey(), pointer(), cutText("paste me"), extClipboard(PROVIDE | FORMAT_TEXT)]) expect(concat(f.push(m))).toEqual(m);
    expect(f.closed).toBe(false);
  });

  it("always forwards the display messages, with their own lengths", () => {
    const f = filterOf(() => false);
    for (const m of [setPixelFormat(), setEncodings(0), setEncodings(7), fbRequest(), continuous(), fence(""), fence("abcde"), xvp(), desktopSize()]) expect(concat(f.push(m))).toEqual(m);
    expect(f.closed).toBe(false);
  });

  it("closes on a message type it does not know, and forwards nothing after it", () => {
    const f = filterOf(() => true);
    const out = concat(f.push(Buffer.concat([fbRequest(), Buffer.from([99, 1, 2, 3]), keyEvent()])));
    expect(out).toEqual(fbRequest());
    expect(f.closed).toBe(true);
    expect(f.push(keyEvent())).toEqual([]);
  });

  it("closes on a clipboard message that claims to be enormous", () => {
    const f = filterOf(() => true);
    const head = Buffer.alloc(8);
    head[0] = 6;
    head.writeInt32BE(0x7fffffff, 4);
    f.push(head);
    expect(f.closed).toBe(true);
  });

  it("parses a stream cut at every possible point, byte by byte and in two halves", () => {
    const stream = Buffer.concat([handshake(), setPixelFormat(), setEncodings(3), keyEvent(), fbRequest(), cutText("hello there"), qemuKey(), pointer(), extClipboard(CAPS | FORMAT_TEXT), fence("xy"), desktopSize(), xvp(), continuous()]);
    const expected = Buffer.concat([handshake(), setPixelFormat(), setEncodings(3), fbRequest(), extClipboard(CAPS | FORMAT_TEXT), fence("xy"), desktopSize(), xvp(), continuous()]);
    // One byte at a time.
    const bytewise = new RfbInputFilter(() => false);
    const a: Buffer[] = [];
    for (let i = 0; i < stream.length; i++) a.push(...bytewise.push(stream.subarray(i, i + 1)));
    expect(concat(a)).toEqual(expected);
    // Every two-way split.
    for (let cut = 1; cut < stream.length; cut++) {
      const f = new RfbInputFilter(() => false);
      const got = concat([...f.push(stream.subarray(0, cut)), ...f.push(stream.subarray(cut))]);
      expect(got, `cut at ${cut}`).toEqual(expected);
    }
  });

  it("reads control at the start of every message, so a change applies to the next message at once", () => {
    let can = false;
    const f = filterOf(() => can);
    expect(concat(f.push(keyEvent()))).toEqual(Buffer.alloc(0));
    can = true;
    expect(concat(f.push(keyEvent()))).toEqual(keyEvent());
    can = false;
    expect(concat(f.push(pointer()))).toEqual(Buffer.alloc(0));
  });

  it("keeps dropping a long clipboard that began while control was the Clot's, even if control changes midway", () => {
    let can = false;
    const f = filterOf(() => can);
    const msg = cutText("x".repeat(1000));
    expect(concat(f.push(msg.subarray(0, 500)))).toEqual(Buffer.alloc(0));
    can = true;
    expect(concat(f.push(msg.subarray(500)))).toEqual(Buffer.alloc(0));
    expect(concat(f.push(fbRequest()))).toEqual(fbRequest());
  });
});

/** A fake RFB server: records what the client sends, and can send bytes back. */
async function fakeRfb() {
  const received: Buffer[] = [];
  const sockets: net.Socket[] = [];
  const state = { closed: 0 };
  const server = net.createServer((s) => {
    sockets.push(s);
    s.write(Buffer.from("RFB 003.008\n"));
    s.on("data", (d: Buffer) => received.push(d));
    s.on("close", () => (state.closed += 1));
    s.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  return { port, received: () => Buffer.concat(received), sockets, state, close: () => new Promise<void>((r) => (sockets.forEach((s) => s.destroy()), server.close(() => r()))) };
}

const until = async (check: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe("browser stream relay", () => {
  let api: UiApi | undefined;
  let rfb: Awaited<ReturnType<typeof fakeRfb>> | undefined;
  const clients: WebSocket[] = [];
  afterEach(async () => {
    for (const c of clients.splice(0)) c.terminate();
    await api?.close();
    await rfb?.close();
    api = undefined;
    rfb = undefined;
  });

  async function setup(o: { running?: boolean; pingMs?: number; known?: string[] } = {}) {
    rfb = await fakeRfb();
    const control = { user: false };
    const events: string[] = [];
    api = new UiApi({ secret: () => SECRET, bus: new EventBus("boot", 5) });
    registerBrowserStream(
      api,
      {
        ports: async () => ({ vnc: rfb!.port }),
        running: () => o.running ?? true,
        canInput: () => control.user,
        socketOpened: (c) => events.push(`open:${c}`),
        socketClosed: (c) => events.push(`close:${c}`),
        knowsClot: (s) => (o.known ?? ["home"]).includes(s),
      },
      { pingMs: o.pingMs },
    );
    const port = ((await api.listen(0)) as import("node:http").Server).address() as net.AddressInfo;
    const url = (slug = "home") => `ws://127.0.0.1:${port.port}/api/v1/clots/${slug}/browser/stream`;
    const connect = (slug = "home", headers: Record<string, string> | null = { "x-clots-ui-secret": SECRET }, opts: ConstructorParameters<typeof WebSocket>[2] = {}) => {
      const ws = new WebSocket(url(slug), { headers: headers ?? {}, ...opts });
      clients.push(ws);
      return ws;
    };
    return { control, events, connect, rfb: rfb! };
  }

  /** The HTTP status a refused upgrade answered, or "open". */
  const outcome = (ws: WebSocket) =>
    new Promise<number | "open">((resolve) => {
      ws.once("open", () => resolve("open"));
      ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.once("error", () => {});
    });
  const opened = (ws: WebSocket) => new Promise<void>((resolve, reject) => (ws.once("open", () => resolve()), ws.once("error", reject)));

  it("refuses an upgrade without the secret, or with a wrong one", async () => {
    const { connect, events } = await setup();
    expect(await outcome(connect("home", null))).toBe(401);
    expect(await outcome(connect("home", { "x-clots-ui-secret": "nope" }))).toBe(401);
    expect(events).toEqual([]);
  });

  it("refuses an unknown Clot, a browser that is not running, and an unreachable screen", async () => {
    const unknown = await setup();
    expect(await outcome(unknown.connect("ghost"))).toBe(404);
    await api?.close();
    await rfb?.close();
    const stopped = await setup({ running: false });
    expect(await outcome(stopped.connect())).toBe(409);
    await api?.close();
    const dead = await setup();
    await dead.rfb.close();
    expect(await outcome(dead.connect())).toBe(502);
    expect(dead.events).toEqual([]);
  });

  it("bridges both ways, and applies the input filter live as control changes", async () => {
    const { connect, control, events, rfb } = await setup();
    const ws = connect();
    const fromServer: Buffer[] = [];
    ws.on("message", (d: Buffer) => fromServer.push(d));
    await opened(ws);
    expect(events).toEqual(["open:home"]);
    await until(() => Buffer.concat(fromServer).toString() === "RFB 003.008\n");

    // The handshake goes through; split across frames.
    const hs = handshake();
    ws.send(hs.subarray(0, 7));
    ws.send(hs.subarray(7));
    // Control is the Clot's: input is dropped, the rest arrives.
    ws.send(Buffer.concat([keyEvent(), qemuKey(), pointer(), cutText("nope")]));
    const caps = extClipboard(CAPS | FORMAT_TEXT, Buffer.from([0, 0, 0xff, 0xff]));
    ws.send(caps);
    ws.send(fbRequest());
    await until(() => rfb.received().length >= hs.length + caps.length + fbRequest().length);
    expect(rfb.received()).toEqual(Buffer.concat([hs, caps, fbRequest()]));

    // The user takes control: no reconnect, the next message gets through.
    control.user = true;
    ws.send(qemuKey());
    ws.send(pointer());
    await until(() => rfb.received().length >= hs.length + caps.length + fbRequest().length + 12 + 6);
    expect(rfb.received().subarray(hs.length + caps.length + fbRequest().length)).toEqual(Buffer.concat([qemuKey(), pointer()]));

    // And back again.
    control.user = false;
    ws.send(keyEvent());
    ws.send(fbRequest());
    const total = hs.length + caps.length + fbRequest().length + 18 + fbRequest().length;
    await until(() => rfb.received().length >= total);
    expect(rfb.received().length).toBe(total);

    // The server's bytes reach the client.
    rfb.sockets[0]!.write(Buffer.from([1, 2, 3, 4]));
    await until(() => Buffer.concat(fromServer).length === 12 + 4);
    expect(Buffer.concat(fromServer).subarray(12)).toEqual(Buffer.from([1, 2, 3, 4]));
  });

  it("closes the connection on an unknown message type, and tells the idle timer once", async () => {
    const { connect, events, rfb } = await setup();
    const ws = connect();
    await opened(ws);
    const closed = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
    ws.send(Buffer.concat([handshake(), Buffer.from([77, 0, 0, 0])]));
    expect(await closed).toBe(1008);
    await until(() => rfb.state.closed === 1);
    expect(events).toEqual(["open:home", "close:home"]);
  });

  it("closes the browser side when the client goes, and the client when the browser side goes", async () => {
    const first = await setup();
    const ws = first.connect();
    await opened(ws);
    ws.close();
    await until(() => first.rfb.state.closed === 1);
    await until(() => first.events.length === 2);
    expect(first.events).toEqual(["open:home", "close:home"]);
    await api?.close();
    await first.rfb.close();

    const second = await setup();
    const ws2 = second.connect();
    await opened(ws2);
    const closed = new Promise<void>((resolve) => ws2.once("close", () => resolve()));
    await until(() => second.rfb.sockets.length === 1);
    second.rfb.sockets[0]!.destroy();
    await closed;
    await until(() => second.events.length === 2);
    expect(second.events).toEqual(["open:home", "close:home"]);
  });

  it("drops a client that misses two pongs, and keeps one that answers", async () => {
    const quiet = await setup({ pingMs: 40 });
    // A client that never answers pings (`autoPong: false`).
    const mute = quiet.connect("home", { "x-clots-ui-secret": SECRET }, { autoPong: false } as never);
    await opened(mute);
    const gone = new Promise<void>((resolve) => mute.once("close", () => resolve()));
    await gone;
    await until(() => quiet.events.includes("close:home"));
    await api?.close();
    await quiet.rfb.close();

    const lively = await setup({ pingMs: 40 });
    const ws = lively.connect();
    await opened(ws);
    await new Promise((r) => setTimeout(r, 400));
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(lively.events).toEqual(["open:home"]);
  });

  it("applies backpressure: a flood from the browser side does not lose bytes", async () => {
    const { connect, rfb } = await setup();
    const ws = connect();
    let got = 0;
    ws.on("message", (d: Buffer) => (got += d.length));
    await opened(ws);
    await until(() => rfb.sockets.length === 1);
    const chunk = Buffer.alloc(256 * 1024, 5);
    for (let i = 0; i < 40; i++) rfb.sockets[0]!.write(chunk);
    await until(() => got === 12 + 40 * chunk.length, 10_000);
  });
});
