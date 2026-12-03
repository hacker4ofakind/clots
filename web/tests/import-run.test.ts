import { describe, expect, it } from "vitest";
import { mergeRows, runImport, uploadInstead, type Api, type RunState } from "@/lib/import/run";
import type { ImportRequests } from "@/lib/import/request";
import type { Manifest } from "@/lib/import/scan";

const requests: ImportRequests = {
  uploads: [{ importId: "i1", key: "s0", files: [{ path: "a", data: "" }] }],
  body: { importId: "i1", clot: "Home", items: [{ kind: "skill", key: "s0", name: "tidy", clot: null }] },
  failed: [{ key: "s1", name: "gone", reason: "It changed." }],
};

function api(answers: Record<string, (() => unknown)[]>): { api: Api; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    api: async <T>(path: string) => {
      calls.push(path);
      const next = answers[path]?.shift();
      return (next ? next() : {}) as T;
    },
  };
}
const fail = (status: number) => () => {
  throw Object.assign(new Error("x"), { status });
};
const run = async (a: ReturnType<typeof api>) => {
  const states: RunState[] = [];
  await runImport(requests, a.api, (s) => states.push(s), { sleep: async () => undefined });
  return states;
};

describe("runImport", () => {
  it("uploads, posts, and keeps polling through an error until the rows are done", async () => {
    const a = api({ "/import/i1": [fail(502), () => ({ state: "running", rows: [{ key: "s0", name: "tidy", state: "working" }] }), () => ({ state: "done", rows: [{ key: "s0", name: "tidy", state: "done" }] })] });
    const states = await run(a);
    expect(a.calls).toEqual(["/import/files", "/import", "/import/i1", "/import/i1", "/import/i1"]);
    expect(states.map((s) => s.phase)).toEqual(["uploading", "importing", "importing", "done"]);
    expect(states.at(-1)).toMatchObject({ rows: [{ key: "s0", state: "done" }, { key: "s1", state: "failed", reason: "It changed." }] });
  });

  it("says an import the daemon no longer knows was interrupted", async () => {
    expect((await run(api({ "/import/i1": [fail(404)] }))).at(-1)!.phase).toBe("interrupted");
  });

  it("stops at a failed upload, having started nothing", async () => {
    const a = api({ "/import/files": [fail(500)] });
    expect((await run(a)).at(-1)!.phase).toBe("upload-failed");
    expect(a.calls).toEqual(["/import/files"]);
  });

  it("sends one failed row again as its files, and updates only that row", async () => {
    const manifest = { plugins: [{ id: "p@m", name: "p", marketplace: "m", kind: "git", source: { type: "github", repo: "o/r" }, files: async () => [{ path: "skills/x/SKILL.md", data: new Uint8Array(1) }] }], skills: [], agents: [], commands: [], rules: [], projects: [] } as unknown as Manifest;
    const again = await uploadInstead(manifest, { importId: "i1", clot: "Home", checked: { p0: true, r0: true }, scope: {}, memories: { m0: "x" }, memoryClots: {} }, "p0", "i2");
    expect(again.body).toEqual({ importId: "i2", clot: "Home", items: [{ kind: "snapshot-plugin", key: "p0", name: "p", marketplace: "m", clot: null }] });
    expect(mergeRows([{ key: "p0", name: "p", state: "failed" }, { key: "r0", name: "r", state: "done" }], [{ key: "p0", name: "p", state: "done" }])).toEqual([{ key: "p0", name: "p", state: "done" }, { key: "r0", name: "r", state: "done" }]);
  });
});

describe("a cancelled import", () => {
  it("sends nothing more, and never starts the import", async () => {
    const abort = new AbortController();
    const a = api({ "/import/files": [() => abort.abort()] });
    await runImport({ ...requests, uploads: [requests.uploads[0]!, requests.uploads[0]!] }, a.api, () => undefined, { signal: abort.signal, sleep: async () => undefined });
    expect(a.calls).toEqual(["/import/files"]);
    // Cancelled while the only upload was sent: the import is not posted.
    const again = new AbortController();
    const last = api({ "/import/files": [() => again.abort()] });
    await runImport(requests, last.api, () => undefined, { signal: again.signal });
    expect(last.calls).toEqual(["/import/files"]);
  });
});
