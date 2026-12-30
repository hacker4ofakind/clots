import { APPROVED, REFUSED } from "./helpers/lock-cases.js";
import { describe, expect, it } from "vitest";
import { checkCommand, lockDecision, lockHookAnswer, mcpToolName, splitCommandLine, sweepDecision, MEMORY_REFUSAL } from "../src/agent/command-check.js";



describe("checkCommand", () => {
  it.each(APPROVED)("approves: %s", (command) => {
    expect(checkCommand(command)).toEqual({ ok: true });
  });

  it.each(REFUSED)("refuses: %s", (command, why) => {
    const verdict = checkCommand(command);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.reason).toContain(why);
  });

  it("approves the project's test command only when given exactly", () => {
    expect(checkCommand("npm test", "npm test")).toEqual({ ok: true });
    expect(checkCommand("  npm test  ", "npm test")).toEqual({ ok: true });
    expect(checkCommand("npm test && rm -rf .", "npm test").ok).toBe(false);
    expect(checkCommand("npm test -- --update", "npm test").ok).toBe(false);
    expect(checkCommand("npm test").ok).toBe(false);
    expect(checkCommand("npm test", "").ok).toBe(false);
  });
});

describe("splitCommandLine", () => {
  it("removes a backslash-newline as bash does, outside single quotes", () => {
    expect(splitCommandLine("find . -ex\\\nec")).toEqual([["find", ".", "-exec"]]);
    expect(splitCommandLine('find . "-ex\\\nec"')).toEqual([["find", ".", "-exec"]]);
    expect(splitCommandLine("gh pr create \\\n  --title x")).toEqual([["gh", "pr", "create", "--title", "x"]]);
    expect(splitCommandLine("ls &\\\n& pwd")).toEqual([["ls"], ["pwd"]]);
    expect(splitCommandLine("echo 'a\\\nb'")).toEqual([["echo", "a\\\nb"]]);
    expect(splitCommandLine("cat $\\\n(ls)")).toBe("command substitution");
    expect(splitCommandLine('cat "$\\\nHOME"')).toBe("variable expansion");
  });

  it("keeps a backslash inside double quotes that bash keeps", () => {
    expect(splitCommandLine('echo "a\\b \\" \\$ \\\\"')).toEqual([["echo", 'a\\b " $ \\']]);
  });

  it("does not take an escaped backslash before a newline for a continuation", () => {
    expect(splitCommandLine('echo "a\\\\\nb"')).toEqual([["echo", "a\\\nb"]]);
    expect(splitCommandLine("ls a\\\\\nrm x")).toBe("more than one line");
    expect(splitCommandLine("ls a\\\\\n")).toBe("more than one line");
  });

  it("refuses a comment", () => {
    expect(splitCommandLine("gh pr list # '\ngh pr merge 1 # '")).toBe("a comment");
  });
});

describe("a refused git or gh command", () => {
  it("is told which ones run, so one refusal is not read as all of them", () => {
    expect(checkCommand("gh api repos/o/r")).toEqual({ ok: false, reason: expect.stringContaining("`gh api repos/o/r` is not on the approved list; the approved `gh` commands are issue view, issue list, pr view,") });
    expect(checkCommand("git fetch")).toEqual({ ok: false, reason: expect.stringContaining("`git fetch` is not on the approved list; the approved `git` commands are log, diff, show,") });
  });
});

describe("lockDecision", () => {
  it("lets reading, searching, the web and subagents through", () => {
    for (const tool of ["Read", "Glob", "Grep", "WebSearch", "WebFetch", "Task", "Agent", "Skill", "ToolSearch", "TodoWrite", "TaskOutput"]) {
      expect(lockDecision(tool, {})).toEqual({ ok: true });
    }
  });

  it("checks shell commands", () => {
    expect(lockDecision("Bash", { command: "git status" })).toEqual({ ok: true });
    const refused = lockDecision("Bash", { command: "git push" });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.reason).toContain("`git push` is not on the approved list");
    expect(lockDecision("Bash", {}).ok).toBe(false);
  });

  it("passes the test command through", () => {
    expect(lockDecision("Bash", { command: "npm test" }, "npm test")).toEqual({ ok: true });
  });

  it("refuses every other tool, including ones that write files or reach other services", () => {
    for (const tool of ["Edit", "Write", "NotebookEdit", "mcp__claude_ai_Slack__send_message", "SomethingNew"]) {
      expect(lockDecision(tool, {}).ok).toBe(false);
    }
  });

  it("lets Edit and Write reach no memory file, saying how memory is changed", () => {
    for (const file_path of ["/var/lib/clots/memory/user-prefs.md", "/var/lib/clots/memory/MEMORY.md", "/var/lib/clots/memory/x/../a.md", "/home/clot/.claude/projects/-workspace-repo/memory/a.md"]) {
      for (const tool of ["Write", "Edit"]) expect(lockDecision(tool, { file_path })).toEqual({ ok: false, reason: MEMORY_REFUSAL });
    }
    expect(MEMORY_REFUSAL).toContain("memory_propose");
    for (const file_path of ["/workspace/repo/a.md", "/home/clot/.claude/projects/x/memory/../settings.json", "memory/a.md"]) {
      expect(lockDecision("Write", { file_path })).toEqual({ ok: false, reason: "Refused: while locked, only files in ~/clapboards/ (a <name>.clap or a picture in assets/) can be written." });
    }
    expect(lockDecision("NotebookEdit", { notebook_path: "/var/lib/clots/memory/a.md" }).ok).toBe(false);
  });
});

describe("lockHookAnswer", () => {
  it("says nothing about a call the lock approves, so the usual permission check goes on", () => {
    expect(lockHookAnswer("Read", { file_path: "a.ts" })).toEqual({});
    expect(lockHookAnswer("Bash", { command: "git status" })).toEqual({});
    expect(lockHookAnswer("Bash", { command: "npm test" }, "npm test")).toEqual({});
  });

  it("denies everything else, with the reason", () => {
    expect(lockHookAnswer("Bash", { command: "git push" })).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("`git push` is not on the approved list") },
    });
    for (const [tool, input] of [["Write", { file_path: "a.ts" }], ["mcp__x__send", {}], ["Bash", undefined], ["Bash", "git status"], ["Bash", { command: "file -0C -m magic" }]] as const) {
      expect(lockHookAnswer(tool, input).hookSpecificOutput?.permissionDecision).toBe("deny");
    }
  });
});

describe("the lock with connector tools", () => {
  const connectors = new Set(["mcp__claude_ai_Docs__search", "mcp__claude_ai_Docs__read_doc"]);

  it("approves a listed connector tool in the lock, and still refuses an unlisted one", () => {
    expect(lockDecision("mcp__claude_ai_Docs__search", {}, undefined, connectors).ok).toBe(true);
    expect(lockDecision("mcp__claude_ai_Docs__delete_doc", {}, undefined, connectors).ok).toBe(false);
    expect(lockDecision("mcp__claude_ai_Docs__search", {}).ok).toBe(false);
    expect(lockHookAnswer("mcp__claude_ai_Docs__search", {}, undefined, connectors)).toEqual({});
  });

  it("lets a locked turn list and read MCP resources, and nothing else that runs or writes", () => {
    for (const name of ["ListMcpResourcesTool", "ReadMcpResourceTool", "ReadMcpResourceDirTool"]) expect(lockDecision(name, { server: "claude.ai Docs", uri: "docs://x" }).ok).toBe(true);
    for (const name of ["Monitor", "CronCreate", "NotebookEdit"]) expect(lockDecision(name, { command: "ls" }).ok).toBe(false);
  });

  it("sweeps with a connector tool and the answer tool, and nothing else", () => {
    expect(sweepDecision("mcp__claude_ai_Docs__search", connectors).ok).toBe(true);
    expect(sweepDecision("StructuredOutput", connectors).ok).toBe(true);
    expect(lockDecision("StructuredOutput", {}).ok).toBe(false);
    for (const name of ["Bash", "Read", "WebFetch", "WebSearch", "Task", "Agent", "Skill", "Write", "Edit", "mcp__clots__show", "mcp__claude_ai_Docs__delete_doc"]) {
      expect(sweepDecision(name, connectors).ok).toBe(false);
    }
  });

});

describe("mcpToolName", () => {
  it("replaces every character outside letters, digits, _ and - with _", () => {
    expect(mcpToolName("claude.ai Docs", "read doc")).toBe("mcp__claude_ai_Docs__read_doc");
    expect(mcpToolName("notion", "search-pages")).toBe("mcp__notion__search-pages");
  });
});

describe("the Claude sign-in files", () => {
  it.each([
    ["Bash", { command: "cat ~/.claude/.credentials.json" }],
    ["Bash", { command: "base64 /home/clot/.claude-login-x/.credentials.json" }],
    ["Bash", { command: "head -c 200 /home/clot/.claude/.credentials.json | xxd" }],
    ["Bash", { command: "ls /home/clot/.claude-login-abc123" }],
    ["Read", { file_path: "/home/clot/.claude/.credentials.json" }],
    ["Read", { file_path: "/home/clot/.claude-login-abc/.credentials.json" }],
    ["Grep", { pattern: "token", path: "/home/clot/.claude/.credentials.json" }],
    ["Glob", { pattern: "/home/clot/.claude/.credentials.json" }],
  ])("refuses %s %j in the lock", (tool, input) => {
    const verdict = lockDecision(tool, input);
    expect(verdict.ok).toBe(false);
    expect(lockHookAnswer(tool, input).hookSpecificOutput?.permissionDecision).toBe("deny");
  });

  it("still allows reading the memory folder and the rest of ~/.claude", () => {
    expect(lockDecision("Bash", { command: "cat ~/.claude/projects/-workspace/memory/MEMORY.md" })).toEqual({ ok: true });
    expect(lockDecision("Read", { file_path: "/home/clot/.claude/projects/-workspace/memory/MEMORY.md" })).toEqual({ ok: true });
    expect(lockDecision("Bash", { command: "ls ~/.claude" })).toEqual({ ok: true });
  });
});
