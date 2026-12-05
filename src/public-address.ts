import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { promisify } from "node:util";
import { ADDRESS_UNREACHED, addressProblem, isPlaceholderAddress, type AddressState, type FunnelProblem } from "@clots/ui-api-schemas";
import type { ConfigStore } from "./config-store.js";
import type { Handler } from "./intake.js";

/**
 * The server's public address (`publicUrl`): where GitHub, Composio and sign-in links reach the intake. Tailscale Funnel gives a
 * machine one, and it is read from there; an address that is set is never replaced.
 */

/** Runs the `tailscale` CLI and gives its output. Rejects with `code: "ENOENT"` where there is none. */
export type Tailscale = (args: string[]) => Promise<string>;

const run = promisify(execFile);
export const tailscaleCli: Tailscale = async (args) => (await run("tailscale", args, { timeout: 5000, windowsHide: true })).stdout;

export type Detection = { url: string } | { url?: undefined; problem: FunnelProblem };

interface ServeConfig {
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
  AllowFunnel?: Record<string, boolean>;
  Foreground?: Record<string, ServeConfig>;
}

/** The address under which Funnel serves the intake's port to the internet, or undefined. Never a bare IP. */
export function funnelAddress(status: unknown, port: number): string | undefined {
  const top = (status ?? {}) as ServeConfig;
  const local = new RegExp(`^(?:(?:https?://)?(?:127\\.0\\.0\\.1|localhost|\\[::1\\]):)?${port}/?$`);
  for (const config of [top, ...Object.values(top.Foreground ?? {})]) {
    for (const [hostPort, web] of Object.entries(config.Web ?? {})) {
      // Served to the tailnet alone, it is no address anything outside can reach.
      if (config.AllowFunnel?.[hostPort] !== true || !local.test(web.Handlers?.["/"]?.Proxy ?? "")) continue;
      const url = `https://${hostPort.replace(/:443$/, "")}`;
      if (addressProblem(url) === undefined) return url;
    }
  }
  return undefined;
}

/** Reads the address from Tailscale, or says what is missing. */
export async function detectAddress(port: number, tailscale: Tailscale = tailscaleCli): Promise<Detection> {
  try {
    const state = JSON.parse(await tailscale(["status", "--json"])) as { BackendState?: string };
    if (state.BackendState !== "Running") return { problem: "signed-out" };
    const url = funnelAddress(JSON.parse((await tailscale(["funnel", "status", "--json"])) || "{}"), port);
    return url === undefined ? { problem: "funnel-off" } : { url };
  } catch (error) {
    // Without the CLI there is no Tailscale; anything else it fails with is a Tailscale that is not signed in.
    return { problem: (error as { code?: unknown }).code === "ENOENT" ? "no-tailscale" : "signed-out" };
  }
}

/**
 * This machine's name on the tailnet, under which `tailscale serve` gives the web app, or undefined without a running Tailscale.
 * The web app lets in no other host, so this holds whatever the public address is, and while there is none.
 */
export function tailnetHost(tailscale: Tailscale = tailscaleCli, now: () => number = Date.now): () => Promise<string | undefined> {
  let known: { host: string | undefined; at: number } | undefined;
  return async () => {
    if (known && now() - known.at < 60_000) return known.host;
    try {
      const state = JSON.parse(await tailscale(["status", "--json"])) as { BackendState?: string; Self?: { DNSName?: string } };
      known = { host: state.BackendState === "Running" ? state.Self?.DNSName?.replace(/\.$/, "").toLowerCase() || undefined : undefined, at: now() };
    } catch (error) {
      // A Tailscale that did not answer this once keeps the name it gave before.
      known = { host: (error as { code?: unknown }).code === "ENOENT" ? undefined : known?.host, at: now() };
    }
    return known.host;
  };
}

/** The intake's path that a typed address is tried by. */
export const ADDRESS_CHECK_PATH = "/address-check";
const CHECK_MS = 8000;

/**
 * Whether anything is sent for an address at all: a name, with nothing that would choose the request for us. An IP address or this
 * machine's own name is nobody's public address, and a query or fragment would swallow the check's path. A name is not judged by
 * what it resolves to: from the server, its own tailnet name resolves inside the tailnet.
 */
function triable(address: string): boolean {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  const host = url.hostname.replace(/\.$/, "");
  return /^https?:$/.test(url.protocol) && url.username === "" && url.password === "" && !/[?#]/.test(address) && !/^[\d.]+$/.test(host) && !host.startsWith("[") && host.includes(".") && !host.endsWith(".localhost");
}

/**
 * Whether an address reaches this daemon: one request through it to the intake, which answers a one-time token with a value
 * only this process holds. Redirects are not followed, the wait has a limit, and nothing of an answer is passed on.
 */
export function addressProbe(o: { fetchFn?: typeof fetch; timeoutMs?: number } = {}): { handler: Handler; reaches: (address: string) => Promise<boolean> } {
  const waiting = new Map<string, string>();
  // A content type, so the intake writes no log line holding the answer.
  const answer = (status: number, text: string) => ({ status, text, contentType: "text/plain; charset=utf-8" });
  return {
    handler: (req) => {
      const proof = waiting.get(req.query.get("token") ?? "");
      return req.method === "GET" && proof !== undefined ? answer(200, proof) : answer(404, "no such check");
    },
    reaches: async (address) => {
      if (!triable(address)) return false;
      const token = randomBytes(16).toString("hex");
      const proof = randomBytes(16).toString("hex");
      waiting.set(token, proof);
      try {
        const response = await (o.fetchFn ?? fetch)(`${address.replace(/\/+$/, "")}${ADDRESS_CHECK_PATH}?token=${token}`, { redirect: "manual", signal: AbortSignal.timeout(o.timeoutMs ?? CHECK_MS) });
        // Read no further than the proof is long: whatever answers there is not trusted.
        const reader = response.body?.getReader();
        let body = "";
        while (response.status === 200 && reader !== undefined && body.length <= proof.length) {
          const { done, value } = await reader.read();
          if (done) break;
          body += Buffer.from(value).toString("latin1");
        }
        await reader?.cancel().catch(() => undefined);
        return body === proof;
      } catch {
        return false;
      } finally {
        waiting.delete(token);
      }
    },
  };
}

const unset = (value: unknown): boolean => typeof value !== "string" || value.trim() === "" || isPlaceholderAddress(value);

/**
 * Before the configuration is first read: an address left out of the file, or still the example's, is written in when Tailscale
 * gives one, so a file that names services needing it loads.
 */
export async function fillAddressInFile(file: string, detect: (port: number) => Promise<Detection> = detectAddress, log: (text: string) => void = console.log): Promise<void> {
  type File = { publicUrl?: unknown; intake?: { port?: unknown } };
  const read = (): File | undefined => {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : undefined;
    } catch {
      // The configuration's own loading says what is wrong with it.
      return undefined;
    }
  };
  const portOf = (config: File): number => (typeof config.intake?.port === "number" ? config.intake.port : 8787);
  const before = read();
  if (before === undefined || !unset(before.publicUrl)) return;
  const found = await detect(portOf(before));
  if (found.url === undefined) return;
  // Read again: the file may have been edited while Tailscale was asked.
  const raw = read();
  if (raw === undefined || !unset(raw.publicUrl) || portOf(raw) !== portOf(before)) return;
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify({ ...raw, publicUrl: found.url }, null, 2)}\n`);
  fs.renameSync(`${file}.tmp`, file);
  log(`[config] publicUrl set to ${found.url}, the address Tailscale Funnel serves`);
}

export class PublicAddress {
  constructor(
    private d: {
      config: Pick<ConfigStore, "current" | "save" | "update">;
      detect?: (port: number) => Promise<Detection>;
      /** Whether a typed address reaches this server (`addressProbe`); without it none is tried. */
      reaches?: (address: string) => Promise<boolean>;
      log?: (text: string) => void;
    },
  ) {}

  /** Looks run one at a time, so two never write over each other. */
  private queue: Promise<unknown> = Promise.resolve();

  /** The address in force; one that is not set is looked for in Tailscale and, when found, saved. */
  find(): Promise<AddressState> {
    const look = async (): Promise<AddressState> => {
      const { publicUrl, intakePort: port } = this.d.config.current;
      if (publicUrl !== "") return { url: publicUrl, port };
      const found = await (this.d.detect ?? detectAddress)(port);
      // Set while Tailscale was asked: what was set stands.
      const set = (): AddressState => ({ url: this.d.config.current.publicUrl, port });
      if (found.url === undefined) return this.d.config.current.publicUrl === "" ? { port, problem: found.problem } : set();
      const url = found.url;
      // Looked at in the save's own turn: a save already waiting for it is not written over.
      const done = await this.d.config.update<true>((raw) => (unset(raw.publicUrl) ? { patch: { publicUrl: url } } : { refuse: true }));
      if ("refused" in done) return set();
      const { saved } = done;
      if (!saved.ok) {
        (this.d.log ?? console.error)(`[config] the address Tailscale serves could not be saved: ${Object.values(saved.errors)[0]}`);
        return { port, problem: "funnel-off" };
      }
      (this.d.log ?? console.log)(`[config] publicUrl set to ${found.url}, the address Tailscale Funnel serves`);
      return { url: found.url, port };
    };
    const run = this.queue.then(look, look);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Saves an address the user gave, once it was seen to reach this server; `anyway` saves it without trying. */
  async set(value: string, o: { anyway?: boolean } = {}): Promise<{ ok: true; url: string } | { ok: false; error: string; unreached?: true }> {
    const typed = value.trim();
    const problem = addressProblem(typed);
    if (problem !== undefined) return { ok: false, error: problem };
    const url = new URL(typed).origin;
    if (!o.anyway && url !== this.d.config.current.publicUrl && this.d.reaches && !(await this.d.reaches(url))) return { ok: false, error: ADDRESS_UNREACHED, unreached: true };
    const saved = await this.d.config.save({ publicUrl: url });
    return saved.ok ? { ok: true, url } : { ok: false, error: Object.values(saved.errors)[0] ?? "The address could not be saved." };
  }
}
