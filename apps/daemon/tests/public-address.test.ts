import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addressProblem, funnelSteps } from "@clots/ui-api-schemas";
import { loadConfig } from "../src/config.js";
import { ConfigStore } from "../src/config-store.js";
import { addMcpServer } from "../src/import/services.js";
import { LiveEnv } from "../src/live-env.js";
import { ADDRESS_CHECK_PATH, addressProbe, detectAddress, fillAddressInFile, funnelAddress, PublicAddress, tailnetHost, type Detection, type Tailscale } from "../src/public-address.js";

const PLACEHOLDER = "https://YOUR-MACHINE.YOUR-TAILNET.ts.net";
const HOST = "box.tail1234.ts.net";
const serving = (hostPort: string, proxy: string, funnel = true) => ({ Web: { [hostPort]: { Handlers: { "/": { Proxy: proxy } } } }, ...(funnel ? { AllowFunnel: { [hostPort]: true } } : {}) });

describe("the address Funnel serves", () => {
  it("is the one that forwards to the intake's port, from the internet", () => {
    expect(funnelAddress(serving(`${HOST}:443`, "http://127.0.0.1:8787"), 8787)).toBe(`https://${HOST}`);
    expect(funnelAddress(serving(`${HOST}:8443`, "http://localhost:8787"), 8787)).toBe(`https://${HOST}:8443`);
    // A Funnel run in the foreground is listed apart.
    expect(funnelAddress({ Foreground: { abc: serving(`${HOST}:443`, "http://127.0.0.1:8787") } }, 8787)).toBe(`https://${HOST}`);
    // As on a machine that also serves the web app to the tailnet alone.
    const both = { Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:8787" } } }, [`${HOST}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } }, AllowFunnel: { [`${HOST}:443`]: true } };
    expect(funnelAddress(both, 8787)).toBe(`https://${HOST}`);
    expect(funnelAddress(both, 3000)).toBeUndefined();
  });

  it("is nothing for a tailnet-only serve, another port, or a bare IP", () => {
    expect(funnelAddress(serving(`${HOST}:443`, "http://127.0.0.1:8787", false), 8787)).toBeUndefined();
    expect(funnelAddress(serving(`${HOST}:443`, "http://127.0.0.1:87870"), 8787)).toBeUndefined();
    expect(funnelAddress(serving(`${HOST}:443`, "http://10.0.0.2:8787"), 8787)).toBeUndefined();
    expect(funnelAddress(serving("100.103.1.2:443", "http://127.0.0.1:8787"), 8787)).toBeUndefined();
    expect(funnelAddress({}, 8787)).toBeUndefined();
  });

  const cli = (state: string, funnel: unknown): Tailscale => async (args) => JSON.stringify(args[0] === "status" ? { BackendState: state } : funnel);

  it("says what is missing: Tailscale, a sign-in, or Funnel", async () => {
    expect(await detectAddress(8787, cli("Running", serving(`${HOST}:443`, "http://127.0.0.1:8787")))).toEqual({ url: `https://${HOST}` });
    expect(await detectAddress(8787, cli("Running", {}))).toEqual({ problem: "funnel-off" });
    expect(await detectAddress(8787, cli("NeedsLogin", {}))).toEqual({ problem: "signed-out" });
    expect(await detectAddress(8787, async () => Promise.reject(Object.assign(new Error("spawn tailscale ENOENT"), { code: "ENOENT" })))).toEqual({ problem: "no-tailscale" });
    expect(await detectAddress(8787, async () => Promise.reject(new Error("failed to connect to local tailscaled")))).toEqual({ problem: "signed-out" });
    for (const problem of ["no-tailscale", "signed-out", "funnel-off"] as const) expect(funnelSteps(problem, 8787)).toContain("`sudo tailscale funnel --bg 8787`");
  });

  it("gives the machine's tailnet name for the web app, keeping it over one failed look", async () => {
    let at = 0;
    let answer: () => Promise<string> = async () => JSON.stringify({ BackendState: "Running", Self: { DNSName: "Box.tail1234.ts.net." } });
    const host = tailnetHost(() => answer(), () => at);
    expect(await host()).toBe(HOST);
    answer = async () => Promise.reject(new Error("timed out"));
    at += 61_000;
    expect(await host()).toBe(HOST);
    answer = async () => JSON.stringify({ BackendState: "NeedsLogin" });
    at += 61_000;
    expect(await host()).toBeUndefined();
    expect(await tailnetHost(async () => Promise.reject(Object.assign(new Error("no cli"), { code: "ENOENT" })))()).toBeUndefined();
  });

  it("takes an address typed in only as an https address with a name", () => {
    expect(addressProblem(`https://${HOST}`)).toBeUndefined();
    expect(addressProblem("https://clots.example.org/")).toBeUndefined();
    for (const bad of [`https://me:secret@${HOST}`, `https://${HOST}/#`, `https://${HOST}?`, HOST, `http://${HOST}`, "https://100.103.1.2", "https://[fd7a::1]", "https://localhost", "https://box", PLACEHOLDER, `https://${HOST}/webhooks`]) expect(addressProblem(bad), bad).toBeDefined();
  });
});

describe("trying a typed address", () => {
  /** A request as the intake would hand it to the probe's handler. */
  const through = async (probe: ReturnType<typeof addressProbe>, url: string) => {
    const at = new URL(url);
    return probe.handler({ method: "GET", headers: {}, query: at.searchParams, rawBody: Buffer.alloc(0) });
  };

  it("holds only when the answer comes from this daemon, with no redirect followed and a time limit", async () => {
    const asked: { url: string; init: RequestInit }[] = [];
    let respond: (url: string) => Promise<Response> = async (url) => {
      const answer = await through(probe, url);
      return new Response(answer.text, { status: answer.status });
    };
    const probe = addressProbe({ fetchFn: (async (url: string, init: RequestInit) => (asked.push({ url, init }), respond(url))) as unknown as typeof fetch });
    expect(await probe.reaches("https://mine.example.org/")).toBe(true);
    expect(asked[0]!.url.split("=")[0]).toBe(`https://mine.example.org${ADDRESS_CHECK_PATH}?token`);
    expect(asked[0]!.url.split("=")[1]).toMatch(/^[0-9a-f]{32}$/);
    expect(asked[0]!.init.redirect).toBe("manual");
    expect(asked[0]!.init.signal).toBeInstanceOf(AbortSignal);
    // A token is good only while its own try waits.
    expect((await through(probe, asked[0]!.url)).status).toBe(404);

    for (const other of [
      async (url: string) => new Response(url),
      async () => new Response("x".repeat(10_000)),
      async () => new Response("", { status: 302, headers: { location: "https://elsewhere.example.org" } }),
      async () => Promise.reject(new Error("getaddrinfo ENOTFOUND")),
    ] as ((url: string) => Promise<Response>)[]) {
      respond = other;
      expect(await probe.reaches("https://mine.example.org")).toBe(false);
    }
  });

  it("sends nothing to an IP address, this machine's name or an address that carries a request of its own", async () => {
    let sent = 0;
    const probe = addressProbe({ fetchFn: (async () => ((sent += 1), new Response(""))) as unknown as typeof fetch });
    for (const address of ["http://127.0.0.1:8787", "http://2130706433", "http://[::1]", "http://localhost", "http://localhost.", "http://db", "http://app.localhost", "https://me:pw@mine.example.org", "https://mine.example.org/x?y=", "https://mine.example.org#", "file:///etc/passwd", "nonsense"]) expect(await probe.reaches(address)).toBe(false);
    expect(sent).toBe(0);
  });

  it("saves nothing that did not reach this server, unless it is saved anyway", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clots-address-"));
    fs.writeFileSync(path.join(dir, ".env"), ["CLAUDE_CODE_OAUTH_TOKEN=c", "GITHUB_WEBHOOK_SECRET=w", ""].join(String.fromCharCode(10)));
    fs.writeFileSync(path.join(dir, "c.json"), JSON.stringify({ timeZone: "UTC", image: "i", clots: [{ name: "home" }] }));
    const config = new ConfigStore({ file: path.join(dir, "c.json"), envFile: path.join(dir, ".env"), env: new LiveEnv(path.join(dir, ".env"), {}) });
    const tried: string[] = [];
    const address = new PublicAddress({ config, reaches: async (url) => (tried.push(url), url.includes("good")), log: () => undefined });
    expect(await address.set("https://bad.example.org")).toEqual({ ok: false, error: "That address didn't reach this server.", unreached: true });
    expect(config.current.publicUrl).toBe("");
    expect(await address.set("https://bad.example.org", { anyway: true })).toEqual({ ok: true, url: "https://bad.example.org" });
    expect(await address.set("https://good.example.org")).toEqual({ ok: true, url: "https://good.example.org" });
    // The one in force needs no try.
    expect(await address.set("https://good.example.org/")).toMatchObject({ ok: true });
    expect(tried).toEqual(["https://bad.example.org", "https://good.example.org"]);
    config.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("the address in the configuration", () => {
  let dir: string;
  let file: string;
  let store: ConfigStore;
  let found: Detection;
  let looks: number;

  const ENV = "CLAUDE_CODE_OAUTH_TOKEN=c\nGITHUB_WEBHOOK_SECRET=w\n";
  const open = (config: Record<string, unknown> = {}) => {
    fs.writeFileSync(file, JSON.stringify({ timeZone: "UTC", image: "i", clots: [{ name: "home" }], ...config }));
    store = new ConfigStore({ file, envFile: path.join(dir, ".env"), env: new LiveEnv(path.join(dir, ".env"), {}) });
    return new PublicAddress({ config: store, detect: async () => ((looks += 1), found), log: () => undefined });
  };
  const onDisk = () => (JSON.parse(fs.readFileSync(file, "utf8")) as { publicUrl?: string }).publicUrl;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "clots-address-"));
    file = path.join(dir, "clots.config.json");
    fs.writeFileSync(path.join(dir, ".env"), ENV);
    found = { url: `https://${HOST}` };
    looks = 0;
  });
  afterEach(() => {
    store?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("is found and saved when none is set, the example's counting as none", async () => {
    for (const config of [{}, { publicUrl: PLACEHOLDER }]) {
      const address = open(config);
      expect(store.current.publicUrl).toBe("");
      expect(await address.find()).toEqual({ url: `https://${HOST}`, port: 8787 });
      expect(onDisk()).toBe(`https://${HOST}`);
      expect(store.current.publicUrl).toBe(`https://${HOST}`);
      store.close();
    }
  });

  it("leaves one saved while Tailscale was being asked, in the app or in the file", async () => {
    open();
    const mine = "https://mine.example.org";
    let saving: Promise<unknown> | undefined;
    const address = new PublicAddress({ config: store, detect: async () => ((saving = store.save({ publicUrl: mine })), found), log: () => undefined });
    expect(await address.find()).toEqual({ url: mine, port: 8787 });
    await saving;
    expect(onDisk()).toBe(mine);

    fs.writeFileSync(file, JSON.stringify({ timeZone: "UTC" }));
    await fillAddressInFile(file, async () => (fs.writeFileSync(file, JSON.stringify({ timeZone: "UTC", publicUrl: mine })), found), () => undefined);
    expect(onDisk()).toBe(mine);
  });

  it("never replaces one that was set, and does not even ask Tailscale", async () => {
    const address = open({ publicUrl: "https://mine.example.org" });
    expect(await address.find()).toEqual({ url: "https://mine.example.org", port: 8787 });
    expect(looks).toBe(0);
    expect(onDisk()).toBe("https://mine.example.org");
  });

  it("says what is missing and writes nothing without one, then takes a typed address", async () => {
    found = { problem: "funnel-off" };
    const address = open();
    expect(await address.find()).toEqual({ problem: "funnel-off", port: 8787 });
    expect(onDisk()).toBeUndefined();
    expect(await address.set("https://100.1.2.3")).toMatchObject({ ok: false });
    expect(await address.set(" https://mine.example.org/ ")).toEqual({ ok: true, url: "https://mine.example.org" });
    expect(await address.find()).toEqual({ url: "https://mine.example.org", port: 8787 });
  });

  it("is written into a file before it is first read, so one whose services need it loads", async () => {
    const services = { timeZone: "UTC", image: "i", clots: [{ name: "home" }], mcpServers: { notion: { url: "https://mcp.notion.com/mcp", oauth: true } } };
    fs.writeFileSync(file, JSON.stringify(services));
    expect(() => loadConfig(JSON.parse(fs.readFileSync(file, "utf8")), { CLAUDE_CODE_OAUTH_TOKEN: "c", GITHUB_WEBHOOK_SECRET: "w" })).toThrow("Set the public address");
    await fillAddressInFile(file, async () => found, () => undefined);
    expect(onDisk()).toBe(`https://${HOST}`);
    // One that is set stays, and a file that cannot be read is left to the configuration's own loading to report.
    await fillAddressInFile(file, async () => ({ url: "https://other.ts.net" }), () => undefined);
    expect(onDisk()).toBe(`https://${HOST}`);
    for (const broken of ["{ nonsense", "null", "[]"]) {
      fs.writeFileSync(file, broken);
      await fillAddressInFile(file, async () => found, () => undefined);
      expect(fs.readFileSync(file, "utf8")).toBe(broken);
    }
  });

  it("is asked for before a server that wants a sign-in is added, with nothing written", async () => {
    open();
    const real = globalThis.fetch;
    globalThis.fetch = (async () => new Response("", { status: 401 })) as typeof fetch;
    try {
      const add = addMcpServer({ config: store, clots: () => ["home"], hasAddress: async () => false, status: async () => ({ status: "connected" }) }, { server: { name: "notion", url: "https://mcp.notion.com/mcp", args: [], headers: {}, env: {} }, secrets: {}, clot: null });
      await expect(add).rejects.toMatchObject({ status: 409, details: { needsAddress: true } });
      expect(store.json().mcpServers).toBeUndefined();
    } finally {
      globalThis.fetch = real;
    }
  });
});
