import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EngineSessions } from "../../src/engine/sessions.js";
import { Store } from "../../src/store.js";
import { docker, ENGINE_TESTS, freeWorker, removeEngine, startStage, startWork, testName, until, type Stage } from "../helpers/engine.js";

const DAY = 24 * 3600 * 1000;

describe("sessions the engine need not keep", () => {
  it("go 30 days after they ended, and never one in use", async () => {
    const sessions = new EngineSessions(new Database(":memory:"));
    const engineIds = Object.fromEntries(["old", "recent", "active", "stuck"].map((id) => [id, sessions.begin(id, "x").engineId]));
    const used = new Set(["recent", "active"]);
    const removed: string[] = [];
    const tidy = (day: number, fails = false) => sessions.tidy({ now: day * DAY, used: (id) => used.has(id), remove: async (id) => (fails || id === engineIds.stuck ? Promise.reject(new Error("no")) : void removed.push(id)) });
    await tidy(0);
    used.delete("recent");
    await tidy(2);
    // 31 days after the one ended, 29 after the other; the active one is 40 days old by then too.
    await tidy(31);
    expect(removed).toEqual([engineIds.old]);
    expect(sessions.all().map((row) => row.sessionId).sort()).toEqual(["active", "recent", "stuck"]);
    await tidy(40);
    expect(removed).toEqual([engineIds.old, engineIds.recent]);
    expect(sessions.get("active")).toBeDefined();
  });

  it("are not those of a Clot's session or a listed worker", () => {
    const store = new Store(":memory:");
    store.upsertClot("x");
    store.createSession({ id: "one", clot: "x", seed: null });
    store.createSession({ id: "two", clot: "x", seed: null });
    store.createWorker({ id: "w", clot: "x", title: "t", brief: "b", model: "opus", effort: "low", branch: "b", base: null, worktree: "/w", urgent: false });
    expect(["one", "two", "w", "?"].map((id) => store.usesSession(id))).toEqual([false, true, true, false]);
    store.setWorker("w", { status: "closed" });
    expect(store.usesSession("w")).toBe(false);
  });
});

describe.skipIf(!ENGINE_TESTS)("a backup of the engine", { timeout: 90_000 }, () => {
  const SECRET = "SECRET-THAT-MUST-NOT-LEAVE";
  let stage: Stage;
  beforeAll(async () => {
    stage = await startStage();
    startWork(stage.work);
    await stage.engine.start();
    await stage.listen();
  }, 120_000);
  afterAll(() => stage?.end(), 60_000);

  it("made during a turn opens in another engine with its sessions, and holds no login", async () => {
    const id = await stage.session("/engine/clots/a/workers", freeWorker("a"));
    await stage.turn(id, "REMEMBERED");
    await stage.api("POST", "/api/credential", { integrationID: "openai", label: "x", value: { type: "key", key: SECRET } }).catch(async () => stage.api("POST", "/api/integration/openai/connect/key", { key: SECRET }));
    const holds = (container: string) => docker("exec", container, "sh", "-c", `cat /engine/data/opencode/opencode.db* | grep -ac ${SECRET} || true`);
    expect(Number(holds(stage.name))).toBeGreaterThan(0);

    await stage.api("POST", `/api/session/${id}/prompt`, { text: "SLOW 20000 DURING" });
    await until(() => stage.model.requests.some((r) => r.prompt.includes("DURING")));
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "clots-engine-backup-"));
    const file = path.join(folder, "opencode.db");
    fs.writeFileSync(file, execFileSync("docker", ["exec", stage.name, "node", "/opt/clots/backup.mjs"], { maxBuffer: 256 * 1024 * 1024 }));
    expect(fs.readFileSync(file).includes(SECRET)).toBe(false);
    expect(docker("exec", stage.name, "sh", "-c", "ls /tmp")).not.toContain("clots-backup");
    const copy = new Database(file, { readonly: true });
    expect(copy.prepare("SELECT count(*) FROM credential").pluck().get()).toBe(0);
    expect(copy.pragma("integrity_check", { simple: true })).toBe("ok");
    copy.close();

    const other = testName("restored");
    try {
      docker("volume", "create", `${other}-data`);
      docker("run", "-d", "--name", `${other}-put`, "-u", "0", "-v", `${other}-data:/engine/data`, "clots-engine:dev", "sleep", "60");
      docker("exec", `${other}-put`, "mkdir", "-p", "/engine/data/opencode");
      docker("cp", file, `${other}-put:/engine/data/opencode/opencode.db`);
      docker("exec", `${other}-put`, "chown", "-R", "1001:1001", "/engine/data");
      docker("rm", "-f", `${other}-put`);
      docker("run", "-d", "--name", other, "-e", "OPENCODE_PASSWORD=x", "-v", `${other}-data:/engine/data`, "clots-engine:dev", "opencode", "serve", "--port", "4096");
      const said = await until(() => docker("exec", other, "sh", "-c", `curl -sf -u opencode:x http://127.0.0.1:4096/api/session/${id}/message`), 40_000, "the restored engine");
      expect(said).toContain("ECHO REMEMBERED");
    } finally {
      removeEngine(other);
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
});
