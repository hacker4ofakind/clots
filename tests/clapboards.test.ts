import { beforeEach, describe, expect, it } from "vitest";
import { lockDecision } from "../src/agent/command-check.js";
import { turnOptions } from "../src/agent/runner.js";
import { ImgProxy } from "../src/clapboards/img-proxy.js";
import { assetPath, clapboardSlugOf, isClapboardFile } from "../src/clapboards/hook.js";
import { GC_GRACE_MS } from "../src/files/store.js";
import { KEEP_VERSIONS } from "../src/clapboards/store.js";
import { ClapboardService, type ClapFs } from "../src/clapboards/tools.js";
import { inlineLint } from "../src/claritee/lint-pool.js";
import { snapshotFile } from "../src/files/snapshot.js";
import { Store } from "../src/store.js";
import { EventBus } from "../src/ui-api/events.js";

const GOOD = "Title { Tracker }\nH1 { Open issues }\nText { Three open. }";
const home = (name: string) => `/home/clot/${name}`;

type Entry = { bytes: Buffer; type?: "file" | "directory"; real?: string; mtime?: number };

/** A container with a folder of files, in memory. */
function fakeFs(): ClapFs & { files: Map<string, Entry> } {
  const files = new Map<string, Entry>();
  const at = (p: string) => files.get(files.get(p)?.real ?? p);
  return {
    files,
    realpath: async (_c, p, missingOk) => (files.has(p) ? (files.get(p)!.real ?? p) : missingOk ? p : undefined),
    stat: async (_c, p) => {
      const f = at(p);
      return f && { type: f.type ?? "file", size: f.bytes.length };
    },
    read: async (_c, p, max) => {
      const f = at(p);
      if (!f) throw new Error("none");
      if (f.bytes.length > max) throw new Error("too large");
      return f.bytes;
    },
    clapMtimes: async () => Object.fromEntries([...files.entries()].filter(([p]) => /\/clapboards\/[a-z0-9-]+\.clap$/.test(p)).map(([p, f]) => [/([a-z0-9-]+)\.clap$/.exec(p)![1], f.mtime ?? 0])),
  };
}

let store: Store;
let bus: EventBus;
let events: { type: string; data: any }[];
let container: ReturnType<typeof fakeFs>;
let service: ClapboardService;

const write = (slug: string, source: string, mtime?: number) => container.files.set(home(`clapboards/${slug}.clap`), { bytes: Buffer.from(source), mtime });

beforeEach(() => {
  store = new Store(":memory:");
  bus = new EventBus("b");
  events = [];
  bus.subscribe((e) => events.push({ type: e.type, data: e.data }));
  container = fakeFs();
  service = new ClapboardService({ store, bus, lint: inlineLint, fs: container, snapshot: (clot, path) => snapshotFile({ clot, path, fs: container, store: store.files }) });
});

describe("the lock for a main session", () => {
  it("lets it write a Clapboard and a picture in ~/clapboards/, and nothing else", () => {
    for (const file_path of ["/home/clot/clapboards/a.clap", "~/clapboards/a-b-1.clap", "/home/clot/clapboards/assets/x.png"]) expect(lockDecision("Write", { file_path }), file_path).toEqual({ ok: true });
    for (const file_path of ["/home/clot/clapboards/../x", "~/clapboards/../notes.txt", "/home/clot/notes.txt", "/home/clot/clapboards/a.txt", "/home/clot/clapboards/sub/a.clap", "/home/clot/clapboards/assets/../a.clap", "/home/clot/clapboards/A.clap", "/home/clot/clapboards/assets.clap"]) {
      expect(lockDecision("Edit", { file_path }), file_path).toMatchObject({ ok: false });
    }
    expect(isClapboardFile("/home/clot/clapboards/assets/x.png")).toBe(true);
    expect(clapboardSlugOf("/home/clot/clapboards/assets/x.png")).toBeUndefined();
    expect(assetPath("../x")).toBeUndefined();
  });

  it("refuses a path that leads out of ~/clapboards/ through a link, before the write", async () => {
    const options = turnOptions({ role: "main", prompt: "x", effort: "low", model: "m", onText: () => undefined }, { clot: "graphite", env: {}, clapboardPathOk: async (p) => !p.includes("linked") });
    const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
    const run = (file_path: string) => hook({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path } } as never, undefined, { signal: new AbortController().signal });
    expect(await run("/home/clot/clapboards/plain.clap")).toEqual({});
    expect(await run("/home/clot/clapboards/linked.clap")).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(await service.pathOk("graphite", "/home/clot/clapboards/new.clap")).toBe(true);
    container.files.set(home("clapboards/evil.clap"), { bytes: Buffer.from("x"), real: "/home/clot/.ssh/id_rsa" });
    expect(await service.pathOk("graphite", "/home/clot/clapboards/evil.clap")).toBe(false);
  });
});

describe("publishing", () => {
  it("stores version 1 of a good file, and answers with the address and the ClapboardLink", async () => {
    write("tracker", GOOD);
    const answer = await service.publish("Truecast", "tracker");
    expect(answer).toContain('Published "Tracker" as version 1');
    expect(answer).toContain("/c/Truecast/tracker");
    expect(answer).toContain("ClapboardLink to=tracker");
    expect(store.clapboards.get("Truecast", "tracker")).toMatchObject({ title: "Tracker", version: 1 });
    expect(store.clapboards.source("Truecast", "tracker")).toBe(GOOD);
    expect(events).toMatchObject([{ type: "clapboard.updated", data: { clot: "Truecast", slug: "tracker", version: 1 } }]);
  });

  it("returns the errors of a broken file, with their lines, and creates nothing", async () => {
    write("bad", "Title { Bad }\nButton primary ghost { Go }");
    const answer = await service.publish("Truecast", "bad");
    expect(answer).toContain("Not published");
    expect(answer).toContain("line 2");
    expect(answer).toContain("variant-conflict");
    expect(store.clapboards.list("Truecast")).toEqual([]);
    expect(events).toEqual([]);
  });

  it("refuses a file without a Title, a bad name, a missing or linked file, a folder and a file over 256 KB", async () => {
    write("notitle", "H1 { x }");
    expect(await service.publish("c", "notitle")).toContain("title-required");
    expect(await service.publish("c", "Bad_Name")).toContain("not a name");
    expect(await service.publish("c", "assets")).toContain("not a name");
    expect(await service.publish("c", "nothing")).toContain("no file at ~/clapboards/nothing.clap");
    container.files.set(home("clapboards/link.clap"), { bytes: Buffer.from(GOOD), real: "/home/clot/secret.txt" });
    container.files.set("/home/clot/secret.txt", { bytes: Buffer.from("secret") });
    expect(await service.publish("c", "link")).toContain("link to somewhere else");
    container.files.set(home("clapboards/dir.clap"), { bytes: Buffer.alloc(0), type: "directory" });
    expect(await service.publish("c", "dir")).toContain("not a regular file");
    write("huge", `Title { Huge }\nText { ${"a ".repeat(140_000)} }`);
    expect(await service.publish("c", "huge")).toMatch(/KB; a Clapboard may be at most 256 KB/);
    expect(store.clapboards.list("c")).toEqual([]);
  });

  it("copies the files it names, refuses a save naming a missing one, and drops a file no version names", async () => {
    container.files.set(home("out.csv"), { bytes: Buffer.from("a,b") });
    write("files", `${GOOD}\nFile path=~/out.csv`);
    await service.publish("c", "files");
    const [file] = store.clapboards.files("c", "files");
    expect(file).toMatchObject({ path: "~/out.csv", name: "out.csv", size: 3 });
    expect(store.files.get(file.id)).toBeDefined();
    write("files", `${GOOD}\nFile path=~/gone.csv`);
    expect(await service.publish("c", "files")).toContain("There is no file at `~/gone.csv`");
    expect(store.clapboards.get("c", "files")!.version).toBe(1);
    // A version without the file, then fifty more: the file is named by no kept version, so it goes.
    write("files", GOOD);
    for (let i = 0; i < KEEP_VERSIONS; i += 1) await service.publish("c", "files");
    // A file copied minutes ago may belong to something still being published, so the sweep leaves it until the grace has passed.
    expect(store.files.get(file.id)).toBeDefined();
    store.files.gc(Date.now() + GC_GRACE_MS + 1000);
    expect(store.files.get(file.id)).toBeUndefined();
  });

  it("never lets an unpublish name reach outside the Clapboard's own folder", async () => {
    write("a", GOOD);
    await service.publish("c", "a");
    for (const slug of ["../c/a", "..", "a/../a", "A", ""]) expect(await service.unpublish("c", slug), slug).toContain("no published Clapboard");
    expect(store.clapboards.get("c", "a")).toBeDefined();
    expect(store.clapboards.source("c", "a")).toBe(GOOD);
  });

  it("keeps saves and an unpublish in the order they came: a save after the unpublish does not bring the board back", async () => {
    write("a", GOOD);
    await service.publish("c", "a");
    write("a", `${GOOD}
Text { newer }`);
    const save = service.afterTool("c", "Edit", { file_path: home("clapboards/a.clap") });
    const gone = service.unpublish("c", "a");
    const late = service.afterTool("c", "Edit", { file_path: home("clapboards/a.clap") });
    expect(await save).toContain("version 2");
    expect(await gone).toContain("Unpublished");
    expect(await late).toBeUndefined();
    expect(store.clapboards.get("c", "a")).toBeUndefined();
  });

  it("keeps the newest fifty versions", async () => {
    write("many", GOOD);
    for (let i = 0; i < KEEP_VERSIONS + 5; i += 1) await service.publish("c", "many");
    const versions = store.clapboards.versions("c", "many");
    expect(versions).toHaveLength(KEEP_VERSIONS);
    expect(versions[0]!.version).toBe(KEEP_VERSIONS + 5);
    expect(store.clapboards.source("c", "many", 1)).toBeUndefined();
    expect(store.clapboards.source("c", "many", 6)).toBe(GOOD);
  });

  it("lists, unpublishes (versions and saved values go, the file stays), and says so for an unknown name", async () => {
    write("a", GOOD);
    await service.publish("c", "a");
    store.clapboards.setState("c", "a", "done", true, 1);
    expect(service.list("c")).toContain("a:");
    expect(await service.unpublish("c", "a")).toContain("Unpublished");
    expect(store.clapboards.get("c", "a")).toBeUndefined();
    expect(store.clapboards.state("c", "a")).toEqual({});
    expect(container.files.has(home("clapboards/a.clap"))).toBe(true);
    expect(await service.unpublish("c", "a")).toContain("no published Clapboard");
    expect(service.list("c")).toContain("No Clapboards");
  });
});

describe("live editing", () => {
  const edit = (slug: string, tool = "Edit") => service.afterTool("c", tool, { file_path: `/home/clot/clapboards/${slug}.clap` });
  beforeEach(async () => {
    write("live", GOOD);
    await service.publish("c", "live");
    events.length = 0;
  });

  it("stores a good save as the next version and tells the UI", async () => {
    write("live", `${GOOD}\nText { More. }`);
    expect(await edit("live")).toContain("version 2");
    expect(store.clapboards.get("c", "live")!.version).toBe(2);
    expect(events).toMatchObject([{ type: "clapboard.updated", data: { slug: "live", version: 2 } }]);
  });

  it("returns a broken save's errors as context and leaves the last good version", async () => {
    write("live", `${GOOD}\nButton primary ghost { Go }`);
    const context = await edit("live", "Write");
    expect(context).toContain("NOT stored");
    expect(context).toContain("variant-conflict");
    expect(context).toContain("still sees version 1");
    expect(store.clapboards.get("c", "live")!.version).toBe(1);
    expect(store.clapboards.source("c", "live")).toBe(GOOD);
    expect(events).toEqual([]);
  });

  it("covers MultiEdit and NotebookEdit too, and does nothing for another file, an unpublished slug or a path that is not plain", async () => {
    write("live", `${GOOD}\nText { x }`);
    expect(await service.afterTool("c", "MultiEdit", { file_path: home("clapboards/live.clap") })).toContain("version 2");
    write("live", `${GOOD}\nText { y }`);
    expect(await service.afterTool("c", "NotebookEdit", { notebook_path: home("clapboards/live.clap") })).toContain("version 3");
    write("other", GOOD);
    expect(await edit("other")).toBeUndefined();
    expect(await service.afterTool("c", "Edit", { file_path: "/home/clot/notes.md" })).toBeUndefined();
    expect(await service.afterTool("c", "Edit", { file_path: "/home/clot/clapboards/../clapboards/live.clap" })).toBeUndefined();
    expect(await service.afterTool("c", "Read", { file_path: home("clapboards/live.clap") })).toBeUndefined();
    expect(store.clapboards.get("c", "other")).toBeUndefined();
  });

  it("is the calling Clot's: another Clot's Clapboard of the same name is not touched", async () => {
    write("live", `${GOOD}\nText { z }`);
    expect(await service.afterTool("other-clot", "Edit", { file_path: home("clapboards/live.clap") })).toBeUndefined();
    expect(store.clapboards.get("c", "live")!.version).toBe(1);
  });

  it("notices a published file changed by a shell command that names it, once, and does not repeat an error", async () => {
    write("live", `${GOOD}\nText { by shell }`, Math.floor(Date.now() / 1000) + 100);
    // A command that does not name the Clapboards folder or a .clap file did not write one, so a file another session changed is not its business.
    expect(await service.afterTool("c", "Bash", { command: "find . -name '*.ts' | wc -l" })).toBeUndefined();
    expect(await service.afterTool("c", "Bash", { command: "sed -i s/a/b/ ~/clapboards/live.clap" })).toContain("version 2");
    // The file's own time is older than the version just made (the shell wrote it before the daemon read it).
    container.files.get(home("clapboards/live.clap"))!.mtime = Math.floor(Date.now() / 1000);
    expect(await service.afterTool("c", "Bash", { command: "ls ~/clapboards" })).toBeUndefined();
    // A bare file name counts as naming a .clap file.
    write("live", `${GOOD}\nText { same second }`, Date.now() / 1000 + 200);
    expect(await service.afterTool("c", "Bash", { command: "vim live.clap" })).toContain("version 3");
    write("live", "Title { T }\nButton primary ghost { Go }", Math.floor(Date.now() / 1000) + 300);
    expect(await service.afterTool("c", "Bash", { command: "echo x > ~/clapboards/live.clap" })).toContain("NOT stored");
    expect(await service.afterTool("c", "Bash", { command: "echo x > ~/clapboards/live.clap" })).toBeUndefined();
  });

  it("leaves another Clapboard alone when the command names the file of one", async () => {
    write("other", GOOD);
    await service.publish("c", "other");
    write("live", `${GOOD}\nText { by shell }`, Math.floor(Date.now() / 1000) + 100);
    write("other", `${GOOD}\nText { also changed }`, Math.floor(Date.now() / 1000) + 100);
    expect(await service.afterTool("c", "Bash", { command: "sed -i s/a/b/ ~/clapboards/live.clap" })).toContain("version 2");
    expect(store.clapboards.get("c", "other")!.version).toBe(1);
  });
});

describe("what the user saved", () => {
  beforeEach(async () => {
    write("list", `${GOOD}\ndone = stored(false);`);
    await service.publish("c", "list");
  });

  it("is what clapboard_state returns, and survives a version that no longer declares it, which the Clot is told of", async () => {
    store.clapboards.setState("c", "list", "done", true, 10);
    expect(service.stateText("c", "list")).toContain("- done: true");
    write("list", GOOD);
    const answer = await service.publish("c", "list");
    expect(answer).toContain("no longer declares `done`");
    expect(store.clapboards.state("c", "list").done!.value).toBe(true);
    expect(service.stateText("c", "nothing")).toContain("no published Clapboard");
  });

  it("keeps the newest write of a variable, by the time it was made, and caps what one may hold", () => {
    expect(store.clapboards.setState("c", "list", "n", 1, 100)).toBe(true);
    expect(store.clapboards.setState("c", "list", "n", 0, 50)).toBe(false);
    expect(store.clapboards.state("c", "list").n!.value).toBe(1);
    expect(store.clapboards.setState("c", "list", "n", 2, 100)).toBe(true);
    expect(store.clapboards.setState("c", "list", "big", "x".repeat(70_000), 1)).toBe(false);
    for (let i = 0; i < 200; i += 1) store.clapboards.setState("c", "list", `v${i}`, i, 1);
    expect(store.clapboards.setState("c", "list", "one-too-many", 1, 1)).toBe(false);
  });
});

describe("the image proxy", () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
  let calls: string[];
  let n = 0;
  const proxy = (res: { status?: number; type?: string; body?: Buffer; truncated?: boolean }) => {
    calls = [];
    return new ImgProxy({
      dir: `${store.files.dir}-img${(n += 1)}`,
      fetch: async (url) => (calls.push(url), { status: res.status ?? 200, headers: { "content-type": res.type ?? "image/png" }, body: res.body ?? PNG, truncated: res.truncated ?? false, url }),
    });
  };

  it("gives a public https image as the type its bytes say, and caches it", async () => {
    const p = proxy({});
    expect(await p.get("https://example.com/a.png")).toMatchObject({ type: "image/png" });
    await p.get("https://example.com/a.png");
    expect(calls).toHaveLength(1);
  });

  it("refuses http, a non-image, a script in an image's clothes, SVG, a large image and a failed fetch", async () => {
    await expect(proxy({}).get("http://example.com/a.png")).rejects.toThrow(/https/);
    await expect(proxy({ type: "text/html", body: Buffer.from("<html>") }).get("https://example.com/")).rejects.toThrow(/not an image/);
    await expect(proxy({ type: "image/png", body: Buffer.from("<script>alert(1)</script>") }).get("https://example.com/a.png")).rejects.toThrow(/Only PNG/);
    await expect(proxy({ type: "image/svg+xml", body: Buffer.from("<svg onload=alert(1)/>") }).get("https://example.com/a.svg")).rejects.toThrow(/Only PNG/);
    await expect(proxy({ body: Buffer.concat([PNG, Buffer.alloc(11 * 1024 * 1024)]) }).get("https://example.com/big.png")).rejects.toThrow(/10 MB/);
    await expect(proxy({ truncated: true }).get("https://example.com/big.png")).rejects.toThrow(/10 MB/);
    await expect(proxy({ status: 404 }).get("https://example.com/missing.png")).rejects.toThrow(/could not be loaded/);
  });

  it("writes the real reason to the log when a public image could not be fetched, while the user only reads that it could not be loaded", async () => {
    const lines: string[] = [];
    const broken = new ImgProxy({ dir: `${store.files.dir}-imglog`, log: (t) => lines.push(t), fetch: async () => Promise.reject(new TypeError("Invalid IP address: undefined")) });
    await expect(broken.get("https://example.com/a.png")).rejects.toThrow(/could not be loaded/);
    expect(lines).toEqual(["[img] example.com could not be fetched: Invalid IP address: undefined"]);
  });

  it("refuses private and loopback addresses, and a name that resolves to one, before any connection", async () => {
    // The real fetch, with DNS replaced: the address is refused before anything is sent.
    const real = new ImgProxy({ dir: `${store.files.dir}-imgreal`, lookup: async (host) => (host === "internal.example" ? ["10.0.0.5"] : ["93.184.216.34"]) });
    await expect(real.get("https://127.0.0.1/x.png")).rejects.toThrow(/cannot be used/);
    await expect(real.get("https://[::1]/x.png")).rejects.toThrow(/cannot be used/);
    await expect(real.get("https://internal.example/x.png")).rejects.toThrow(/cannot be used/);
    await expect(real.get("https://169.254.169.254/latest/meta-data")).rejects.toThrow(/cannot be used/);
    await expect(real.get("http://example.com/a.png")).rejects.toThrow(/https/);
  });
});

describe("the Clapboard tools", () => {
  it("act on the calling Clot's Clapboards, whatever a tool argument says, and exist on the main session's server and a worker's", async () => {
    const { clapboardTools } = await import("../src/tools.js");
    const { toolServer, workerToolServer } = await import("../src/agent/tool-server.js");
    write("mine", GOOD);
    const mine = clapboardTools(service, "Truecast");
    expect(await mine.publish("mine")).toContain("/c/Truecast/mine");
    expect(await clapboardTools(service, "Other").list()).toContain("No Clapboards");
    expect(await mine.list()).toContain("mine");
    expect(await mine.versions("mine")).toContain("version 1");
    expect(await mine.state("mine")).toContain("not saved anything");
    expect(await mine.unpublish("mine")).toContain("Unpublished");

    const names = (server: { instance: unknown }) => Object.keys((server.instance as { _registeredTools: Record<string, unknown> })._registeredTools).filter((n) => n.startsWith("clapboard_")).sort();
    const expected = ["clapboard_list", "clapboard_publish", "clapboard_state", "clapboard_unpublish", "clapboard_versions"];
    expect(names(toolServer({ clapboards: mine } as never))).toEqual(expected);
    expect(names(workerToolServer({ askMain: async () => "", clapboards: mine }))).toEqual(expected);
    expect(names(workerToolServer({ askMain: async () => "" }))).toEqual([]);
  });
});
