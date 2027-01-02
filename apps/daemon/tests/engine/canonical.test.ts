import { describe, expect, it } from "vitest";
import { canonical } from "../../src/engine/canonical.js";
import { parsePatch } from "../../src/engine/patch.js";

const CWD = "/workspace/repo";
const patch = (...lines: string[]) => ({ patchText: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") });

describe("canonical", () => {
  it.each([
    ["shell", { command: "ls", timeout: 5 }, [{ name: "Bash", input: { command: "ls", timeout: 5 } }]],
    ["shell", { command: "ls", workdir: "sub", background: true }, [{ name: "Bash", input: { command: "ls", run_in_background: true }, cwd: "/workspace/repo/sub" }]],
    ["read", { path: "a.ts", offset: 3 }, [{ name: "Read", input: { file_path: "/workspace/repo/a.ts", offset: 3 } }]],
    ["read", { path: "~/x/../y" }, [{ name: "Read", input: { file_path: "/home/clot/y" } }]],
    ["write", { path: "/tmp/a", content: "x" }, [{ name: "Write", input: { file_path: "/tmp/a", content: "x" } }]],
    ["edit", { path: "../a", oldString: "a", newString: "b", replaceAll: true }, [{ name: "Edit", input: { file_path: "/workspace/a", old_string: "a", new_string: "b", replace_all: true } }]],
    ["glob", { pattern: "**/*.ts" }, [{ name: "Glob", input: { pattern: "**/*.ts", path: CWD } }]],
    ["grep", { pattern: "x", path: "src", include: "*.ts", caseSensitive: false }, [{ name: "Grep", input: { pattern: "x", path: "/workspace/repo/src", glob: "*.ts", "-i": true } }]],
    ["webfetch", { url: "https://x.test" }, [{ name: "WebFetch", input: { url: "https://x.test" } }]],
    ["websearch", { query: "q" }, [{ name: "WebSearch", input: { query: "q" } }]],
    ["skill", { id: "browser" }, [{ name: "Skill", input: { skill: "clots:browser" } }]],
    ["subagent", { agent: "general", description: "d", prompt: "p" }, [{ name: "Agent", input: { subagent_type: "general", description: "d", prompt: "p" } }]],
    ["subagent", { agent: "tools.rev", description: "d", prompt: "p" }, [{ name: "Agent", input: { subagent_type: "tools.rev", description: "d", prompt: "p" } }]],
    ["mcp__clots__email_send", { to: "a" }, [{ name: "mcp__clots__email_send", input: { to: "a" } }]],
    ["mcp__clots_audit__read", {}, [{ name: "mcp__clots_audit__read", input: {} }]],
  ])("translates %s %j", (tool, input, expected) => {
    expect(canonical(tool, input, CWD, (id) => `clots:${id}`)).toEqual(expected);
  });

  it("makes a patch one call for each file, and one more for each file that goes", () => {
    const calls = canonical("patch", patch("*** Add File: new.txt", "+one", "*** Update File: a.txt", "@@", "-x", "+y", "*** Update File: from.txt", "*** Move to: ~/to.txt", "@@", "-x", "+y", "*** Delete File: it's.txt"), CWD)!;
    expect(calls.map((c) => [c.name, c.input.file_path ?? c.input.command])).toEqual([
      ["Write", "/workspace/repo/new.txt"],
      ["Edit", "/workspace/repo/a.txt"],
      ["Edit", "/workspace/repo/from.txt"],
      ["Write", "/home/clot/to.txt"],
      ["Bash", "rm '/workspace/repo/from.txt'"],
      ["Edit", "/workspace/repo/it's.txt"],
      ["Bash", "rm '/workspace/repo/it'\\''s.txt'"],
    ]);
  });

  it.each([
    ["execute", { code: "1" }],
    ["question", {}],
    ["toString", {}],
    ["mcp__claude_ai_Slack__send", {}],
    ["shell", { command: "ls", machine: "other" }],
    ["shell", { command: 1 }],
    ["read", { path: "a", machine: "x" }],
    ["patch", { patchText: "nonsense" }],
    ["patch", patch()],
    ["patch", patch("*** Update File: a")],
    ["patch", patch("*** Add File: ", "+x")],
    ["mcp__clots__email_send", "text"],
  ])("does not know %s %j", (tool, input) => expect(canonical(tool, input, CWD)).toBeUndefined());
});

describe("parsePatch", () => {
  it("reads what a model wraps a patch in, as OpenCode does", () => {
    expect(parsePatch("cat <<'EOF'\n*** Begin Patch\r\n*** Add File: a\r\n+x\r\n*** End Patch\nEOF")).toEqual([{ type: "add", path: "a", contents: "x\n" }]);
  });

  it("reads contexts, several chunks and the end of the file", () => {
    expect(parsePatch(patch("*** Update File: a", "@@ class X", " keep", "-old", "+new", "", "@@", "+last", "*** End of File").patchText)).toEqual([
      { type: "update", path: "a", chunks: [{ changeContext: "class X", oldLines: ["keep", "old", ""], newLines: ["keep", "new", ""] }, { oldLines: [], newLines: ["last"], endOfFile: true }] },
    ]);
  });
});
