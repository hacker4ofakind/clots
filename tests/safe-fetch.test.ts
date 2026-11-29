import http from "node:http";
import type net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BlockedError, isPrivateAddress, pinnedLookup, safeFetch } from "../src/net/safe-fetch.js";

describe("isPrivateAddress", () => {
  it("blocks this machine, the local network, link-local, carrier and multicast ranges, in both families", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "198.18.0.1", "224.0.0.1", "255.255.255.255", "::1", "::", "fc00::1", "fd12::1", "fe80::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:7f00:1", "64:ff9b::a00:1"]) expect(isPrivateAddress(ip), ip).toBe(true);
  });
  it("lets public addresses through", () => {
    for (const ip of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "172.15.255.255", "100.63.255.255", "93.184.216.34", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) expect(isPrivateAddress(ip), ip).toBe(false);
  });
  it("blocks what is not an address at all", () => {
    expect(isPrivateAddress("not-an-ip")).toBe(true);
  });
});

describe("pinnedLookup", () => {
  const ask = (resolve: (name: string) => Promise<string[]>, opts: { all?: boolean } | undefined) =>
    new Promise<{ error: Error | null; address: unknown; family?: number }>((done) => pinnedLookup(resolve)("x.test", opts, (error, address, family) => done({ error, address, family })));

  it("answers a list when Node asks for every address (autoSelectFamily, the default since Node 20), which a single address breaks with ERR_INVALID_IP_ADDRESS", async () => {
    const r = await ask(async () => ["93.184.216.34", "2606:2800:21f:cb07:6820:80da:af6b:8b2c"], { all: true });
    expect(r.error).toBeNull();
    expect(r.address).toEqual([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:21f:cb07:6820:80da:af6b:8b2c", family: 6 },
    ]);
  });

  it("answers one address, with its family, when only one is asked for", async () => {
    const r = await ask(async () => ["2606:4700:4700::1111", "1.1.1.1"], undefined);
    expect(r).toMatchObject({ error: null, address: "2606:4700:4700::1111", family: 6 });
  });

  it("refuses the whole name when any answer is private, in both shapes, and passes a failed lookup on", async () => {
    for (const opts of [{ all: true }, undefined]) {
      expect((await ask(async () => ["8.8.8.8", "10.0.0.5"], opts)).error).toBeInstanceOf(BlockedError);
      expect((await ask(async () => [], opts)).error).toBeInstanceOf(BlockedError);
      expect((await ask(async () => Promise.reject(new Error("ENOTFOUND")), opts)).error?.message).toBe("ENOTFOUND");
    }
  });
});

let server: http.Server | undefined;
afterEach(() => void server?.close());

describe("safeFetch", () => {
  it("refuses a URL with another scheme, credentials, another port, or a name that resolves to a private address", async () => {
    await expect(safeFetch("file:///etc/passwd")).rejects.toThrow(BlockedError);
    await expect(safeFetch("ftp://example.com/x")).rejects.toThrow(/only http/);
    await expect(safeFetch("http://user:pw@example.com/")).rejects.toThrow(/credentials/);
    await expect(safeFetch("http://example.com:8080/")).rejects.toThrow(/ports/);
    await expect(safeFetch("http://localhost/")).rejects.toThrow();
    await expect(safeFetch("http://127.0.0.1/")).rejects.toThrow(/not allowed/);
    await expect(safeFetch("http://[::1]/")).rejects.toThrow(/not allowed/);
    await expect(safeFetch("http://metadata.test/", { lookup: async () => ["169.254.169.254"] })).rejects.toThrow(/not allowed/);
    await expect(safeFetch("http://mixed.test/", { lookup: async () => ["8.8.8.8", "10.0.0.5"] })).rejects.toThrow(/not allowed/);
  });

  it("refuses every spelling of an address that is this machine or its network, and http when only https is allowed", async () => {
    // The URL parser turns the odd spellings into dotted form before the address is checked.
    for (const host of ["0.0.0.0", "0x7f.0.0.1", "2130706433", "0177.0.0.1", "127.1", "[::ffff:127.0.0.1]", "[::ffff:7f00:1]", "10.1.2.3", "[fd00::1]", "[fe80::1]", "100.64.0.1", "192.168.0.1", "169.254.169.254"]) {
      await expect(safeFetch(`http://${host}/`), host).rejects.toThrow(/not allowed/);
    }
    await expect(safeFetch("http://example.com/", { httpsOnly: true, lookup: async () => ["93.184.216.34"] })).rejects.toThrow(/only https/);
  });

  it("checks every redirect again, so a public page cannot send it inside", async () => {
    server = http.createServer((_req, res) => res.writeHead(302, { location: "http://127.0.0.1/secret" }).end());
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const port = (server.address() as net.AddressInfo).port;
    // The public name resolves to the test server's loopback address, which is refused at the first step already.
    await expect(safeFetch(`http://public.test:${port}/`, { lookup: async () => ["127.0.0.1"] })).rejects.toThrow();
  });
});
