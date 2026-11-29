import { beforeEach, describe, expect, it, vi } from "vitest";
import { Clot } from "../src/clot.js";
import { createChecker } from "../src/claritee/check.js";
import { inlineLint } from "../src/claritee/lint-pool.js";
import { ConversationService } from "../src/conversation/conversation.js";
import { snapshotFile, type ContainerFs } from "../src/files/snapshot.js";
import { MAX_INLINE_IMAGE_BYTES } from "../src/files/raster.js";
import { MAX_FILE_BYTES } from "../src/files/store.js";
import { Store } from "../src/store.js";
import { EventBus } from "../src/ui-api/events.js";
import type { AgentRunner, TurnHandle, TurnRequest } from "../src/agent/runner.js";

/**
 * A session that writes rounds of text and, after each, is asked whether it may stop, as Claude Code asks the Stop hook.
 * A reason sends it on into the next round, and is kept.
 */
class StopRunner implements AgentRunner {
  rounds: string[][] = [];
  reasons: string[] = [];
  startTurn(req: TurnRequest): TurnHandle {
    const done = (async () => {
      for (let i = 0; i < this.rounds.length; i += 1) {
        for (const [n, text] of this.rounds[i].entries()) {
          const key = `msg_${i}:${n}`;
          // The first round is streamed; the rest is the session answering a hook, which the UI is not shown.
          if (i === 0) req.onTextDelta?.(key, text.slice(0, 5));
          req.onText(text, key);
        }
        if (req.role !== "main" || !req.onStop) break;
        const reason = await req.onStop({ lastMessage: this.rounds[i].at(-1) });
        if (reason === undefined) break;
        this.reasons.push(reason);
      }
      return { sessionId: req.newSessionId ?? req.resume ?? "", contextPercent: 5, ok: true, responded: true };
    })();
    return { push: () => false, stop: () => undefined, done };
  }
}

/** A container with a few files in it. */
function containerWith(files: Record<string, { type?: "file" | "directory"; bytes?: Buffer; size?: number; real?: string }>): ContainerFs & { files: typeof files } {
  const at = (p: string) => files[files[p]?.real ?? p];
  return {
    files,
    realpath: async (_c, p) => (files[p] ? (files[p].real ?? p) : undefined),
    stat: async (_c, p) => {
      const f = at(p);
      return f && { type: f.type ?? "file", size: f.size ?? f.bytes?.length ?? 0 };
    },
    read: async (_c, p) => at(p)?.bytes ?? Buffer.alloc(0),
  };
}

let store: Store;
let bus: EventBus;
let events: { type: string; data: any }[];
let conv: ConversationService;
let runner: StopRunner;
let clot: Clot;
let container: ReturnType<typeof containerWith>;
let n: number;

beforeEach(async () => {
  store = new Store(":memory:");
  bus = new EventBus("b");
  events = [];
  bus.subscribe((e) => events.push({ type: e.type, data: e.data }));
  n = 0;
  const check = createChecker(inlineLint);
  conv = new ConversationService({ store, bus, now: () => 1000 + n, newId: () => `id${(n += 1)}`, check });
  runner = new StopRunner();
  container = containerWith({ "/home/clot/out.csv": { bytes: Buffer.from("a,b\n1,2\n") } });
  clot = new Clot({
    name: "graphite",
    store,
    conv,
    router: { decide: async () => ({ effort: "low" as const }) },
    runner,
    timeZone: "UTC",
    rolloverPercent: 65,
    now: () => new Date("2026-10-10T12:00:00Z"),
    newId: () => `s${(n += 1)}`,
    schedule: () => undefined,
    widgets: { check, snapshot: (name, path, kind) => snapshotFile({ clot: name, path, fs: container, store: store.files, image: kind === "image" }) },
  });
  await clot.init();
});

const say = async (text: string) => clot.onMessage({ id: `u${(n += 1)}`, text, at: new Date() });
const replies = () => store.conversation.list("graphite").filter((m) => m.kind === "clot").reverse();
const blocksOf = (id: string) => store.conversation.blocksOf(id);

const BROKEN = "```claritee\nCard {\n  Button primary ghost { Go }\n}\n```";
const FIXED = "```claritee\nCard {\n  Button primary { Go }\n}\n```";

describe("a main turn's widgets", () => {
  it("shows a good block at once, and no turn is sent back", async () => {
    runner.rounds = [[`Here.\n\n${FIXED}`]];
    await say("plan it");
    const [m] = replies();
    expect(blocksOf(m.id)).toEqual([{ index: 0, status: "ok" }]);
    expect(runner.reasons).toEqual([]);
  });

  it("stops a turn with a broken block once, with the errors and their lines, and splices the fixed block into the same message", async () => {
    const prose = "Here is the plan.\n\n";
    const after = "\n\nTell me what to change.";
    runner.rounds = [[`${prose}${BROKEN}${after}`], [FIXED]];
    await say("plan it");

    expect(runner.reasons).toHaveLength(1);
    expect(runner.reasons[0]).toContain("variant-conflict");
    expect(runner.reasons[0]).toContain("line 2");
    const list = replies();
    // No second message was posted for the rewrite, and none was streamed.
    expect(list).toHaveLength(1);
    expect(list[0].text).toBe(`${prose}${FIXED}${after}`);
    expect(blocksOf(list[0].id)).toEqual([{ index: 0, status: "ok" }]);
    expect(events.filter((e) => (e.type === "message.created" || e.type === "message.done") && e.data.message.kind === "clot")).toHaveLength(1);
    expect(events.filter((e) => e.type === "message.delta")).toHaveLength(1);
    expect(events.filter((e) => e.type === "message.updated")).toHaveLength(1);
    expect(events.find((e) => e.type === "message.updated")!.data.message).toMatchObject({ id: list[0].id, text: `${prose}${FIXED}${after}`, blocks: [{ index: 0, status: "ok" }] });
    // While the rewrite was pending, the block was a skeleton on the UI's side.
    const statuses = events.filter((e) => e.type === "message.done").map((e) => e.data.message.blocks?.[0]?.status);
    expect(statuses).toEqual(["retrying"]);
  });

  it("fails a block after two rewrites that did not fix it, and the turn ends", async () => {
    runner.rounds = [[`Hi.\n${BROKEN}`], [BROKEN], [BROKEN]];
    await say("plan it");
    expect(runner.reasons).toHaveLength(2);
    const [m] = replies();
    expect(blocksOf(m.id)).toMatchObject([{ index: 0, status: "failed" }]);
    expect(m.text).toBe(`Hi.\n${BROKEN}`);
    expect(events.filter((e) => (e.type === "message.created" || e.type === "message.done") && e.data.message.kind === "clot")).toHaveLength(1);
  });

  it("writes one daemon log line for each time the Stop hook blocks, and one when it gives up, naming the Clot and the message", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      runner.rounds = [[`Hi.
${BROKEN}`], [BROKEN], [BROKEN]];
      await say("plan it");
      const [m] = replies();
      const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("widget Stop hook"));
      expect(lines).toEqual([
        `[graphite] widget Stop hook: blocked the stop, rewrite 1 of 2: ${m.id}#0 (variant-conflict)`,
        `[graphite] widget Stop hook: blocked the stop, rewrite 2 of 2: ${m.id}#0 (variant-conflict)`,
        `[graphite] widget Stop hook: giving up after 2 rewrites, shown as failed: ${m.id}#0 (variant-conflict)`,
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it("rewrites only the broken block of several, in order", async () => {
    const good = "```claritee\nText { fine }\n```";
    runner.rounds = [[`A\n${good}\nB\n${BROKEN}\nC`], [FIXED]];
    await say("plan it");
    const [m] = replies();
    expect(m.text).toBe(`A\n${good}\nB\n${FIXED}\nC`);
    expect(blocksOf(m.id).map((b) => b.status)).toEqual(["ok", "ok"]);
    expect(runner.reasons[0]).toContain("Block 1:");
  });

  it("shows a block that has only warnings, and gives the Clot a note for its next turn", async () => {
    runner.rounds = [["```claritee\nCard flat=true { Text { hi } }\n```"]];
    await say("plan it");
    const [m] = replies();
    expect(blocksOf(m.id)).toEqual([{ index: 0, status: "ok" }]);
    expect(runner.reasons).toEqual([]);
    expect(store.notes("graphite").map((x) => x.text).join(" ")).toContain("Write `flat` instead of `flat=true`");
  });

  it("settles a block that is still waiting when the turn ends some other way", async () => {
    // A turn with no stop hook (it was cut off): the widget is checked at its end, and a broken one is failed, never left a skeleton.
    runner.startTurn = (req) => {
      req.onText(`x\n${BROKEN}`);
      return { push: () => false, stop: () => undefined, done: Promise.resolve({ sessionId: "s", contextPercent: 1, ok: true, responded: true }) };
    };
    await say("plan it");
    expect(blocksOf(replies()[0].id)).toMatchObject([{ index: 0, status: "failed" }]);
  });

  it("gives an unclosed fence the failed state, never an endless skeleton", async () => {
    runner.rounds = [["Start\n```claritee\nCard {"], ["```claritee\nCard {"], ["```claritee\nCard {"]];
    await say("plan it");
    expect(blocksOf(replies()[0].id)).toMatchObject([{ status: "failed" }]);
  });
});

describe("files a widget names", () => {
  it("stores a copy when the turn ends, and the copy does not change when the file does", async () => {
    runner.rounds = [["Here it is.\n```claritee\nFile path=~/out.csv\n```"]];
    await say("export it");
    const [m] = replies();
    const [block] = blocksOf(m.id);
    expect(block).toMatchObject({ index: 0, status: "ok", files: [{ path: "~/out.csv", name: "out.csv", size: 8 }] });
    const row = store.files.get(block.files![0].id)!;
    expect(store.files.read(row)!.toString()).toBe("a,b\n1,2\n");
    container.files["/home/clot/out.csv"] = { bytes: Buffer.from("changed") };
    expect(store.files.read(store.files.get(block.files![0].id)!)!.toString()).toBe("a,b\n1,2\n");
  });

  it("a file handed over, changed afterwards and handed over again: the first card keeps the original, the second has the new content", async () => {
    const path = "~/exports/open-issues.csv";
    container.files["/home/clot/exports/open-issues.csv"] = { bytes: Buffer.from("number,title\n1,a\n") };
    runner.rounds = [[`Here it is.\n\`\`\`claritee\nFile path=${path}\n\`\`\``]];
    await say("export the issues");
    // A worker adds a column between the turns, in place.
    container.files["/home/clot/exports/open-issues.csv"] = { bytes: Buffer.from("number,title,note\n1,a,x\n") };
    runner.rounds = [[`Here it is again.\n\`\`\`claritee\nFile path=${path}\n\`\`\``]];
    await say("add a note column");
    const [first, second] = replies();
    const firstFile = blocksOf(first.id)[0]!.files![0]!;
    const secondFile = blocksOf(second.id)[0]!.files![0]!;
    expect(firstFile.id).not.toBe(secondFile.id);
    expect(store.files.read(store.files.get(firstFile.id)!)!.toString()).toBe("number,title\n1,a\n");
    expect(store.files.read(store.files.get(secondFile.id)!)!.toString()).toBe("number,title,note\n1,a,x\n");
    expect([firstFile.name, secondFile.name]).toEqual(["open-issues.csv", "open-issues.csv"]);
  });

  it("is a skeleton until the copy is made, not before", async () => {
    runner.rounds = [["```claritee\nFile path=~/out.csv\n```"]];
    await say("export it");
    const done = events.find((e) => e.type === "message.done")!;
    expect(done.data.message.blocks).toMatchObject([{ status: "retrying" }]);
    expect(events.some((e) => e.type === "widget.status" && e.data.block.status === "ok" && e.data.block.files.length === 1)).toBe(true);
  });

  const refusals: [string, Record<string, any>, RegExp][] = [
    ["a missing path", {}, /There is no file at `~\/nothing.csv`/],
    ["a directory", { "/home/clot/nothing.csv": { type: "directory" } }, /folder, not a file/],
    ["a 101 MB file", { "/home/clot/nothing.csv": { size: MAX_FILE_BYTES + 1024 * 1024 } }, /at most 100 MB/],
    ["a credentials file", { "/home/clot/.claude/.credentials.json": { bytes: Buffer.from("x") } }, /credentials/],
    ["the browser profile's cookies", { "/home/clot/.config/clot-chromium/Default/Cookies": { bytes: Buffer.from("x") } }, /credentials/],
    ["a symlink to a credentials file", { "/home/clot/nothing.csv": { real: "/home/clot/.claude/.credentials.json" }, "/home/clot/.claude/.credentials.json": { bytes: Buffer.from("x") } }, /credentials/],
  ];
  for (const [name, files, reason] of refusals) {
    it(`blocks the turn with the reason for ${name}`, async () => {
      Object.assign(container.files, files);
      const path = name === "a credentials file" ? "~/.claude/.credentials.json" : name === "the browser profile's cookies" ? "~/.config/clot-chromium/Default/Cookies" : "~/nothing.csv";
      runner.rounds = [[`Here.\n\`\`\`claritee\nFile path=${path}\n\`\`\``], ["```claritee\nText { no file after all }\n```"]];
      await say("export it");
      expect(runner.reasons).toHaveLength(1);
      expect(runner.reasons[0]).toMatch(reason);
      // Nothing was stored for it.
      expect(store.files.gc()).toBe(0);
      expect(replies()[0].text).toContain("no file after all");
    });
  }
});

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const fence = (source: string) => `\`\`\`claritee\n${source}\n\`\`\``;

describe("pictures a widget names by a path in the container", () => {
  const shot = "/home/clot/checks/w1/01-home.png";

  it("copies the picture when the turn ends and stores its id and its sniffed type in the block", async () => {
    container.files[shot] = { bytes: PNG };
    runner.rounds = [[`Checked.\n${fence("Image src=~/checks/w1/01-home.png { The home page }")}`]];
    await say("show me");
    const [m] = replies();
    const [block] = blocksOf(m.id);
    expect(runner.reasons).toEqual([]);
    expect(block).toMatchObject({ index: 0, status: "ok", files: [{ path: "~/checks/w1/01-home.png", name: "01-home.png", size: PNG.length }] });
    const row = store.files.get(block.files![0].id)!;
    expect(row.mime).toBe("image/png");
    expect(store.files.read(row)!.equals(PNG)).toBe(true);
  });

  it("takes the type from the bytes, not from the name", async () => {
    container.files["/home/clot/checks/w1/shot.txt"] = { bytes: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(20)]) };
    runner.rounds = [[fence("Image src=~/checks/w1/shot.txt")]];
    await say("show me");
    expect(store.files.get(blocksOf(replies()[0].id)[0].files![0].id)!.mime).toBe("image/jpeg");
  });

  it("shows an image of ~/clapboards/assets/ by its own route, without copying it", async () => {
    runner.rounds = [[fence("Image src=~/clapboards/assets/x.png")]];
    await say("show me");
    expect(blocksOf(replies()[0].id)).toEqual([{ index: 0, status: "ok" }]);
  });

  const refusals: [string, Record<string, any>, string, RegExp][] = [
    ["a 12 MB PNG", { [shot]: { size: 12 * 1024 * 1024, bytes: PNG } }, "~/checks/w1/01-home.png", /at most 10 MB/],
    ["an SVG", { "/home/clot/checks/w1/x.svg": { bytes: Buffer.from("<svg onload=alert(1)/>") } }, "~/checks/w1/x.svg", /not a PNG, JPEG, WebP or GIF/],
    ["an SVG named .png", { "/home/clot/checks/w1/x.png": { bytes: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>") } }, "~/checks/w1/x.png", /not a PNG, JPEG, WebP or GIF/],
    ["a text file", { "/home/clot/notes.txt": { bytes: Buffer.from("hello") } }, "~/notes.txt", /not a PNG, JPEG, WebP or GIF/],
    ["a missing file", {}, "~/checks/w1/gone.png", /There is no file/],
    ["the browser profile's cookies", { "/home/clot/.config/clot-chromium/Default/Cookies": { bytes: PNG } }, "~/.config/clot-chromium/Default/Cookies", /credentials/],
  ];
  for (const [name, files, path, reason] of refusals) {
    it(`sends the turn back with the reason for ${name}, and stores nothing`, async () => {
      Object.assign(container.files, files);
      runner.rounds = [[`Checked.\n${fence(`Image src=${path}`)}`], [fence("Text { no picture after all }")]];
      await say("show me");
      expect(runner.reasons).toHaveLength(1);
      expect(runner.reasons[0]).toMatch(reason);
      expect(store.files.gc()).toBe(0);
      expect(replies()[0].text).toContain("no picture after all");
    });
  }

  it("sends the turn back for a computed src that names a path", async () => {
    container.files[shot] = { bytes: PNG };
    runner.rounds = [[fence('n = "01-home";\nImage src=["~/checks/w1/" + n + ".png"]')], [fence("Image src=~/checks/w1/01-home.png")]];
    await say("show me");
    expect(runner.reasons).toHaveLength(1);
    expect(runner.reasons[0]).toMatch(/written out/);
    expect(blocksOf(replies()[0].id)[0]).toMatchObject({ status: "ok", files: [{ path: "~/checks/w1/01-home.png" }] });
  });

  it("holds a path named by both an Image and a File to the picture rules", async () => {
    container.files["/home/clot/checks/w1/big.png"] = { size: MAX_INLINE_IMAGE_BYTES + 1, bytes: PNG };
    runner.rounds = [[fence("File path=~/checks/w1/big.png\nImage src=~/checks/w1/big.png")], [fence("Text { fine }")]];
    await say("show me");
    expect(runner.reasons[0]).toMatch(/at most 10 MB/);
  });
});
