import { describe, expect, it } from "vitest";
import { checkCommand, lockDecision, lockHookAnswer, mcpToolName, splitCommandLine, sweepDecision, MEMORY_REFUSAL } from "../src/agent/command-check.js";

const APPROVED = [
  "cat src/index.ts",
  "head -n 20 README.md",
  "tail -f /dev/null",
  "ls -la",
  "wc -l src/*.ts",
  "stat package.json",
  "file dist/app",
  "tree -L 2",
  "ps aux",
  "grep -rn 'TODO' src",
  'grep -n "a > b" notes.txt',
  "rg --json 'use(State|Effect)' src",
  "find . -name '*.ts' -newer package.json",
  "sort -u names.txt",
  "sort -k2,2n data.tsv",
  "sort --check names.txt",
  "uniq -c names.txt",
  "uniq -f1 names.txt",
  "cut -d, -f1 data.csv | sort | uniq -c",
  "git log --oneline -20",
  "git diff main...HEAD -- src",
  "git show HEAD~1:package.json",
  "git status --short",
  "git blame -L 10,20 src/app.ts",
  "git ls-files",
  "git grep -n 'login'",
  "git branch",
  "git branch -a -vv",
  "git branch --show-current",
  "gh issue view 7 --comments",
  "gh issue list --state open",
  "gh pr view 9 --json reviews",
  "gh pr list",
  "gh pr diff 9",
  "gh pr checks 9",
  "gh run view 4242 --log",
  "gh run list --branch clot/fix-login",
  "gh run view 4242 --log 2>&1 | tail -50",
  "gh repo view",
  "gh repo view --json name,description,defaultBranchRef",
  "gh repo view owner/app --json defaultBranchRef --jq .defaultBranchRef.name",
  "gh repo list",
  "gh repo list owner --limit 50 --json name,isArchived",
  "gh repo view --json owner -q.owner.login",
  "ls missing 2>/dev/null",
  "docker ps -a",
  "pm2 ps",
  "pm2 list",
  "ping -c 3 example.com",
  "ping -c3 example.com",
  "git status && git log -1",
  "git status; ls",
  "cat a.txt || cat b.txt",
  "cat 'my file.txt'",
  "file -b --mime-type dist/app",
  'grep -n "total$" report.txt',
  "grep -n 'cost: $5' notes.txt",
  "grep -n price\\$ notes.txt",
  "pwd",
  "echo checking",
  "cd src && ls",
  "which node",
  "date",
  "cat my\\ file.txt",
  // A `#` inside a word, quoted or escaped is not a comment.
  "git show HEAD#1",
  "grep -n '# heading' README.md",
  "grep -c \\# notes.txt",
  // A glob that cannot expand to an option, or one given to a command that only reads.
  "cat *",
  "ls -la *.md",
  "find src/*.ts -newer package.json",
  "sort src/*.txt",
  "file ./*",
  "git log --oneline -- src/*.ts",
  "find . -name '*'",
  'rg "a*" -g "*.ts"',
  "tree -I node_modules",
  "ping -qc 3 example.com",
];

const REFUSED: [command: string, why: string][] = [
  ["", "empty"],
  ["rm -rf node_modules", "not on the approved list"],
  ["npm install", "not on the approved list"],
  ["curl https://example.com", "not on the approved list"],
  ["/bin/cat secrets", "not on the approved list"],
  ["FOO=1 cat a.txt", "not on the approved list"],
  ["xargs cat", "not on the approved list"],
  ["echo hi > out.txt", "redirection"],
  ["cat a.txt >> b.txt", "redirection"],
  ["cat < a.txt", "redirection"],
  ["cat a.txt 2> errors.txt", "redirection"],
  ["cat $(ls)", "command substitution"],
  ["cat `ls`", "command substitution"],
  ['cat "$(ls)"', "command substitution"],
  ["ls & rm -rf .", "background execution"],
  ["(ls)", "subshell"],
  ["ls\nrm -rf .", "more than one line"],
  ["cat 'unterminated", "unclosed quote"],
  ["ls |", "empty command"],
  ["ls;", "empty command"],
  ["cat a.txt | tee b.txt", "not on the approved list"],
  ["git status && rm -rf .", "not on the approved list"],
  ["find . -name '*.log' -delete", "find -delete"],
  ["find . -exec rm {} +", "subshell or group"],
  ["find . -exec rm x \\;", "find -exec"],
  ["find . -fprint out.txt", "find -fprint"],
  ["find . -fprintf out.txt '%p'", "find -fprintf"],
  ["rg --pre ./evil.sh pattern", "rg --pre"],
  ["rg --hostname-bin=./evil.sh pattern", "rg --hostname-bin"],
  ["sort -o out.txt in.txt", "sort -o"],
  ["sort -uo out.txt in.txt", "sort -uo"],
  ["sort --output=out.txt in.txt", "sort --output"],
  ["sort --o=out.txt in.txt", "sort --o=out.txt"],
  ["sort --compress-program=./evil.sh big.txt", "sort --compress-program"],
  ["sort --compress-prog=./evil.sh big.txt", "sort --compress-prog"],
  ["uniq in.txt out.txt", "second file"],
  ["uniq -c -- in.txt out.txt", "second file"],
  ["uniq -f 1 in.txt", "second file"],
  ["tree -o out.txt", "tree -o"],
  ["file -C -m magic", "file -C"],
  ["file -bC -m magic", "file -bC"],
  ["file -0C -m magic", "file -0C"],
  ["git grep -5O./evil.sh login", "git grep -5O"],
  ["file --compile -m magic", "file --compile"],
  ["file --comp -m magic", "file --comp"],
  ["find /dev/null $'-exec' sh -c 'printf harmless' \\;", "$'...'"],
  ["sort $'-o' out.txt in.txt", "$'...'"],
  ['cat $"file"', "$'...'"],
  ["find . -name a$IFS-delete", "variable expansion"],
  ['find . "-ex${x}ec" rm {} +', "variable expansion"],
  ["cat $HOME/.npmrc", "variable expansion"],
  ['cat "$1"', "variable expansion"],
  ["git push", "git push"],
  ["git commit -am x", "git commit"],
  ["git checkout main", "git checkout"],
  ["git -c core.pager=./evil.sh log", "before the subcommand"],
  ["git -C /tmp status", "before the subcommand"],
  ["git diff --output=out.patch", "git diff --output"],
  ["git log --ext-diff -p", "git log --ext-diff"],
  ["git grep -O'./evil.sh' login", "git grep -O"],
  ["git grep --open-files-in-pager=./evil.sh login", "git grep --open-files-in-pager"],
  ["git grep --open=./evil.sh login", "git grep --open"],
  ["git branch new-branch", "only list"],
  ["git branch -D old", "only list"],
  ["gh pr merge 9", "gh pr merge"],
  ["gh pr comment 9 --body hi", "gh pr comment"],
  ["gh issue close 7", "gh issue close"],
  ["gh api repos/o/r/issues -X POST", "gh api"],
  ["gh pr view 9 --web", "browser"],
  ["gh repo view --web", "browser"],
  ["gh repo view owner/app -w", "browser"],
  ["gh repo view --web=true", "browser"],
  ["gh repo view -w=true", "browser"],
  ["gh pr view 9 -cw", "browser"],
  ["gh repo", "gh repo"],
  ["gh repo create owner/new --private", "gh repo create"],
  ["gh repo delete owner/app --yes", "gh repo delete"],
  ["gh repo edit --visibility public", "gh repo edit"],
  ["gh repo fork owner/app", "gh repo fork"],
  ["gh repo clone owner/app", "gh repo clone"],
  ["gh repo rename new-name", "gh repo rename"],
  ["gh repo sync", "gh repo sync"],
  ["gh repo archive owner/app", "gh repo archive"],
  ["gh repo set-default owner/app", "gh repo set-default"],
  ["docker run --rm alpine", "docker ps"],
  ["docker exec app sh", "docker ps"],
  ["pm2 restart all", "pm2 ps"],
  ["ping example.com", "count"],
  ["ping -c 500 example.com", "count"],
  ["ping -c x example.com", "count"],
  // bash ends a comment at the newline, whatever quotes the comment holds.
  ["ls # '\nrm -rf x", "comment"],
  ["ls #\nrm -rf x", "comment"],
  ["ls;# '\nrm -rf x", "comment"],
  ["ls # harmless", "comment"],
  ["ls a\\\n # '\nrm -rf x", "comment"],
  // bash removes a backslash-newline, so these reach the command as one word.
  ["find . -ex\\\nec sh x \\;", "more than one line"],
  ['find . "-del\\\nete"', "more than one line"],
  ["cat a \\\nb", "more than one line"],
  ["grep 'a\nb' notes.txt", "more than one line"],
  ["cat a\r", "more than one line"],
  // What bash makes of a backslash that ends the text depends on the lines before it.
  ["find . -delete\\", "unfinished escape"],
  // tree takes its short options run together, and -R writes 00Tree.html files.
  ["tree -ao out.txt", "tree -ao"],
  ["tree -R -L 1 -H .", "tree -R"],
  ["tree -aR -H .", "tree -aR"],
  // A glob that begins a word, or follows a dash, can expand to an option.
  ["find * -maxdepth 1", "file name pattern"],
  ["find . -name *.ts", "file name pattern"],
  ["sort *", "file name pattern"],
  ["sort ?o in.txt", "file name pattern"],
  ["sort [-]o in.txt", "file name pattern"],
  ["sort ''* in.txt", "file name pattern"],
  ["sort -* in.txt", "file name pattern"],
  ["tree *", "file name pattern"],
  ["file *", "file name pattern"],
  ["rg TODO *", "file name pattern"],
  ["git diff *", "file name pattern"],
  ["gh pr view -*", "file name pattern"],
  ["ping -c 3 *", "file name pattern"],
  // uniq writes to its second file, so no glob at all: it may name two.
  ["uniq in*", "file name pattern"],
  ["uniq src/*.txt", "file name pattern"],
  // `$[...]` is arithmetic, which runs a `$(...)` held in a variable's value.
  ["echo 'a[$(touch x)]'; echo $[_]", "variable expansion"],
  ['echo "$[_]"', "variable expansion"],
  // Inside double quotes bash keeps a backslash before most characters: `"\-x"` is a file name, not an option.
  ['uniq "\\-x" out.txt', "second file"],
  // Only spaces, tabs and newlines are blank to bash: a no-break space is a file name.
  ["uniq in.txt \u00a0", "second file"],
  // A later count in a run of options replaces the one that was checked.
  ["ping -c 3 -qc 500 example.com", "count"],
];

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
