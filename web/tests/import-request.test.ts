import { importBodySchema, importFilesBodySchema, IMPORT_LIMITS } from "@clots/ui-api-schemas";
import { describe, expect, it } from "vitest";
import { buildRequests, type ImportChoices } from "@/lib/import/request";
import { CHANGED_WHILE_IMPORTING, type Manifest } from "@/lib/import/scan";

const bytes = (n: number, ch = "a") => new TextEncoder().encode(ch.repeat(n));
const manifest: Manifest = {
  plugins: [
    { id: "pro@m", name: "pro", marketplace: "m", kind: "git", source: { type: "github", repo: "o/r" }, description: "", hasHooks: false, mcp: false, off: false, leftOut: [], files: async () => [{ path: "skills/p/SKILL.md", data: bytes(3) }] },
  ],
  services: [],
  skills: [
    { type: "skill", name: "big", description: "", leftOut: [], files: async () => Array.from({ length: 5 }, (_, i) => ({ path: `skills/big/f${i}`, data: bytes(1000 * 1024) })) },
    { type: "skill", name: "gone", description: "", leftOut: [], files: async () => Promise.reject(new Error("changed")) },
    { type: "skill", name: "bad:name", description: "", leftOut: [], files: async () => [{ path: "skills/x/SKILL.md", data: bytes(1) }] },
  ],
  agents: [],
  commands: [],
  rules: [{ path: "CLAUDE.md", text: "x", imports: false }],
  projects: [{ folder: "-p", newest: 1, files: [{ name: "a.md", text: "A" }], index: "- [A](a.md)" }],
};

const choices: ImportChoices = {
  importId: "imp-1",
  clot: "Home",
  checked: { p0: true, s0: true, s1: true, s2: true, r0: true },
  scope: { s0: "Web" },
  memories: { m0: "-p", m1: null },
  memoryClots: { m0: "Web", m1: "Home" },
};

describe("buildRequests", () => {
  it("splits uploads under 4 MB, sends git plugins by reference, and fails only the rows that cannot be read", async () => {
    const { uploads, body, failed } = await buildRequests(manifest, choices);
    expect(uploads.length).toBeGreaterThan(1);
    for (const upload of uploads) {
      expect(JSON.stringify(upload).length).toBeLessThan(IMPORT_LIMITS.requestBytes);
      expect(importFilesBodySchema.safeParse(upload).success).toBe(true);
    }
    expect(new Set(uploads.map((u) => u.key))).toEqual(new Set(["s0"]));
    expect(importBodySchema.safeParse(body).success).toBe(true);
    expect(body.items.map((i) => i.kind)).toEqual(["git-plugin", "skill", "rule", "memory"]);
    expect(body.items[1]).toMatchObject({ clot: "Web", name: "big" });
    expect(body.items[3]).toMatchObject({ clot: "Web", folder: "-p", index: "- [A](a.md)" });
    expect(failed).toEqual([
      { key: "s1", name: "gone", reason: CHANGED_WHILE_IMPORTING },
      { key: "s2", name: "bad:name", reason: "Its name or its contents are not ones Clots can take." },
    ]);
  });

  it("sends a git plugin as its files when asked", async () => {
    const { uploads, body } = await buildRequests(manifest, { ...choices, checked: { p0: true }, memories: {}, snapshot: new Set(["p0"]) });
    expect(body.items).toEqual([{ kind: "snapshot-plugin", key: "p0", name: "pro", marketplace: "m", clot: null }]);
    expect(uploads[0]!.files[0]!.path).toBe("skills/p/SKILL.md");
  });
});
