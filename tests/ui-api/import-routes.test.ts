import fs from "node:fs";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ImportService } from "../../src/import/service.js";
import { Store } from "../../src/store.js";
import { EventBus } from "../../src/ui-api/events.js";
import { registerImportRoutes } from "../../src/ui-api/routes/import.js";
import { UiApi } from "../../src/ui-api/server.js";

const SECRET = "s3cret-value";
let root: string;
let store: Store;
let api: UiApi;
let service: ImportService;
let call: (path: string, method?: string, body?: unknown) => Promise<{ status: number; body: any }>;
let applied: string[];

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "clots-import-routes-"));
  store = new Store(":memory:", { importDir: root });
  applied = [];
  service = new ImportService({ store, fetcher: { running: undefined, fetch: async () => new Map() }, clots: () => ["Home"], holdMemories: async () => 0, say: async () => undefined, stagingDir: path.join(root, "staging"), log: () => undefined });
  api = new UiApi({ secret: () => SECRET, bus: new EventBus("boot", 5) });
  registerImportRoutes(api, {
    service,
    syncErrors: () => [{ clot: "Home", reason: "no space" }],
    applyHeld: async (name) => {
      applied.push(name);
      return store.imports.applyHeld(name);
    },
  });
  const server = await api.listen(0);
  const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/api/v1`;
  call = async (p, method = "GET", body) => {
    const res = await fetch(`${base}${p}`, { method, headers: { "x-clots-ui-secret": SECRET, "content-type": "application/json" }, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
    return { status: res.status, body: await res.json() };
  };
});
afterEach(async () => {
  await api.close();
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the import routes", () => {
  it("takes files and an import, and reports its rows", async () => {
    const skill = Buffer.from("---\nname: a\n---\nx").toString("base64");
    expect(await call("/import/files", "POST", { importId: "i1", key: "u1", files: [{ path: "skills/a/SKILL.md", data: skill }] })).toEqual({ status: 200, body: { ok: true } });
    expect((await call("/import", "POST", { importId: "i1", clot: "Home", items: [{ kind: "snapshot-plugin", key: "u1", name: "mine", marketplace: "mkt", clot: null }, { kind: "rule", key: "r1", path: "CLAUDE.md", text: "# Rule\nBe brief." }] })).status).toBe(201);
    await service.settled("i1");
    expect((await call("/import/i1")).body).toMatchObject({ state: "done", rows: [{ state: "done" }, { state: "done" }] });
    expect((await call("/plugins")).body.plugins).toEqual([expect.objectContaining({ name: "mine", origin: "Uploaded", syncErrors: [{ clot: "Home", reason: "no space" }] })]);
    expect((await call("/rules")).body).toEqual({ rules: [{ path: "CLAUDE.md", firstLine: "# Rule" }] });
    expect((await call("/rules?path=CLAUDE.md", "DELETE")).status).toBe(200);
    expect((await call("/rules?path=CLAUDE.md", "DELETE")).status).toBe(404);
    expect((await call("/plugins/mine/update", "POST", {})).status).toBe(409);
    expect((await call("/plugins/mine", "DELETE")).status).toBe(200);
    expect((await call("/plugins/mine", "DELETE")).status).toBe(404);
    expect((await call("/plugins/mine/update", "POST", {})).status).toBe(404);
  });

  it("refuses an unknown import id, an unsafe path and a body it cannot read", async () => {
    expect((await call("/import/nope")).status).toBe(404);
    expect((await call("/import/files", "POST", { importId: "i1", key: "u1", files: [{ path: "../x", data: "" }] })).status).toBe(400);
    expect((await call("/import/files", "POST", { importId: "../i", key: "u1", files: [{ path: "x", data: "" }] })).status).toBe(400);
    expect((await call("/import", "POST", { importId: "i1", clot: "Home", items: [] })).status).toBe(400);
  });

  it("refuses a body over the limit", async () => {
    const huge = `{"importId":"i1","key":"k","files":[{"path":"a","data":"${"A".repeat(27 * 1024 * 1024)}"}]}`;
    const result = await call("/import/files", "POST", huge).then(
      (r) => r.status,
      () => 413,
    );
    expect(result).toBe(413);
    const wide = `{"importId":"i2","clot":"Home","items":[{"kind":"rule","key":"r","path":"a.md","text":"x"}],"pad":"${"A".repeat(21 * 1024 * 1024)}"}`;
    expect((await call("/import", "POST", wide)).status).toBe(413);
  });
});
