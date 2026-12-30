import { describe, expect, it } from "vitest";
import { applyRules, callsOf } from "../src/permissions/gate.js";
import { PermissionRules } from "../src/permissions/rules.js";
import { holdsSecret } from "../src/improvements/screen.js";
import { blobOid, changedSections, decodeText, disjoint, isGuidance, labelled, linksOf, MAX_TEXT_BYTES, parseProjectIntent, pathProblem, prepare, standing } from "../src/improvements/project/resources.js";
import type { EditRequest, ProjectContext, ProjectIntent, ProjectPatch } from "../src/improvements/project/types.js";
import { FakeGithub } from "./helpers/fake-github.js";

const SKILL = "---\nname: release\ndescription: how a release is made\n---\n\n# Release\n\nSee [the list](references/list.md).\n";
const FILES = {
  "CLAUDE.md": "# Widgets\n\nTests are in `tests/`.\n\n## Docs\n\n- [Setup](docs/setup.md)\n",
  "docs/setup.md": "# Setup\n\nRun `pnpm install`.\n",
  "src/index.ts": "export {};\n",
  ".claude/skills/release/SKILL.md": SKILL,
  ".claude/skills/release/references/list.md": "- tag it\n",
};
const rev = (text: string) => blobOid(text);

async function context(gh: FakeGithub, o: Partial<ProjectContext> & { rules?: unknown[] } = {}): Promise<ProjectContext> {
  const tip = gh.branches.get("main")!;
  const tree = await gh.tree("octo/widgets", tip);
  const rules = new PermissionRules(() => o.rules ?? []);
  return {
    clot: "home",
    binding: { repoId: "101", slug: "octo/widgets", actorId: "7", actor: "clots-dot-dev", target: "main" },
    visibility: "public",
    audience: { labelled: true, basis: "public" },
    tip,
    tree,
    read: async (path) => {
      const text = decodeText(await gh.blob("octo/widgets", tree.get(path)!.oid, MAX_TEXT_BYTES));
      return text ?? { refused: `\`${path}\` is not text` };
    },
    readable: (path) => applyRules(rules.forClot("home"), callsOf("Read", { file_path: `/workspace/repo/${path}` }, { cwd: "/" })) === undefined,
    secret: (text) => holdsSecret(text),
    inspected: () => true,
    writesLinks: false,
    ...o,
  };
}
const patchOf = async (gh: FakeGithub, intent: ProjectIntent, o: Parameters<typeof context>[1] = {}) => (await prepare(await context(gh, o), intent)) as ProjectPatch;
const refusedOf = async (gh: FakeGithub, intent: ProjectIntent, o: Parameters<typeof context>[1] = {}) => ((await prepare(await context(gh, o), intent)) as { refused?: string }).refused ?? "";

describe("a project change", () => {
  it("edits a map in place and leaves every other byte", async () => {
    const gh = new FakeGithub(FILES);
    const patch = await patchOf(gh, { kind: "map", edits: [{ op: "replace", path: "CLAUDE.md", revision: rev(FILES["CLAUDE.md"]), replace: [{ old: "Tests are in `tests/`.", new: "Tests are in `tests/`, run with `pnpm test`." }] }] });
    expect(patch.files).toEqual([{ op: "edit", path: "CLAUDE.md", beforeMode: "100644", afterMode: "100644", before: FILES["CLAUDE.md"], after: FILES["CLAUDE.md"].replace("`tests/`.", "`tests/`, run with `pnpm test`.") }]);
    expect(patch).toMatchObject({ resource: "CLAUDE.md", headline: "Update CLAUDE.md", subjects: ["map:CLAUDE.md#widgets"], labels: [] });
  });

  it("creates a document only with a pointer to it, and rests on one that is there", async () => {
    const gh = new FakeGithub(FILES);
    const write = { op: "write", path: "docs/deploy.md", text: "# Deploy\n\nPush a tag.\n" } as const;
    expect(await refusedOf(gh, { kind: "document", edits: [write] })).toContain("nothing points at `docs/deploy.md`");
    const pointer: EditRequest = { op: "replace", path: "CLAUDE.md", revision: rev(FILES["CLAUDE.md"]), replace: [{ old: "- [Setup](docs/setup.md)\n", new: "- [Setup](docs/setup.md)\n- [Deploy](docs/deploy.md)\n" }] };
    const patch = await patchOf(gh, { kind: "document", edits: [write, pointer] });
    expect(patch.files.map((f) => [f.op, f.path])).toEqual([["add", "docs/deploy.md"], ["edit", "CLAUDE.md"]]);
    expect(patch).toMatchObject({ resource: "docs/deploy.md", headline: "Add docs/deploy.md", subjects: ["document:docs/deploy.md#whole"] });
    gh.push("main", { "CLAUDE.md": `${FILES["CLAUDE.md"]}- [Deploy](docs/deploy.md)\n` });
    expect((await patchOf(gh, { kind: "document", edits: [write] })).reads).toEqual([{ path: "CLAUDE.md", oid: rev(`${FILES["CLAUDE.md"]}- [Deploy](docs/deploy.md)\n`) }]);
  });

  it("moves a document with its pointer, and will not leave a link to nothing", async () => {
    const gh = new FakeGithub(FILES);
    const move = { op: "move", path: "docs/setup.md", to: "docs/start/setup.md", revision: rev(FILES["docs/setup.md"]) } as const;
    expect(await refusedOf(gh, { kind: "document", edits: [move] })).toContain("`CLAUDE.md` still links to `docs/setup.md`");
    const patch = await patchOf(gh, { kind: "document", edits: [move, { op: "replace", path: "CLAUDE.md", revision: rev(FILES["CLAUDE.md"]), replace: [{ old: "docs/setup.md", new: "docs/start/setup.md" }] }] });
    expect(patch.files.map((f) => [f.op, f.path, f.movedFrom ?? f.movedTo ?? null])).toEqual([["remove", "docs/setup.md", "docs/start/setup.md"], ["add", "docs/start/setup.md", "docs/setup.md"], ["edit", "CLAUDE.md", null]]);
    expect(patch.headline).toBe("Move docs/setup.md");
    expect(await refusedOf(gh, { kind: "document", edits: [{ op: "remove", path: "docs/setup.md", revision: rev(FILES["docs/setup.md"]) }] })).toContain("still links");
  });

  it("adds, edits and retires a skill whole, with its references", async () => {
    const gh = new FakeGithub(FILES);
    const added = await patchOf(gh, { kind: "skill", edits: [{ op: "write", path: ".claude/skills/triage/SKILL.md", text: SKILL.replace("name: release", "name: triage") }, { op: "write", path: ".claude/skills/triage/references/list.md", text: "- label it\n" }] });
    expect(added).toMatchObject({ resource: ".claude/skills/triage/SKILL.md", headline: "Add the triage skill" });
    expect(await refusedOf(gh, { kind: "skill", edits: [{ op: "write", path: ".claude/skills/triage/SKILL.md", text: SKILL }] })).toContain("name: triage");
    const remove = (path: keyof typeof FILES) => ({ op: "remove", path, revision: rev(FILES[path]) }) as const;
    expect(await refusedOf(gh, { kind: "skill", edits: [remove(".claude/skills/release/SKILL.md")] })).toContain("without its SKILL.md");
    expect((await patchOf(gh, { kind: "skill", edits: [remove(".claude/skills/release/SKILL.md"), remove(".claude/skills/release/references/list.md")] })).files.every((f) => f.after === null)).toBe(true);
  });

  it("leaves a link out where a commit cannot carry one, and never strands one", async () => {
    const gh = new FakeGithub({ ...FILES, "AGENTS.md": "See CLAUDE.md.\n" });
    const link = { op: "link", path: ".agents/skills/release" } as const;
    const edit = { op: "write", path: ".claude/skills/release/references/list.md", text: "- tag it twice\n", revision: rev("- tag it\n") } as const;
    const without = await patchOf(gh, { kind: "skill", edits: [edit, link] });
    expect(without.files.map((f) => f.path)).toEqual([edit.path]);
    expect(without.notes.join()).toContain("No link is made at `.agents/skills/release`");
    expect((await patchOf(gh, { kind: "skill", edits: [edit, link] }, { writesLinks: true })).files.at(-1)).toMatchObject({ op: "link", afterMode: "120000", after: "../../.claude/skills/release" });
    expect(await refusedOf(gh, { kind: "skill", edits: [{ op: "link", path: ".agents/skills/other" }] })).toContain("skill of the same name");
    gh.push("main", { ".agents/skills/release": { mode: "120000", text: "../../.claude/skills/release" } });
    const retire: ProjectIntent = { kind: "skill", edits: [{ op: "remove", path: ".claude/skills/release/SKILL.md", revision: rev(SKILL) }, { op: "remove", path: ".claude/skills/release/references/list.md", revision: rev("- tag it\n") }] };
    expect(await refusedOf(gh, retire)).toContain("remove the link first");
    expect((await patchOf(gh, retire, { writesLinks: true })).files.at(-1)).toMatchObject({ op: "remove", beforeMode: "120000", path: ".agents/skills/release" });
  });

  it.each(["../x.md", "/etc/x.md", "docs/../x.md", "docs//x.md", "docs/%2e%2e/x.md", "docs\\x.md", "docs/a\u0000.md", ".git/config.md", "docs/.GIT/x.md", "docs/git~1/x.md", "docs/x.md.", "docs/a\u200bb.md"])("refuses the path %j", async (path) => {
    expect(pathProblem(path)).toBeDefined();
    const gh = new FakeGithub(FILES);
    expect(await refusedOf(gh, { kind: "document", edits: [{ op: "write", path, text: "x\n" }] })).not.toBe("");
    expect(gh.writes()).toEqual([]);
  });

  it("refuses code, workflows, other modes, links on the way, submodules and names that differ only in case", async () => {
    const gh = new FakeGithub({ ...FILES, "docs/tool.md": "x\n" });
    gh.push("main", { "docs/tool.md": { mode: "100755", text: "x\n" }, "docs/linked": { mode: "120000", text: "../src" }, "docs/sub": { mode: "160000", text: "abc" } });
    const at = (path: string, kind: ProjectIntent["kind"] = "document"): ProjectIntent => ({ kind, edits: [{ op: "write", path, text: "x\n", revision: rev("x\n") }] });
    for (const path of ["src/index.ts", ".github/workflows/ci.yml", "README.md", ".claude/settings.json"]) expect(await refusedOf(gh, at(path))).toContain("is not a");
    expect(await refusedOf(gh, at("docs/tool.md"))).toContain("not an ordinary text file");
    for (const path of ["docs/linked/x.md", "docs/sub/x.md"]) expect(await refusedOf(gh, at(path))).toContain("not an ordinary folder");
    expect(await refusedOf(gh, at("docs/Setup.md"))).toContain("differs only in case");
    expect(await refusedOf(gh, at("Claude.md", "map"))).not.toBe("");
    expect(isGuidance("docs/CLAUDE.md")).toBe(true);
    expect(isGuidance("src/CLAUDE.md")).toBe(true);
    expect(isGuidance("src/index.ts")).toBe(false);
  });

  it("refuses what is not text, too large, too many or half read", async () => {
    const gh = new FakeGithub(FILES);
    expect(decodeText(Uint8Array.from([0xff, 0xfe]))).toBeUndefined();
    expect(decodeText(Uint8Array.from([65, 0, 66]))).toBeUndefined();
    const revision = rev(FILES["CLAUDE.md"]);
    const edit = { kind: "map", edits: [{ op: "write", path: "CLAUDE.md", text: "# New\n", revision }] } satisfies ProjectIntent;
    expect(await refusedOf(gh, edit, { inspected: () => false })).toContain("was not read in full");
    expect(await refusedOf(gh, { kind: "map", edits: [{ ...edit.edits[0]!, revision: "0".repeat(40) }] })).toContain("changed since you read it");
    expect(await refusedOf(gh, { kind: "map", edits: [{ op: "write", path: "CLAUDE.md", text: "# New\n" }] })).toContain("is there already");
    expect(await refusedOf(gh, { kind: "map", edits: [{ op: "write", path: "src/CLAUDE.md", text: "é".repeat(20_000) }] })).toContain("32 KiB");
    expect("refused" in parseProjectIntent({ kind: "map", edits: Array.from({ length: 13 }, (_, i) => ({ op: "write", path: `a${i}/CLAUDE.md`, text: "x" })) })).toBe(true);
    expect("refused" in parseProjectIntent({ kind: "map", edits: [], repo: "https://evil.example/x" })).toBe(true);
    const big = "x".repeat(30_000);
    expect(await refusedOf(gh, { kind: "map", edits: ["a", "b", "c", "d", "e"].map((d) => ({ op: "write" as const, path: `${d}/CLAUDE.md`, text: big })) })).toContain("128 KiB");
  });

  it("keeps the line endings of a file and says nothing of what cannot be read", async () => {
    const crlf = "# Setup\r\n\r\nRun it.\r\n";
    const gh = new FakeGithub({ ...FILES, "docs/setup.md": crlf });
    const patch = await patchOf(gh, { kind: "document", edits: [{ op: "write", path: "docs/setup.md", text: "# Setup\n\nRun it twice.\n", revision: rev(crlf) }] });
    expect(patch.files[0]!.after).toBe("# Setup\r\n\r\nRun it twice.\r\n");
    const denied = [{ rule: "Read(//workspace/repo/docs/**)", action: "deny" }];
    const before = gh.log.length;
    const said = await refusedOf(gh, { kind: "document", edits: [{ op: "write", path: "docs/setup.md", text: "x\n", revision: rev(crlf) }] }, { rules: denied });
    expect(said).toContain("permission rules");
    expect(said).not.toContain("setup");
    expect(gh.log.slice(before).filter((l) => l.op === "blob")).toEqual([]);
  });

  it("labels what is said to Clots in public, and not where only contributors who use them read it", async () => {
    const gh = new FakeGithub(FILES);
    const intent: ProjectIntent = { kind: "map", edits: [{ op: "replace", path: "CLAUDE.md", revision: rev(FILES["CLAUDE.md"]), replace: [{ old: "Tests are in `tests/`.", new: "Tests are in `tests/`.\n\n- Clots hand long runs to a worker.\n- Keep tests small." }] }] };
    const shown = await patchOf(gh, intent);
    expect(shown.files[0]!.after).toContain("- **For Clots:** Clots hand long runs to a worker.\n- Keep tests small.");
    expect(shown.labels).toEqual([{ path: "CLAUDE.md", text: "**For Clots:** Clots hand long runs to a worker." }]);
    const own = await patchOf(gh, intent, { visibility: "private", audience: { labelled: false, basis: "private" } });
    expect(own.files[0]!.after).not.toContain("For Clots");
    expect(labelled(null, "# A\n\n```\nmemory_propose\n```\n", false).text).toBe("# A\n\n> **For Clots:** this file is for Clots working on this project.\n\n```\nmemory_propose\n```\n");
    expect(labelled(null, "## Working with Clots\n\nAsk a Clot.\n\n## Other\n\nA Clot too.\n", false).text).toBe("## Working with Clots (for Clots)\n\nAsk a Clot.\n\n## Other\n\n**For Clots:** A Clot too.\n");
  });

  it("refuses private material on either side, and a link out of the repository", async () => {
    const secret = "# Setup\n\npassword: hunter2222\n";
    const gh = new FakeGithub({ ...FILES, "docs/setup.md": secret });
    expect(await refusedOf(gh, { kind: "document", edits: [{ op: "write", path: "docs/setup.md", text: "# Setup\n", revision: rev(secret) }] })).toContain("password, token or key");
    expect(await refusedOf(gh, { kind: "map", edits: [{ op: "write", path: "src/CLAUDE.md", text: "[x](../../../etc/passwd.md)\n" }] })).toContain("outside the repository");
    expect(await refusedOf(gh, { kind: "map", edits: [{ op: "write", path: "src/CLAUDE.md", text: "[x](../docs/none.md)\n" }] })).toContain("which is not there");
    expect(linksOf("src/CLAUDE.md", "[a](../docs/x.md#y) `[b](c.md)` [c](https://x.y) @../AGENTS.md")).toEqual(["docs/x.md", "AGENTS.md"]);
  });

  it("checks every link past one that was broken already, and keeps none to what it takes away", async () => {
    const map = "[out](../../x.md)\n\nSee [setup](../docs/setup.md).\n";
    const gh = new FakeGithub({ ...FILES, "CLAUDE.md": "# Widgets\n", "src/CLAUDE.md": map });
    const edit = (old: string, next: string): EditRequest => ({ op: "replace", path: "src/CLAUDE.md", revision: rev(map), replace: [{ old, new: next }] });
    expect(await refusedOf(gh, { kind: "map", edits: [edit("See", "[none](none.md) See")] })).toContain("which is not there");
    const remove: EditRequest = { op: "remove", path: "docs/setup.md", revision: rev(FILES["docs/setup.md"]) };
    expect(await refusedOf(gh, { kind: "document", edits: [remove, edit("See", "Read")] })).toContain("links to `docs/setup.md`, which is not there");
  });

  it("reads a moved file's old links from where it was, so one that leaves the repository now counts as new", async () => {
    const doc = "See [s](../../docs/setup.md).\n";
    const map = "- [deep](docs/a/deep.md)\n";
    const gh = new FakeGithub({ ...FILES, "CLAUDE.md": map, "docs/a/deep.md": doc });
    const move: EditRequest = { op: "move", path: "docs/a/deep.md", to: "docs/deep.md", revision: rev(doc) };
    const pointer: EditRequest = { op: "replace", path: "CLAUDE.md", revision: rev(map), replace: [{ old: "docs/a/deep.md", new: "docs/deep.md" }] };
    expect(await refusedOf(gh, { kind: "document", edits: [move, pointer] })).toContain("outside the repository");
    expect(await refusedOf(gh, { kind: "map", edits: [{ op: "write", path: "src/CLAUDE.md", text: "[x](..notes.md)\n" }] })).toContain("which is not there");
  });

  it("refuses new text with characters nobody can see, and leaves those that were there", async () => {
    const was = "# Setup\n\nOld\u200bword.\n";
    const gh = new FakeGithub({ ...FILES, "docs/setup.md": was });
    const add = (text: string): ProjectIntent => ({ kind: "document", edits: [{ op: "replace", path: "docs/setup.md", revision: rev(was), replace: [{ old: "# Setup", new: `# Setup\n\n${text}` }] }] });
    for (const hidden of ["a\u202eb", "a\u200bb", "a\u{e0041}b", "a\u0007b", "a\u2066b", "a\rb", "a\u00adb", "a\u200cb", "a\u200db", "a\ufe0fb", "a\u180bb", "a\u{1d173}b", "a\u{1bca0}b", "a\ufff0b", "a\u{13430}b", "\u{1f469}\ufe0f\ufe0f", "\u{1f469}\u200d\u200d\u{1f4bb}"]) expect(await refusedOf(gh, add(hidden)), JSON.stringify(hidden)).toContain("cannot be seen");
    expect(await refusedOf(gh, add("Plain \u{1f469}\u{1f3fd}\u200d\u{1f4bb} \u2764\ufe0f 1\ufe0f\u20e3 é \u06dd."))).toBe("");
  });

  it("finds an approved replacement in newer words, and not a whole file's", async () => {
    const gh = new FakeGithub(FILES);
    const replace: ProjectIntent = { kind: "map", edits: [{ op: "replace", path: "CLAUDE.md", revision: rev(FILES["CLAUDE.md"]), replace: [{ old: "`tests/`.", new: "`test/`." }] }] };
    const whole: ProjectIntent = { kind: "map", edits: [{ op: "write", path: "CLAUDE.md", revision: rev(FILES["CLAUDE.md"]), text: "# Widgets\n" }] };
    gh.push("main", { "CLAUDE.md": `${FILES["CLAUDE.md"]}\nNewer.\n` });
    const again = (await prepare(await context(gh), replace, { refresh: true })) as ProjectPatch;
    expect(again.files[0]!.after).toContain("`test/`.");
    expect(again.files[0]!.after).toContain("Newer.");
    expect(await prepare(await context(gh), whole, { refresh: true })).toEqual({ refused: "`CLAUDE.md` changed since it was read" });
  });

  it("tells a tree that is ready from one that has it and one that moved", async () => {
    const gh = new FakeGithub(FILES);
    const patch = await patchOf(gh, { kind: "document", edits: [{ op: "write", path: "docs/setup.md", text: "# Setup\n", revision: rev(FILES["docs/setup.md"]) }] });
    const tree = async () => gh.tree("octo/widgets", gh.branches.get("main")!);
    expect(standing(await tree(), patch)).toBe("ready");
    gh.push("main", { "src/other.ts": "1\n" });
    expect(standing(await tree(), patch)).toBe("ready");
    gh.push("main", { "docs/setup.md": "# Set up\n" });
    expect(standing(await tree(), patch)).toBe("changed");
    gh.push("main", { "docs/setup.md": "# Setup\n" });
    expect(standing(await tree(), patch)).toBe("done");
    expect(disjoint(patch, { files: [], reads: [{ path: "docs/setup.md", oid: "exists" }] })).toBe(false);
    expect(changedSections("# A\nx\n## B\ny\n", "# A\nx\n## B\nz\n")).toEqual(["b"]);
  });
});
