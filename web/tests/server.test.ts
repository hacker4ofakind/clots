import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { createUpgradeHandler, identityReader, type UpgradeDeps } from "../server.mts";

const SERVE_HOST = "box.tail1234.ts.net";
const OWNER = "me@example.com";
const good = { host: SERVE_HOST, "tailscale-user-login": OWNER };
const goodOrigin = `https://${SERVE_HOST}`;

interface Harness {
  port: number;
  /** What reached the fake daemon. */
  daemon: { requests: { url: string; secret: string | undefined }[]; messages: Buffer[]; sockets: WebSocket[]; refuse: number | undefined };
  /** Upgrades handed to Next. */
  next: string[];
  connect(o?: { headers?: Record<string, string | undefined>; origin?: string | null; path?: string }): WebSocket;
}

const open: { close(): unknown }[] = [];
const sockets: WebSocket[] = [];
afterEach(() => {
  for (const s of sockets.splice(0)) s.terminate();
  for (const o of open.splice(0)) o.close();
});

async function start(o: { identity?: UpgradeDeps["identity"]; pingMs?: number } = {}): Promise<Harness> {
  // The fake daemon: a WebSocket server that echoes frames with a prefix.
  const daemon: Harness["daemon"] = { requests: [], messages: [], sockets: [], refuse: undefined };
  const daemonServer = http.createServer();
  const daemonWss = new WebSocketServer({ noServer: true });
  daemonServer.on("upgrade", (req, socket, head) => {
    daemon.requests.push({ url: req.url ?? "", secret: req.headers["x-clots-ui-secret"] as string | undefined });
    if (daemon.refuse !== undefined) return void socket.end(`HTTP/1.1 ${daemon.refuse} X\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`);
    daemonWss.handleUpgrade(req, socket, head, (ws) => {
      daemon.sockets.push(ws);
      ws.on("message", (d: Buffer) => {
        daemon.messages.push(d);
        ws.send(Buffer.concat([Buffer.from("echo:"), d]), { binary: true });
      });
    });
  });
  await new Promise<void>((r) => daemonServer.listen(0, "127.0.0.1", r));
  open.push({ close: () => (daemonServer.closeAllConnections(), daemonServer.close()) });
  const daemonPort = (daemonServer.address() as AddressInfo).port;

  const next: string[] = [];
  const handler = createUpgradeHandler({
    identity: o.identity ?? (async () => ({ owner: OWNER, serveHost: SERVE_HOST })),
    devLogin: () => undefined,
    daemonUrl: () => `http://127.0.0.1:${daemonPort}`,
    secret: () => "web-secret",
    next: (req, socket: Duplex) => {
      next.push(req.url ?? "");
      socket.destroy();
    },
    pingMs: o.pingMs,
  });
  const web = http.createServer();
  web.on("upgrade", handler);
  await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
  open.push({ close: () => (web.closeAllConnections(), web.close()) });
  const port = (web.address() as AddressInfo).port;

  const connect: Harness["connect"] = (c = {}) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries({ ...good, ...c.headers })) if (v !== undefined) headers[k] = v;
    const ws = new WebSocket(`ws://127.0.0.1:${port}${c.path ?? "/api/d/clots/home/browser/stream"}`, { headers, ...(c.origin === null ? {} : { origin: c.origin ?? goodOrigin }) });
    sockets.push(ws);
    return ws;
  };
  return { port, daemon, next, connect };
}

const outcome = (ws: WebSocket) =>
  new Promise<number | "open">((resolve) => {
    ws.once("open", () => resolve("open"));
    ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
    ws.once("error", () => resolve(0));
  });

describe("web server stream upgrade", () => {
  it("refuses an upgrade that fails the access check, and never reaches the daemon", async () => {
    const h = await start();
    // Another login, no login, the wrong host.
    expect(await outcome(h.connect({ headers: { "tailscale-user-login": "x@example.com" } }))).toBe(403);
    expect(await outcome(h.connect({ headers: { "tailscale-user-login": undefined } }))).toBe(403);
    expect(await outcome(h.connect({ headers: { host: "evil.example.com" }, origin: "https://evil.example.com" }))).toBe(403);
    expect(h.daemon.requests).toEqual([]);
  });

  it("refuses with 503 when no owner is set, and when the identity is unknown", async () => {
    const h = await start({ identity: async () => ({ owner: undefined, serveHost: undefined }) });
    expect(await outcome(h.connect())).toBe(503);
    expect(h.daemon.requests).toEqual([]);
  });

  it("refuses a cross-site upgrade and one with a missing or foreign Origin", async () => {
    const h = await start();
    expect(await outcome(h.connect({ headers: { "sec-fetch-site": "cross-site" } }))).toBe(403);
    expect(await outcome(h.connect({ origin: "https://evil.example.com" }))).toBe(403);
    expect(await outcome(h.connect({ origin: null }))).toBe(403);
    expect(h.daemon.requests).toEqual([]);
  });

  it("bridges frames both ways to the daemon with the shared secret", async () => {
    const h = await start();
    const ws = h.connect();
    const got: Buffer[] = [];
    ws.on("message", (d: Buffer) => got.push(d));
    expect(await outcome(ws)).toBe("open");
    ws.send(Buffer.from([1, 2, 3]));
    await until(() => got.length === 1);
    expect(got[0]).toEqual(Buffer.concat([Buffer.from("echo:"), Buffer.from([1, 2, 3])]));
    expect(h.daemon.requests).toEqual([{ url: "/api/v1/clots/home/browser/stream", secret: "web-secret" }]);
    // The daemon pushing bytes reaches the browser.
    h.daemon.sockets[0]!.send(Buffer.from("screen"), { binary: true });
    await until(() => got.length === 2);
    expect(got[1]!.toString()).toBe("screen");
  });

  it("encodes the Clot name it forwards", async () => {
    const h = await start();
    const ws = h.connect({ path: "/api/d/clots/a%20b/browser/stream" });
    expect(await outcome(ws)).toBe("open");
    expect(h.daemon.requests[0]!.url).toBe("/api/v1/clots/a%20b/browser/stream");
  });

  it("closes the browser side when the daemon side closes, and the daemon side when the browser leaves", async () => {
    const h = await start();
    const ws = h.connect();
    await outcome(ws);
    await until(() => h.daemon.sockets.length === 1);
    const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
    h.daemon.sockets[0]!.close(1000);
    await closed;

    const again = h.connect();
    await outcome(again);
    await until(() => h.daemon.sockets.length === 2);
    again.close();
    await until(() => h.daemon.sockets[1]!.readyState === WebSocket.CLOSED);
  });

  it("answers the daemon's refusal: a Clot it does not know, a browser not running, anything else as a bad gateway", async () => {
    const h = await start();
    h.daemon.refuse = 404;
    expect(await outcome(h.connect())).toBe(404);
    h.daemon.refuse = 409;
    expect(await outcome(h.connect())).toBe(409);
    h.daemon.refuse = 401;
    expect(await outcome(h.connect())).toBe(502);
  });

  it("drops a browser that stops answering pings", async () => {
    const h = await start({ pingMs: 40 });
    const ws = h.connect();
    await outcome(ws);
    // Stop the client answering by pausing its socket: pings queue unread.
    ws.pause();
    await until(() => h.daemon.sockets[0]!.readyState === WebSocket.CLOSED || h.daemon.sockets[0]!.readyState === WebSocket.CLOSING, 5000);
  });

  it("hands every other upgrade to Next, untouched (HMR in development)", async () => {
    const h = await start();
    const ws = h.connect({ path: "/_next/webpack-hmr?id=1" });
    await outcome(ws);
    const hmr = h.connect({ path: "/_next/hmr" });
    await outcome(hmr);
    const near = h.connect({ path: "/api/d/clots/home/browser/stream/extra" });
    await outcome(near);
    expect(h.next).toEqual(["/_next/webpack-hmr?id=1", "/_next/hmr", "/api/d/clots/home/browser/stream/extra"]);
    expect(h.daemon.requests).toEqual([]);
  });
});

describe("identityReader", () => {
  it("takes the development override, otherwise asks the daemon once a minute, and fails closed", async () => {
    expect(await identityReader({ NODE_ENV: "development", CLOTS_UI_DEV_OWNER: "o@x", CLOTS_UI_DEV_HOST: "localhost" } as NodeJS.ProcessEnv)()).toEqual({ owner: "o@x", serveHost: "localhost" });
    let calls = 0;
    const fetcher = (async () => {
      calls += 1;
      return Response.json({ owner: "a@b", serveHost: "h.ts.net" });
    }) as unknown as typeof fetch;
    const read = identityReader({ NODE_ENV: "production", CLOTS_UI_DEV_OWNER: "ignored" } as NodeJS.ProcessEnv, fetcher);
    expect(await read()).toEqual({ owner: "a@b", serveHost: "h.ts.net" });
    await read();
    expect(calls).toBe(1);
    const down = identityReader({ NODE_ENV: "production" } as NodeJS.ProcessEnv, (async () => {
      throw new Error("down");
    }) as typeof fetch);
    expect(await down()).toEqual({ owner: undefined, serveHost: undefined });
  });
});

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}
