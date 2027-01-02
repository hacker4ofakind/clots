import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LintPool } from "../src/claritee/lint-pool.js";

const pools: LintPool[] = [];
afterEach(() => pools.splice(0).forEach((p) => p.close()));

/** A worker that answers `ok` for a source and never answers one that says `hang`, to stand in for a source that makes the checker hopelessly slow. */
function stubWorker(startMs = 0): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pool-")), "worker.mjs");
  fs.writeFileSync(
    file,
    `import { parentPort } from "node:worker_threads";
await new Promise((resolve) => setTimeout(resolve, ${startMs}));
parentPort.postMessage({ ready: true });
parentPort.on("message", (m) => {
  if (m.source === "hang") { for (;;) {} }
  parentPort.postMessage({ id: m.id, diagnostics: [] });
});`,
  );
  return file;
}

describe("the lint pool", () => {
  it("answers a source that takes too long with an error, replaces the thread, and does not lose the sources queued behind it", async () => {
    const pool = new LintPool({ entry: stubWorker(), timeoutMs: 150 });
    pools.push(pool);
    const [first, hung, third] = await Promise.all([pool.lint("a", "inline"), pool.lint("hang", "inline"), pool.lint("c", "inline")]);
    expect(first).toEqual([]);
    expect(hung.map((d) => d.rule)).toEqual(["lint-timeout"]);
    expect(third).toEqual([]);
    // The replacement thread works.
    expect(await pool.lint("d", "inline")).toEqual([]);
  });

  it("does not count the time a thread takes to start against the source", async () => {
    const pool = new LintPool({ entry: stubWorker(400), timeoutMs: 150 });
    pools.push(pool);
    expect(await pool.lint("a", "inline")).toEqual([]);
    expect((await pool.lint("hang", "inline")).map((d) => d.rule)).toEqual(["lint-timeout"]);
  });

  it("runs the real checker in a worker thread, under the same loader as the daemon", () => {
    const script = path.join(process.cwd(), "tests", "helpers", "pool-smoke.ts");
    const run = spawnSync(process.execPath, ["--import", "tsx", script], { encoding: "utf8", timeout: 30_000 });
    expect(run.stderr).toBe("");
    expect(JSON.parse(run.stdout)).toEqual({ ok: [], broken: ["variant-conflict"], big: ["size-limit"] });
  });
});
