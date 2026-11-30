import type net from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ImgProxy } from "../../src/clapboards/img-proxy.js";
import { Store } from "../../src/store.js";
import { EventBus } from "../../src/ui-api/events.js";
import { registerClapboardRoutes } from "../../src/ui-api/routes/clapboards.js";
import { dispositionOf, registerFileRoutes } from "../../src/ui-api/routes/files.js";
import { UiApi } from "../../src/ui-api/server.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);

let store: Store;
let api: UiApi;
let call: (path: string, init?: RequestInit) => Promise<Response>;
let container: Map<string, Buffer>;

beforeEach(async () => {
  store = new Store(":memory:");
  container = new Map();
  api = new UiApi({ secret: () => "s", bus: new EventBus("b") });
  const fs = {
    realpath: async (_c: string, p: string) => (container.has(p) ? p : undefined),
    stat: async (_c: string, p: string) => (container.has(p) ? { type: "file" as const, size: container.get(p)!.length } : undefined),
    read: async (_c: string, p: string) => container.get(p)!,
  };
  const img = new ImgProxy({ dir: `${store.files.dir}-img`, fetch: async (url) => ({ status: 200, headers: { "content-type": "image/png" }, body: PNG, truncated: false, url }) });
  registerClapboardRoutes(api, { store, names: () => ["Truecast"], img, fs });
  registerFileRoutes(api, { files: store.files, names: () => ["Truecast"] });
  const server = await api.listen(0);
  const port = (server.address() as net.AddressInfo).port;
  call = (path, init = {}) => fetch(`http://127.0.0.1:${port}/api/v1${path}`, { ...init, headers: { "x-clots-ui-secret": "s", "content-type": "application/json" } });
});

afterEach(() => api.close());

const publish = (slug = "tracker", source = "Title { Tracker }\nText { Hi }") => store.clapboards.saveVersion("Truecast", slug, { source, title: "Tracker", files: [] });

describe("Clapboards", () => {
  it("are listed per Clot, and served with their newest source and version", async () => {
    publish();
    publish();
    expect(await (await call("/clapboards/Truecast")).json()).toMatchObject([{ slug: "tracker", title: "Tracker", version: 2 }]);
    expect(await (await call("/clapboards/Truecast/tracker")).json()).toMatchObject({ slug: "tracker", title: "Tracker", version: 2, source: "Title { Tracker }\nText { Hi }", files: [] });
  });

  it("answer 404 for an unknown Clot, an unknown Clapboard and a name that is not one", async () => {
    publish();
    expect((await call("/clapboards/Nobody")).status).toBe(404);
    expect((await call("/clapboards/Nobody/tracker")).status).toBe(404);
    expect((await call("/clapboards/Truecast/other")).status).toBe(404);
    expect((await call("/clapboards/Truecast/..%2Fx")).status).toBe(404);
  });

  it("keep what the user's devices save, the newest write of a variable winning", async () => {
    publish();
    const put = (changes: unknown) => call("/clapboards/Truecast/tracker/state", { method: "PUT", body: JSON.stringify({ changes }) });
    expect(((await (await put([{ name: "done", value: ["a"], at: 100 }])).json()) as any).applied).toBe(1);
    expect(((await (await put([{ name: "done", value: [], at: 50 }])).json()) as any).applied).toBe(0);
    expect(await (await call("/clapboards/Truecast/tracker/state")).json()).toEqual({ values: { done: ["a"] } });
    expect((await put([{ name: "bad name", value: 1, at: 1 }])).status).toBe(400);
    expect((await call("/clapboards/Truecast/nothing/state", { method: "PUT", body: JSON.stringify({ changes: [{ name: "a", value: 1, at: 1 }] }) })).status).toBe(404);
  });

  it("tell the Clot in a note when a part failed to draw, once per version and failure, and only for the newest version", async () => {
    publish();
    const report = (version: number, message = "`nothing` is not defined.") => call("/clapboards/Truecast/tracker/render-errors", { method: "POST", body: JSON.stringify({ version, message }) });
    expect((await report(1)).status).toBe(200);
    expect((await report(1)).status).toBe(200);
    expect(store.notes("Truecast")).toHaveLength(1);
    expect(store.notes("Truecast")[0].text).toContain("`nothing` is not defined.");
    expect(store.notes("Truecast")[0].text).toContain("tracker");
    expect((await report(1, "another failure")).status).toBe(200);
    expect(store.notes("Truecast")).toHaveLength(2);
    publish();
    // A report about the old version arrives late: nothing to tell.
    expect((await report(1, "late")).status).toBe(200);
    expect(store.notes("Truecast")).toHaveLength(2);
    expect((await report(2, "new version")).status).toBe(200);
    expect(store.notes("Truecast")).toHaveLength(3);
    expect((await call("/clapboards/Truecast/other/render-errors", { method: "POST", body: JSON.stringify({ version: 1, message: "x" }) })).status).toBe(404);
    expect((await call("/clapboards/Truecast/tracker/render-errors", { method: "POST", body: JSON.stringify({ version: 2 }) })).status).toBe(400);
  });

  it("serve a picture of ~/clapboards/assets/ from the container, only as a raster image", async () => {
    container.set("/home/clot/clapboards/assets/a.png", PNG);
    container.set("/home/clot/clapboards/assets/b.svg", Buffer.from("<svg onload=alert(1)/>"));
    const ok = await call("/clapboards/Truecast/assets/a.png");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/png");
    expect((await call("/clapboards/Truecast/assets/b.svg")).status).toBe(404);
    expect((await call("/clapboards/Truecast/assets/missing.png")).status).toBe(404);
    expect((await call("/clapboards/Truecast/assets/..%2Fsecret")).status).toBe(404);
    expect((await call("/clapboards/Nobody/assets/a.png")).status).toBe(404);
  });
});

describe("the image proxy route", () => {
  it("answers an image with its type and a day's private cache, and refuses what it must with 400 and a reason", async () => {
    const res = await call(`/img?url=${encodeURIComponent("https://example.com/a.png")}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("private, max-age=86400");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    for (const url of ["http://example.com/a.png", "ftp://x/a.png", "", "javascript:alert(1)"]) {
      const refused = await call(`/img?url=${encodeURIComponent(url)}`);
      expect(refused.status, url).toBe(400);
      expect(((await refused.json()) as any).error).toMatch(/https/);
    }
  });
});

describe("a file Clots handed over", () => {
  it("downloads as an attachment under its name, and is never served as a page", async () => {
    const row = store.files.put("Truecast", "issues.csv", Buffer.from("a,b\n1,2\n"));
    const res = await call(`/files/${row.id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="issues.csv"; filename*=UTF-8''issues.csv`);
    expect(res.headers.get("content-type")).toBe("text/csv");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.text()).toBe("a,b\n1,2\n");
    const page = store.files.put("Truecast", "evil.html", Buffer.from("<script>alert(1)</script>"));
    const evil = await call(`/files/${page.id}`);
    expect(evil.headers.get("content-type")).toBe("text/plain");
    expect(evil.headers.get("content-disposition")).toMatch(/^attachment/);
  });

  it("serves a picture inline with ?inline=1 only when its own bytes say PNG, JPEG, WebP or GIF, and a File still downloads as an attachment", async () => {
    const shot = store.files.put("Truecast", "01-home.png", PNG, "image/png");
    const inline = await call(`/files/${shot.id}?inline=1`);
    expect(inline.status).toBe(200);
    expect(inline.headers.get("content-type")).toBe("image/png");
    expect(inline.headers.get("content-disposition")).toBe("inline");
    expect(inline.headers.get("x-content-type-options")).toBe("nosniff");
    // Without the query it is the same download as any file.
    expect((await call(`/files/${shot.id}`)).headers.get("content-disposition")).toMatch(/^attachment/);
    // The type is the bytes', whatever the row or the name say.
    const jpeg = store.files.put("Truecast", "a.txt", Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(8)]), "text/plain");
    expect((await call(`/files/${jpeg.id}?inline=1`)).headers.get("content-type")).toBe("image/jpeg");
    for (const [name, bytes] of [["x.svg", "<svg onload=alert(1)/>"], ["x.png", "<script>alert(1)</script>"], ["x.html", "<html></html>"], ["x.csv", "a,b"]] as const) {
      const row = store.files.put("Truecast", name, Buffer.from(bytes), "image/png");
      expect((await call(`/files/${row.id}?inline=1`)).status, name).toBe(404);
    }
    const avif = store.files.put("Truecast", "x.avif", Buffer.concat([Buffer.alloc(4), Buffer.from("ftypavif"), Buffer.alloc(8)]));
    expect((await call(`/files/${avif.id}?inline=1`)).status).toBe(404);
    // Another Clot's picture is no more reachable inline than as a download.
    const foreign = store.files.put("Stranger", "x.png", PNG, "image/png");
    expect((await call(`/files/${foreign.id}?inline=1`)).status).toBe(404);
  });

  it("is 404 for an unknown file and for the file of a Clot that is not the user's", async () => {
    const foreign = store.files.put("Stranger", "x.txt", Buffer.from("x"));
    expect((await call(`/files/${foreign.id}`)).status).toBe(404);
    expect((await call("/files/nope")).status).toBe(404);
  });

  it("keeps a name from breaking out of the header", () => {
    expect(dispositionOf('a"b\r\nSet-Cookie: x.csv')).not.toMatch(/[\r\n]/);
    expect(dispositionOf('a"b.csv')).toContain('filename="a_b.csv"');
    expect(dispositionOf("Ärger.csv")).toContain("filename*=UTF-8''%C3%84rger.csv");
  });
});
