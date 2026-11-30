import net from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { rejectUpgrade, type UiApi } from "../ui-api/server.js";
import { PING_MS } from "./limits.js";

/** The client's side of the RFB handshake with `SecurityTypes=None`: ProtocolVersion (12), the security type chosen (1), ClientInit (1). */
const HANDSHAKE_BYTES = 12 + 1 + 1;
/** A client message longer than this closes the connection (a pasted clipboard is the only long one). */
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
/** ClientCutText with a negative length is the extended clipboard; its flags word's action bits say what it is. */
const EXT_CLIPBOARD_ACTIONS = 0xff000000;
const EXT_CLIPBOARD_CAPS = 1 << 24;

type Plan = { need: number } | { total: number; input: boolean } | "close";

/**
 * What the client says to the VNC server is the only way to type or click in the Clot's browser, so the relay reads
 * it as a byte stream (messages arrive split across WebSocket frames and TCP chunks) and drops the input messages
 * unless `canInput()` says the user has control. `canInput` is read at the start of every message, so a change
 * takes effect with no reconnect. The handshake passes through untouched. A message type it does not know closes the
 * connection, since its length is unknown and it could hide input.
 */
export class RfbInputFilter {
  closed = false;
  private handshakeLeft = HANDSHAKE_BYTES;
  private head = Buffer.alloc(0);
  private passLeft = 0;
  private skipLeft = 0;

  constructor(private canInput: () => boolean) {}

  /** The length of the message that starts with `head`, or how many header bytes are needed to know it. */
  private plan(head: Buffer): Plan {
    const type = head[0]!;
    switch (type) {
      case 0: // SetPixelFormat
        return { total: 20, input: false };
      case 2: // SetEncodings
        return head.length < 4 ? { need: 4 } : { total: 4 + 4 * head.readUInt16BE(2), input: false };
      case 3: // FramebufferUpdateRequest
      case 150: // EnableContinuousUpdates
        return { total: 10, input: false };
      case 4: // KeyEvent
        return { total: 8, input: true };
      case 5: // PointerEvent
        return { total: 6, input: true };
      case 6: {
        // ClientCutText
        if (head.length < 8) return { need: 8 };
        const length = head.readInt32BE(4);
        const size = Math.abs(length);
        if (size > MAX_MESSAGE_BYTES) return "close";
        if (length >= 0 || size < 4) return { total: 8 + size, input: true };
        // Extended clipboard: only the capability announcement (no clipboard data) is always let through.
        if (head.length < 12) return { need: 12 };
        const flags = head.readUInt32BE(8);
        return { total: 8 + size, input: (flags & EXT_CLIPBOARD_ACTIONS) !== EXT_CLIPBOARD_CAPS };
      }
      case 248: // Fence
        return head.length < 9 ? { need: 9 } : { total: 9 + head[8]!, input: false };
      case 250: // xvp
        return { total: 4, input: false };
      case 251: // SetDesktopSize
        return head.length < 8 ? { need: 8 } : { total: 8 + 16 * head[6]!, input: false };
      case 255: // QEMU extended key event (noVNC sends keys this way)
        return { total: 12, input: true };
      default:
        return "close";
    }
  }

  /** Takes the next bytes from the client; returns the pieces to send on to the server. After `closed` turns true the caller closes. */
  push(chunk: Buffer): Buffer[] {
    const out: Buffer[] = [];
    let pos = 0;
    while (pos < chunk.length && !this.closed) {
      const left = this.handshakeLeft + this.passLeft + this.skipLeft;
      if (left > 0) {
        // Inside a message (or the handshake): its bytes go through or are dropped, unbuffered.
        const n = Math.min(chunk.length - pos, left);
        if (this.skipLeft > 0) this.skipLeft -= n;
        else {
          if (this.handshakeLeft > 0) this.handshakeLeft -= n;
          else this.passLeft -= n;
          out.push(chunk.subarray(pos, pos + n));
        }
        pos += n;
        continue;
      }
      // At a message boundary: collect its header as far as the plan asks.
      if (this.head.length === 0) {
        this.head = Buffer.from(chunk.subarray(pos, pos + 1));
        pos += 1;
      }
      let plan = this.plan(this.head);
      while (plan !== "close" && "need" in plan) {
        const take = Math.min(plan.need - this.head.length, chunk.length - pos);
        this.head = Buffer.concat([this.head, chunk.subarray(pos, pos + take)]);
        pos += take;
        if (this.head.length < plan.need) return out;
        plan = this.plan(this.head);
      }
      if (plan === "close") {
        this.closed = true;
        break;
      }
      const rest = plan.total - this.head.length;
      if (!plan.input || this.canInput()) {
        out.push(this.head);
        this.passLeft = rest;
      } else this.skipLeft = rest;
      this.head = Buffer.alloc(0);
    }
    return out;
  }
}

/** What the stream needs from the rest of the daemon. */
export interface BrowserStreamDeps {
  /** The host ports published for the Clot's container. */
  ports(clot: string): Promise<{ vnc: number }>;
  /** Whether the Clot's browser is running. */
  running(clot: string): boolean;
  /** Whether the user has control right now. Read on every client message. */
  canInput(clot: string): boolean;
  /** A stream socket opened or closed: feeds the idle timer and the release rules. */
  socketOpened(clot: string): void;
  socketClosed(clot: string): void;
  knowsClot(slug: string): boolean;
}

/** Bytes queued for the browser above which the server's side is paused, and below which it is resumed. */
const HIGH_WATER = 1024 * 1024;
const LOW_WATER = 256 * 1024;

/**
 * Registers `GET /api/v1/clots/:slug/browser/stream`: a WebSocket whose binary frames are the raw RFB stream to
 * the Clot's VNC server, with the input filter between. Both hops use backpressure, the client is pinged every
 * `pingMs` and dropped after two missed pongs, and either side closing closes the other.
 */
export function registerBrowserStream(ui: UiApi, deps: BrowserStreamDeps, o: { pingMs?: number } = {}): void {
  const pingMs = o.pingMs ?? PING_MS;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false });
  ui.upgrade("/clots/:slug/browser/stream", async ({ req, socket, head, params }) => {
    const clot = params.slug!;
    if (!deps.knowsClot(clot)) return rejectUpgrade(socket, 404, "That Clot does not exist.");
    if (!deps.running(clot)) return rejectUpgrade(socket, 409, "The browser is not running.");
    let tcp: net.Socket;
    try {
      const { vnc } = await deps.ports(clot);
      tcp = await new Promise<net.Socket>((resolve, reject) => {
        const s = net.connect(vnc, "127.0.0.1");
        s.once("connect", () => resolve(s));
        s.once("error", reject);
      });
    } catch {
      return rejectUpgrade(socket, 502, "The browser's screen could not be reached.");
    }
    if (socket.destroyed) {
      tcp.destroy();
      return;
    }
    // A handshake the WebSocket server refuses never reaches `bridge`: the VNC connection goes with the socket.
    socket.once("close", () => tcp.destroy());
    wss.handleUpgrade(req, socket as net.Socket, head, (ws) => bridge(ws, tcp, clot, deps, pingMs));
  });
}

function bridge(ws: WebSocket, tcp: net.Socket, clot: string, deps: BrowserStreamDeps, pingMs: number): void {
  const filter = new RfbInputFilter(() => deps.canInput(clot));
  let closed = false;
  let missed = 0;
  tcp.setNoDelay(true);
  deps.socketOpened(clot);
  const close = (code = 1000) => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    tcp.destroy();
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(code);
    // A client that does not finish the close handshake is cut.
    setTimeout(() => ws.terminate(), 2_000).unref();
    deps.socketClosed(clot);
  };
  const timer = setInterval(() => {
    if (missed >= 2) {
      ws.terminate();
      close(1001);
      return;
    }
    missed += 1;
    ws.ping();
  }, pingMs);
  timer.unref();
  ws.on("pong", () => {
    missed = 0;
  });

  // Server to client.
  tcp.on("data", (data) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(data, { binary: true }, () => {
      if (tcp.isPaused() && ws.bufferedAmount < LOW_WATER) tcp.resume();
    });
    if (ws.bufferedAmount > HIGH_WATER) tcp.pause();
  });
  // Client to server.
  ws.on("message", (data, isBinary) => {
    if (!isBinary) return close(1003);
    const chunk = Array.isArray(data) ? Buffer.concat(data) : (data as Buffer);
    for (const piece of filter.push(chunk)) {
      if (!tcp.write(piece)) {
        ws.pause();
        tcp.once("drain", () => ws.resume());
      }
    }
    if (filter.closed) close(1008);
  });
  tcp.on("close", () => close());
  tcp.on("error", () => close(1011));
  ws.on("close", () => close());
  ws.on("error", () => close(1011));
}
