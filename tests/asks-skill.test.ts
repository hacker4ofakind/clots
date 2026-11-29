import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Asks, type AskRow } from "../src/asks.js";
import { type SkillPayload, askShareSkill, skillKind } from "../src/asks/skill.js";
import { SkillStore } from "../src/browser/teach/skills.js";
import { Store } from "../src/store.js";
import { FakeConversation } from "./helpers/conversation.js";

const md = (name: string) => `---\nname: ${name}\ndescription: Does ${name}.\n---\n# ${name}\n`;
let root: string;
let skills: SkillStore;
let store: Store;
let asks: Asks;
let now = 1_000_000;
let kicked: string[];
let kind: ReturnType<typeof skillKind>;

const rows = () => store.openAsks().filter((r) => r.kind === "skill") as AskRow<SkillPayload>[];
const share = (name = "book-a-table", clot = "graphite") => askShareSkill({ asks, kind, skills, scopeOf: (c) => skills.scopeOfClot(c) }, { clot, name });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "skill-ask-"));
  skills = new SkillStore(root);
  store = new Store(":memory:");
  kicked = [];
  for (const name of ["graphite", "home"]) {
    store.upsertClot(name);
    store.createSession({ id: `s-${name}`, clot: name, seed: null });
  }
  skills.save("graphite", "book-a-table", new Map([["SKILL.md", Buffer.from(md("book-a-table"))]]));
  kind = skillKind({ skills, scopeOf: (c) => skills.scopeOfClot(c) });
  asks = new Asks({ store, conv: new FakeConversation(), now: () => now, kick: (clot) => void kicked.push(clot), after: () => () => undefined, emit: () => undefined, timeoutMs: () => 10 * 60_000, kinds: [kind] });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("the Share skill ask", () => {
  it("opens with the skill's name and description", async () => {
    expect(await share()).toBe(kind.texts.filed);
    const [row] = rows();
    expect(row.payload).toEqual({ clot: "graphite", name: "book-a-table" });
    const view = asks.snapshot(row)!.view;
    expect(view.heading).toBe("Share graphite's skill with every Clot?");
    expect(view.rows).toContainEqual({ label: "Skill", value: "book-a-table" });
    expect(view.body).toBe("Does book-a-table.");
    expect(view.labels).toEqual({ allow: "Share", block: "Keep" });
  });

  it("refuses a skill the Clot does not have, or that every Clot has already, without asking", async () => {
    expect(await share("nope")).toMatch(/no taught skill/i);
    skills.save("all", "book-a-table", new Map([["SKILL.md", Buffer.from(md("book-a-table"))]]));
    expect(await share()).toMatch(/already/i);
    expect(rows()).toHaveLength(0);
  });

  it("is asked once while one is open", async () => {
    await share();
    expect(await share()).toBe(kind.texts.already);
    expect(rows()).toHaveLength(1);
  });

  it("Allow moves the skill to all/ and tells the Clot", async () => {
    await share();
    const [row] = rows();
    await asks.answer(row.id, { action: "allow" });
    expect(skills.list("graphite")).toEqual([]);
    expect(skills.list("all").map((s) => s.name)).toEqual(["book-a-table"]);
    expect(rows()).toHaveLength(0);
  });

  it("Block keeps the skill with the Clot", async () => {
    await share();
    await asks.answer(rows()[0].id, { action: "block" });
    expect(skills.list("graphite").map((s) => s.name)).toEqual(["book-a-table"]);
    expect(skills.list("all")).toEqual([]);
  });

  it("an Allow that cannot move it (all/ got that name meanwhile) closes as failed and keeps the skill", async () => {
    await share();
    skills.save("all", "book-a-table", new Map([["SKILL.md", Buffer.from(md("book-a-table"))]]));
    const r = await asks.answer(rows()[0].id, { action: "allow" });
    expect(r).toMatchObject({ result: "failed" });
    expect(skills.list("graphite").map((s) => s.name)).toEqual(["book-a-table"]);
  });

  it("is withdrawn never: the skill going away is the only thing that ends it", () => {
    expect(kind.stale).toBeUndefined();
  });

  it("a deadline blocks it (silence never shares)", async () => {
    await share();
    now += 11 * 60_000;
    await asks.sweep(false);
    expect(skills.list("all")).toEqual([]);
    expect(rows()).toHaveLength(0);
  });
});
