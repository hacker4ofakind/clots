// Runs one command of a session on the engine in the Clot's container (src/engine/shell.ts), or ends what such commands left.
//   node clot-run.mjs run            the command is in CLOTS_COMMAND, its log in CLOTS_LOG; with CLOTS_CONFINED, as clot-confine.sh has it
//   node clot-run.mjs kill NAME VALUE  ends every process whose environment has NAME=VALUE
//   node clot-run.mjs sweep RUN      ends the commands of other runs of the daemon, and removes logs of more than a week ago
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LOGS = "/tmp/clots-output";
const MOST = Number(process.env.CLOTS_OUTPUT_MOST) || 50 * 1024 * 1024;

/** Every process of this user with its environment, but not this one. */
function processes() {
  return fs.readdirSync("/proc").flatMap((pid) => {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) return [];
    try {
      return [{ pid: Number(pid), env: fs.readFileSync(`/proc/${pid}/environ`, "latin1").split("\0") }];
    } catch {
      return [];
    }
  });
}

/** Ends what matches, and again what was started meanwhile. */
function end(matches) {
  for (let round = 0; round < 20; round += 1) {
    const found = processes().filter(({ env }) => matches(env));
    if (found.length === 0) return;
    for (const { pid } of found) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // It ended by itself.
      }
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

function run() {
  const { CLOTS_COMMAND: command, CLOTS_LOG: log, CLOTS_OUTPUT_MOST: _most, CLOTS_CONFINED: confined, ...env } = process.env;
  fs.mkdirSync(LOGS, { recursive: true, mode: 0o700 });
  const file = fs.openSync(log, "a", 0o600);
  const [program, ...args] = [...(confined ? ["sh", fileURLToPath(new URL("clot-confine.sh", import.meta.url))] : []), "bash", "-c", command];
  const child = spawn(program, args, { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let bytes = 0;
  const pass = (from, to) =>
    from.on("data", (chunk) => {
      if (bytes >= MOST) return;
      const kept = chunk.subarray(0, MOST - bytes);
      bytes += kept.length;
      fs.writeSync(file, kept);
      const last = bytes >= MOST ? `\n[The output is longer than ${MOST} bytes: the rest was dropped.]\n` : "";
      if (last) fs.writeSync(file, last);
      if (!to.write(last ? Buffer.concat([kept, Buffer.from(last)]) : kept)) {
        from.pause();
        to.once("drain", () => from.resume());
      }
    });
  pass(child.stdout, process.stdout);
  pass(child.stderr, process.stderr);
  const over = (code, signal) => {
    process.exitCode = code ?? 128 + ({ SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGABRT: 6, SIGKILL: 9, SIGSEGV: 11, SIGPIPE: 13, SIGTERM: 15 }[signal] ?? 0);
  };
  child.on("error", (error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 127;
  });
  // What the command left in the background can hold its output open: the command is over all the same.
  child.on("exit", (code, signal) => {
    over(code, signal);
    const wait = () => {
      const before = bytes;
      setTimeout(() => (bytes === before && process.stdout.writableLength === 0 && process.stderr.writableLength === 0 ? process.exit() : wait()), 200);
    };
    wait();
  });
  child.on("close", () => process.stdout.write("", () => process.stderr.write("", () => process.exit())));
}

const [what, name, value] = process.argv.slice(2);
if (what === "run") run();
else if (what === "kill") end((env) => env.includes(`${name}=${value}`));
else if (what === "sweep") {
  end((env) => env.some((entry) => entry.startsWith("CLOTS_RUN=") && entry !== `CLOTS_RUN=${name}`));
  for (const entry of fs.existsSync(LOGS) ? fs.readdirSync(LOGS) : []) {
    const file = path.join(LOGS, entry);
    if (Date.now() - fs.lstatSync(file).mtimeMs > 7 * 24 * 3600 * 1000) fs.rmSync(file, { force: true });
  }
}
