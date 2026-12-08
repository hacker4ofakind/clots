import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { browserPorts, containerName } from "../agent/container.js";
import { LAUNCHER_TIMEOUT_MS } from "./limits.js";
import type { BrowserHost } from "./manager.js";

const run = promisify(execFile);

/** The launcher's own words: its stderr (the last lines of the browser's logs), else what went wrong running it. */
function launcherError(error: unknown): Error {
  const e = error as { stderr?: string; stdout?: string; message?: string };
  const text = (e.stderr || e.stdout || e.message || "the browser could not be started").trim();
  return new Error(text);
}

/** Runs a command in a Clot's container, with `input` on its stdin. Returns stdout; a failure carries stderr. */
export function containerExec(clot: string, args: string[], input?: Buffer, timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", ["exec", "-i", containerName(clot), ...args], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(err.trim() || `exit ${code}`));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  });
}

/** Runs `clot-browser` in a Clot's container with `docker exec`. The ports are read from Docker at each start: they change when the container is recreated. */
export function dockerBrowserHost(o: { timeZone?: string } = {}): BrowserHost {
  const exec = (clot: string, args: string[], timeout = LAUNCHER_TIMEOUT_MS, env: string[] = []) => run("docker", ["exec", ...env.flatMap((e) => ["-e", e]), containerName(clot), ...args], { timeout });
  return {
    async start(clot) {
      try {
        // The browser runs in the user's own time zone: a UTC clock beside a local IP address is one of the signals bot checks weigh.
        const out = await exec(clot, ["clot-browser", "start"], LAUNCHER_TIMEOUT_MS, o.timeZone ? [`TZ=${o.timeZone}`] : []);
        if (!/ready/.test(out.stdout)) throw new Error(out.stderr || "the browser did not report ready");
      } catch (error) {
        throw launcherError(error);
      }
      try {
        return await browserPorts(containerName(clot));
      } catch (error) {
        throw launcherError(error);
      }
    },
    async stop(clot) {
      await exec(clot, ["clot-browser", "stop"], 30_000).catch((error) => {
        throw launcherError(error);
      });
    },
    async status(clot) {
      const out = await exec(clot, ["clot-browser", "status"], 15_000).catch(() => undefined);
      return out?.stdout.trim() === "running" ? "running" : "stopped";
    },
    // Proportional set size, so memory the Chromium processes share is counted once (summed RSS counts it once per process).
    async rss(clot) {
      const script = 'for p in $(pgrep -x chromium; pgrep -x Xvnc); do cat /proc/$p/smaps_rollup 2>/dev/null; done | awk "/^Pss:/{s+=\\$2} END{print s+0}"';
      const out = await exec(clot, ["sh", "-c", script], 10_000).catch(() => undefined);
      const kb = out === undefined ? NaN : Number(out.stdout.trim());
      return Number.isFinite(kb) ? kb : undefined;
    },
  };
}
