// The engine's end of the channel to the daemon (src/engine/protocol.ts), and of the relays' socket. OpenCode evaluates the plugin once
// for each session folder, so what there is one of in the process is kept on `globalThis`.
import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";

const DIR = "/tmp/clots";
const BRIDGE = `${DIR}/bridge.sock`;
const RELAY = `${DIR}/relay.sock`;
/** Without a channel for this long every running session is stopped: nobody could judge what it does. */
const ALONE_MS = 5_000;
export const LOST = "Refused: the connection to the daemon was lost. Nothing was run.";

/** The plugin's version is what its files are: `pluginVersion` in src/engine/container.ts works it out the same way. */
function versionOf() {
  const hash = createHash("sha256");
  for (const name of fs.readdirSync(import.meta.dirname).sort()) hash.update(`${name}\0`).update(fs.readFileSync(`${import.meta.dirname}/${name}`)).update("\0");
  return hash.digest("hex").slice(0, 16);
}

function listen(at, take) {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  fs.rmSync(at, { force: true });
  net.createServer(take).listen(at);
}

class Owner {
  version = versionOf();
  bootId = randomUUID();
  /** By folder: what the daemon may ask of the plugin's instance there. */
  folders = new Map();
  /** The turns this process stopped because the daemon was gone, until the daemon prompts them again. */
  cutOff = new Set();
  /** Commands that may run, by ticket: each once. */
  tickets = new Map();
  waiting = new Map();
  socket = undefined;
  alone = undefined;

  constructor() {
    listen(BRIDGE, (socket) => this.join(socket));
    listen(RELAY, (socket) => this.relay(socket));
    this.leftAlone();
  }

  /** The newest bridge wins: an older one is of a daemon that is gone, or half dead. */
  join(socket) {
    const old = this.socket;
    this.socket = undefined;
    if (old) {
      old.destroy();
      this.lost();
    }
    this.socket = socket;
    clearTimeout(this.alone);
    this.alone = undefined;
    let rest = "";
    const gone = () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.lost();
      this.leftAlone();
    };
    socket.setEncoding("utf8");
    socket.on("data", (data) => {
      const lines = (rest + data).split("\n");
      rest = lines.pop();
      for (const line of lines) if (line !== "" && this.socket === socket) this.read(line);
    });
    socket.on("error", gone).on("close", gone).on("end", gone);
    // What was asked before and is not answered is asked for again, by its id: it is not done twice.
    for (const [id, request] of this.waiting) {
      if (request.sent) this.write({ t: "resume", id, count: request.count });
      else this.ask(id, request);
    }
  }

  lost() {
    for (const [id, request] of this.waiting) {
      if (request.kind !== "judge") continue;
      this.waiting.delete(id);
      request.resolve({ run: false, reason: LOST });
    }
  }

  leftAlone() {
    clearTimeout(this.alone);
    this.alone = setTimeout(() => {
      for (const folder of this.folders.values()) {
        for (const sessionID of folder.running) {
          this.cutOff.add(sessionID);
          void folder.interrupt(sessionID);
        }
        folder.running.clear();
      }
    }, ALONE_MS);
  }

  write(message) {
    this.socket?.write(`${JSON.stringify(message)}\n`);
  }

  ask(id, request) {
    request.sent = true;
    this.write({ t: "req", id, folder: request.folder, kind: request.kind, payload: request.payload });
  }

  request(folder, kind, payload, onPiece) {
    if (kind === "judge" && !this.socket) return Promise.resolve({ run: false, reason: LOST });
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const request = { folder, kind, payload, onPiece, count: 0, resolve, reject, sent: false, chain: Promise.resolve() };
      this.waiting.set(id, request);
      if (this.socket) this.ask(id, request);
    });
  }

  read(line) {
    const message = JSON.parse(line);
    if (message.t === "ask") return void this.answer(message);
    const request = this.waiting.get(message.id);
    if (!request) return;
    if (message.t === "piece") {
      // Sent again after a lost channel, and here already.
      if (message.n !== request.count) return;
      request.count += 1;
      const seen = request.count;
      request.chain = request.chain.then(() => request.onPiece?.(message.value)).then(() => this.write({ t: "seen", id: message.id, count: seen }));
    } else if (message.t === "res") {
      this.waiting.delete(message.id);
      this.write({ t: "got", id: message.id });
      void request.chain.then(() => (message.error === undefined ? request.resolve(message.value) : request.reject(new Error(message.error))));
    }
  }

  async answer({ id, folder, kind, payload }) {
    try {
      const here = this.folders.get(folder);
      if (!here) throw new Error("the plugin is not loaded in this folder");
      this.write({ t: "ans", id, value: await here[kind](payload) });
    } catch (error) {
      this.write({ t: "ans", id, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** A relay: it says its ticket, and gets the command's output. Its end, whatever the reason, ends the command. */
  relay(socket) {
    let said = "";
    let run;
    let over = false;
    const send = (message) =>
      new Promise((resolve) => {
        if (socket.destroyed || socket.write(`${JSON.stringify(message)}\n`)) return resolve();
        socket.once("drain", resolve).once("close", resolve);
      });
    const finish = async (code) => {
      over = true;
      await send({ exit: code });
      socket.end();
    };
    socket.setEncoding("utf8").on("error", () => {});
    socket.on("data", (data) => {
      if (run) return;
      said += data;
      if (!said.includes("\n")) return;
      const ticket = said.trim();
      run = this.tickets.get(ticket);
      this.tickets.delete(ticket);
      if (!run) {
        run = {};
        void send({ err: Buffer.from("Refused: this command was not approved.\n").toString("base64") }).then(() => finish(126));
        return;
      }
      run.ticket = ticket;
      let exit = 1;
      this.request(run.folder, "exec", { ticket }, (piece) => (piece.exit === undefined ? send(piece) : void (exit = piece.exit)))
        .catch((error) => send({ err: Buffer.from(`${error.message}\n`).toString("base64") }))
        .then(() => finish(exit));
    });
    socket.on("close", () => {
      if (run?.ticket && !over) void this.request(run.folder, "cancel", { ticket: run.ticket }).catch(() => {});
    });
  }
}

export const owner = (globalThis.__clots ??= new Owner());
