/**
 * The web app's server: Next, wrapped so one WebSocket path can be answered here. `/api/d/clots/<name>/browser/stream`
 * is the live view's screen; Next route handlers cannot upgrade a connection, so this file does. It checks the same
 * things the app's proxy and `lib/guard.ts` check, then bridges the frames to the daemon's own stream endpoint with
 * the shared secret. Every other upgrade (Next's HMR socket in development) goes to Next.
 *
 * Node runs this file directly (type stripping, no tsx): erasable syntax only, and relative imports name `.ts`.
 */
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { bareHost, checkAccess } from "./lib/access.ts";

/** Ping each hop this often, and drop a socket that misses two pongs (the daemon's `PING_MS`). */
export const PING_MS = 20_000;
const HIGH_WATER = 1024 * 1024;
const LOW_WATER = 256 * 1024;
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;

/** The one path this server answers itself. */
export const STREAM_PATH = /^\/api\/d\/clots\/([^/]+)\/browser\/stream$/;

export interface Identity {
  owner: string | undefined;
  serveHost: string | undefined;
}

export interface UpgradeDeps {
  /** The owner and serve host (`lib/identity.ts` does this for the app; it is `server-only`, so not importable here). */
  identity(): Promise<Identity>;
  /** Development only: the login a request without `Tailscale-User-Login` is taken to come from. */
  devLogin(): string | undefined;
  /** The daemon's UI API origin, e.g. `http://127.0.0.1:8788`. */
  daemonUrl(): string;
  /** The shared secret. */
  secret(): string;
  /** Next's own upgrade handler, for everything that is not the stream. */
  next(req: http.IncomingMessage, socket: Duplex, head: Buffer): void | Promise<void>;
  pingMs?: number;
}

const TEXT: Record<number, string> = { 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 409: "Conflict", 502: "Bad Gateway", 503: "Service Unavailable" };

function refuse(socket: Duplex, status: number, message: string): void {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${status} ${TEXT[status] ?? "Error"}\r\nconnection: close\r\ncache-control: no-store\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(message)}\r\n\r\n${message}`);
}

const header = (req: http.IncomingMessage, name: string): string | null => {
  const value = req.headers[name];
  return value === undefined ? null : Array.isArray(value) ? (value[0] ?? null) : value;
};

/**
 * The checks the proxy and `guard()` make for a request that changes something, applied to the upgrade: the owner
 * through the serve host, not marked cross-site, and an Origin that is this site (Tailscale's identity headers
 * arrive on any page's request, so without the Origin check another site could open the stream).
 */
export async function checkUpgrade(req: http.IncomingMessage, deps: Pick<UpgradeDeps, "identity" | "devLogin">): Promise<{ ok: true } | { ok: false; status: number; reason: string }> {
  const identity = await deps.identity();
  const access = checkAccess({ headers: { get: (name: string) => header(req, name.toLowerCase()) }, owner: identity.owner, serveHost: identity.serveHost, devLogin: deps.devLogin() });
  if (!access.ok) return { ok: false, status: access.status, reason: access.reason };
  if (header(req, "sec-fetch-site") === "cross-site") return { ok: false, status: 403, reason: "cross-site request" };
  const origin = header(req, "origin");
  let originHost: string | undefined;
  let originAuthority: string | undefined;
  try {
    const url = origin === null ? undefined : new URL(origin);
    originHost = url?.hostname.toLowerCase();
    originAuthority = url?.host.toLowerCase();
  } catch {
    originHost = undefined;
  }
  // The host and the port: another port on the same host is another site.
  if (originHost === undefined || originHost !== identity.serveHost?.toLowerCase() || bareHost(header(req, "host")) !== originHost || originAuthority !== header(req, "host")?.toLowerCase()) return { ok: false, status: 403, reason: "the request did not come from this site" };
  return { ok: true };
}

/** A close code that may be sent (1005, 1006 and 1015 are reserved for the receiver). */
const sendable = (code: number): number => (code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 && code !== 1015 ? code : 1000);

/** Pings on a timer and terminates the socket after two missed pongs. */
function keepAlive(ws: WebSocket, ms: number): () => void {
  let missed = 0;
  ws.on("pong", () => {
    missed = 0;
  });
  const timer = setInterval(() => {
    if (missed >= 2) return ws.terminate();
    missed += 1;
    ws.ping();
  }, ms);
  timer.unref();
  return () => clearInterval(timer);
}

/** Sends `data` on `to` as it arrives on `from`, pausing `from` while `to` has too much queued. */
function pipe(from: WebSocket, to: WebSocket): void {
  from.on("message", (data, isBinary) => {
    if (!isBinary || to.readyState !== WebSocket.OPEN) return;
    to.send(data, { binary: true }, () => {
      if (to.bufferedAmount < LOW_WATER) from.resume();
    });
    if (to.bufferedAmount > HIGH_WATER) from.pause();
  });
}

/** Opens the daemon's stream for a Clot; resolves with the open socket or the HTTP status the daemon refused with. */
function openUpstream(url: string, secret: string): Promise<{ ws: WebSocket } | { status: number }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers: { "x-clots-ui-secret": secret }, handshakeTimeout: 10_000, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false });
    ws.once("open", () => resolve({ ws }));
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 502 });
    });
    ws.once("error", () => resolve({ status: 502 }));
  });
}

/** The server's `upgrade` listener. */
export function createUpgradeHandler(deps: UpgradeDeps): (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false });
  const pingMs = deps.pingMs ?? PING_MS;

  async function stream(req: http.IncomingMessage, socket: Duplex, head: Buffer, name: string): Promise<void> {
    if (req.method !== "GET") return refuse(socket, 400, "Not a WebSocket request.");
    const checked = await checkUpgrade(req, deps);
    if (!checked.ok) return refuse(socket, checked.status === 503 ? 503 : 403, checked.reason);
    let slug: string;
    try {
      slug = decodeURIComponent(name);
    } catch {
      return refuse(socket, 400, "Bad Clot name.");
    }
    const daemon = new URL(deps.daemonUrl());
    daemon.protocol = daemon.protocol === "https:" ? "wss:" : "ws:";
    daemon.pathname = `/api/v1/clots/${encodeURIComponent(slug)}/browser/stream`;
    const upstream = await openUpstream(daemon.toString(), deps.secret());
    if ("status" in upstream) return refuse(socket, upstream.status === 404 || upstream.status === 409 ? upstream.status : 502, "The browser's screen is not available.");
    const up = upstream.ws;
    if (socket.destroyed) return up.terminate();
    // A handshake the WebSocket server refuses never installs the bridge's close handlers: the daemon's stream goes with the socket.
    socket.once("close", () => up.terminate());
    wss.handleUpgrade(req, socket as import("node:net").Socket, head, (client) => {
      const stops = [keepAlive(client, pingMs), keepAlive(up, pingMs)];
      let done = false;
      const end = (code: number) => {
        if (done) return;
        done = true;
        for (const stop of stops) stop();
        for (const ws of [client, up]) {
          if (ws.readyState === WebSocket.OPEN) ws.close(sendable(code));
          setTimeout(() => ws.terminate(), 2_000).unref();
        }
      };
      pipe(client, up);
      pipe(up, client);
      client.on("close", (code) => end(code));
      up.on("close", (code) => end(code));
      client.on("error", () => end(1011));
      up.on("error", () => end(1011));
    });
  }

  return (req, socket, head) => {
    socket.on("error", () => {});
    let pathname = "";
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      return refuse(socket, 400, "Bad request.");
    }
    const match = STREAM_PATH.exec(pathname);
    if (match === null) {
      void Promise.resolve(deps.next(req, socket, head)).catch(() => socket.destroy());
      return;
    }
    stream(req, socket, head, match[1]!).catch((error) => {
      console.error("[web] a stream upgrade failed:", error);
      refuse(socket, 502, "Something went wrong.");
    });
  };
}

const IDENTITY_TTL_MS = 60_000;

/** The owner and serve host, as `lib/identity.ts` reads them: a development override, else the daemon, kept for a minute. Unknown fails closed. */
export function identityReader(env: NodeJS.ProcessEnv = process.env, fetcher: typeof fetch = fetch): () => Promise<Identity> {
  let cached: { at: number; value: Identity } | undefined;
  return async () => {
    if (env.NODE_ENV !== "production" && env.CLOTS_UI_DEV_OWNER !== undefined) return { owner: env.CLOTS_UI_DEV_OWNER, serveHost: env.CLOTS_UI_DEV_HOST };
    if (cached && Date.now() - cached.at < IDENTITY_TTL_MS) return cached.value;
    try {
      const res = await fetcher(`${env.CLOTS_DAEMON_URL ?? "http://127.0.0.1:8788"}/api/v1/identity`, { headers: { "x-clots-ui-secret": env.CLOTS_UI_SECRET ?? "" }, cache: "no-store", signal: AbortSignal.timeout(3000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as Identity;
      cached = { at: Date.now(), value: { owner: body.owner, serveHost: body.serveHost } };
      return cached.value;
    } catch {
      if (cached && Date.now() - cached.at < 5 * IDENTITY_TTL_MS) return cached.value;
      return { owner: undefined, serveHost: undefined };
    }
  };
}

function option(args: string[], names: string[], fallback: string): string {
  const i = args.findIndex((a) => names.includes(a));
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1]! : fallback;
}

/** `node server.mts [--dev] [-H host] [-p port]`: what `next dev` and `next start` took. */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dev = args.includes("--dev");
  const host = option(args, ["-H", "--hostname"], "127.0.0.1");
  const port = Number(option(args, ["-p", "--port"], "3000"));
  // Next reads NODE_ENV at import; `next dev` and `next start` set it, so this does too.
  (process.env as Record<string, string>).NODE_ENV = dev ? "development" : "production";
  const { default: next } = await import("next");
  // Next adds its own `upgrade` listener to the server it is given (or, without one, to the first request's server),
  // which would also run on the stream. It gets a server nobody listens on, and is called for the other upgrades below.
  const app = next({ dev, dir: import.meta.dirname, hostname: host, port, httpServer: http.createServer() });
  await app.prepare();
  const handle = app.getRequestHandler();
  // `app.getUpgradeHandler()` is a no-op on the custom-server wrapper (Next 16.4); the handler Next itself attaches to a
  // server it is given (HMR in development) is this property, so it is the one called here.
  const upgradeNext = (app as unknown as { upgradeHandler?: ReturnType<typeof app.getUpgradeHandler> }).upgradeHandler ?? app.getUpgradeHandler();
  // The environment is complete once Next has loaded its config (the repository's `.env`): read it on each use.
  const server = http.createServer((req, res) => void handle(req, res));
  server.on(
    "upgrade",
    createUpgradeHandler({
      identity: identityReader(),
      devLogin: () => (process.env.NODE_ENV !== "production" ? process.env.CLOTS_UI_DEV_OWNER : undefined),
      daemonUrl: () => process.env.CLOTS_DAEMON_URL ?? "http://127.0.0.1:8788",
      secret: () => process.env.CLOTS_UI_SECRET ?? "",
      next: (req, socket, head) => upgradeNext(req, socket, head),
    }),
  );
  server.listen(port, host, () => console.log(`> Ready on http://${host}:${port} (${dev ? "development" : "production"})`));
  const stop = () => {
    server.close();
    server.closeAllConnections();
    process.exit(0);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
