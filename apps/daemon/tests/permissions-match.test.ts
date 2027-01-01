import { DELETES, NO_DELETES } from "./helpers/lock-cases.js";
import { describe, expect, it } from "vitest";
import { DEFAULT_PERMISSIONS, defaultEntry } from "../src/permissions/defaults.js";
import { applyRules, denyText } from "../src/permissions/gate.js";
import { matchCall, type DaemonCall } from "../src/permissions/match.js";
import { PermissionRules } from "../src/permissions/rules.js";

const rules = (list: unknown[]) => new PermissionRules(() => list);
const one = (rule: string, action: "ask" | "deny" = "ask") => rules([{ rule, action }]).forClot("graphite");

const WORKTREE = "/workspace/worktrees/w1";
const shell = (command: string, cwd = WORKTREE): DaemonCall => ({ kind: "bash", command, cwd, worktree: WORKTREE });
const deletes = (command: string, cwd?: string, rule = "Delete(**)") => matchCall(one(rule), shell(command, cwd)) !== undefined;
const native = (rule: string, tool: string, input: Record<string, unknown>) => matchCall(one(rule), { kind: "tool", tool, input, cwd: WORKTREE }) !== undefined;
const bash = (rule: string, command: string) => native(rule, "Bash", { command });

describe("a file rule on a shell line", () => {
  const covers = (rule: string, command: string) => matchCall(one(rule), { kind: "tool", tool: "Bash", input: { command }, cwd: WORKTREE, alone: true }) !== undefined;

  it("looks for git's paths in the folder that -C or --work-tree names", () => {
    for (const command of ["git -C /etc/app diff secret", "git --work-tree /etc/app show secret", "git --work-tree=/etc/app diff secret", "git -C /etc -C app blame secret"]) {
      expect(covers("Read(//etc/app/secret)", command), command).toBe(true);
    }
    expect(covers("Read(//etc/app/secret)", "git -C /etc/other diff secret")).toBe(false);
    expect(covers(`Read(/${WORKTREE}/secret)`, "git --work-tree /etc/app diff secret")).toBe(true);
    expect(covers("Read(//etc/app/secret)", "git --config-env a=B -C /etc/app diff secret")).toBe(true);
    expect(covers("Read(//etc/app/secret)", "while true; do git -C . diff secret; cd /etc/app; done")).toBe(true);
    expect(covers("Read(//etc/app/secret)", "git --work-tree app -C /etc diff secret")).toBe(true);
    // It is git's folder alone: what stands beside it on the line is where the shell is.
    expect(covers("Edit(//etc/app/notes)", "git -C /etc/app diff x; echo hi > notes")).toBe(false);
    expect(covers("Read(//etc/app/secret)", "git -C /etc/app diff x && cat secret")).toBe(false);
  });

  it("counts packing a file in place as writing it, and reading it out as reading only", () => {
    for (const command of ["gzip notes.txt", "gzip -9 notes.txt", "xz notes.txt"]) expect(covers(`Edit(/${WORKTREE}/notes.txt)`, command), command).toBe(true);
    expect(covers(`Edit(/${WORKTREE}/notes.txt)`, "gunzip notes.txt.gz")).toBe(true);
    expect(covers(`Edit(/${WORKTREE}/notes.txt.gz)`, "gzip notes.txt")).toBe(true);
    // Kept, it is not written: what comes beside it is.
    expect(covers(`Edit(/${WORKTREE}/notes.txt)`, "gzip -k notes.txt")).toBe(false);
    expect(covers(`Edit(/${WORKTREE}/notes.txt.gz)`, "gzip -k notes.txt")).toBe(true);
    expect(covers(`Edit(/${WORKTREE}/notes.txt.old)`, "gzip -S .old notes.txt")).toBe(true);
    // Unpacking, the name without its ending is the file written, and compressing outdoes a look.
    expect(covers(`Edit(/${WORKTREE}/notes.txt)`, "gunzip -k notes.txt")).toBe(true);
    expect(covers(`Read(/${WORKTREE}/notes.txt.gz)`, "gunzip -c notes.txt")).toBe(true);
    expect(covers(`Edit(/${WORKTREE}/notes.tar)`, "gunzip notes.tgz")).toBe(true);
    expect(covers(`Edit(/${WORKTREE}/notes.txt)`, "xz -tz notes.txt")).toBe(true);
    // What an unpacker writes is not worked out, so any file rule covers it; reading out is known.
    for (const command of ["gunzip notes.gz", "gzip -dN x.gz", "xz -td -d x.xz", "F=x.gz; gunzip $F"]) expect(covers("Edit(//etc/other)", command), command).toBe(true);
    expect(covers("Edit(//etc/other)", "gzip -dc x.gz")).toBe(false);
    for (const command of ["gzip -c notes.txt", "gzip --stdout notes.txt", "gzip -l notes.txt", "gzip -tv notes.txt"]) expect(covers(`Edit(/${WORKTREE}/notes.txt)`, command), command).toBe(false);
  });

  it("takes an option's value for no flag, and counts what is read out as read", () => {
    for (const command of ["gzip -Sc notes.txt", "gzip -S -c notes.txt", "gzip --suffix=.c -l -S c notes.txt", "xz -Ccrc32 notes.txt", "gzip -- -c notes.txt"]) expect(covers(`Edit(/${WORKTREE}/notes.txt)`, command), command).toBe(true);
    for (const command of ["gzip -c notes.txt", "xz -dc notes.txt", "bzip2 -c notes.txt", "gunzip -c notes.txt", "bzcat notes.txt", "xzcat notes.txt", "lzcat notes.txt"]) {
      expect(covers(`Read(/${WORKTREE}/notes.txt)`, command), command).toBe(true);
    }
  });
});

describe("Delete", () => {
  it.each(DELETES)("matches %s", (command) => expect(deletes(command)).toBe(true));

  it.each(NO_DELETES)("leaves %s", (command) => expect(deletes(command)).toBe(false));

  it("resolves against the command's working directory", () => {
    expect(deletes("rm a", "/home/clot")).toBe(true);
    expect(deletes("rm a", `${WORKTREE}/sub`)).toBe(false);
    expect(deletes("rm ../a", `${WORKTREE}/sub`)).toBe(false);
    expect(deletes("rm a", "/tmp/x")).toBe(false);
  });

  it("matches only what its path covers, counting a folder above it", () => {
    const rule = "Delete(~/exports/**)";
    expect(deletes("rm ~/exports/a", WORKTREE, rule)).toBe(true);
    expect(deletes("rm -rf ~/exports", WORKTREE, rule)).toBe(true);
    expect(deletes("rm -rf ~", WORKTREE, rule)).toBe(true);
    expect(deletes("find /home -delete", WORKTREE, rule)).toBe(true);
    expect(deletes("rm ~/exports/*.csv", WORKTREE, rule)).toBe(true);
    expect(deletes("rm ~/*", WORKTREE, rule)).toBe(true);
    expect(deletes("rm ~/other/a", WORKTREE, rule)).toBe(false);
    expect(deletes("rm /var/log/*", WORKTREE, rule)).toBe(false);
  });

  it("exempts a worker's own place only: a session with none has only /tmp", () => {
    const call: DaemonCall = { kind: "bash", command: "rm a", cwd: "/workspace/repo" };
    expect(matchCall(one("Delete(**)"), call)).toBeDefined();
    expect(matchCall(one("Delete(**)"), { kind: "bash", command: "rm /tmp/a", cwd: "/workspace/repo" })).toBeUndefined();
  });
});

describe("native rules, as the daemon reads them to name them", () => {
  it("matches Bash prefixes, exact commands and wildcards, in each command of a line", () => {
    expect(bash("Bash(npm publish:*)", "npm publish")).toBe(true);
    expect(bash("Bash(npm publish:*)", "npm publish --tag next")).toBe(true);
    expect(bash("Bash(npm publish:*)", "npm publisher")).toBe(false);
    expect(bash("Bash(git status)", "git status")).toBe(true);
    expect(bash("Bash(git status)", "git status -s")).toBe(false);
    expect(bash("Bash(git status:*)", "cd x && git status")).toBe(true);
    expect(bash("Bash(npm *publish*)", "echo hi; npm --otp=1 publish")).toBe(true);
    expect(bash("Bash(ls *)", "ls")).toBe(true);
    expect(bash("Bash(ls *)", "lsof")).toBe(false);
    expect(bash("Bash(ls*)", "lsof")).toBe(true);
    expect(bash("Bash(npm publish:*)", "FOO=1 timeout 60 npm publish")).toBe(true);
    expect(bash("Bash(npm publish:*)", "echo 'npm publish'")).toBe(false);
    expect(bash("Bash", "anything")).toBe(true);
    expect(bash("Bash(*)", "anything")).toBe(true);
    expect(native("Bash(npm publish:*)", "Monitor", { command: "npm publish" })).toBe(true);
    expect(native("Bash(npm publish:*)", "Read", { command: "npm publish" })).toBe(false);
  });

  it("matches the file tools by path and WebFetch by domain", () => {
    expect(native("Read(~/secrets/**)", "Read", { file_path: "/home/clot/secrets/a" })).toBe(true);
    expect(native("Read(~/secrets/**)", "Grep", { path: "/home/clot/secrets" })).toBe(true);
    expect(native("Read(//etc/**)", "Read", { file_path: "/etc/hosts" })).toBe(true);
    expect(native("Read(.env)", "Read", { file_path: `${WORKTREE}/app/.env` })).toBe(true);
    expect(native("Read(src/**)", "Read", { file_path: `${WORKTREE}/src/a.ts` })).toBe(true);
    expect(native("Edit(src/**)", "Write", { file_path: `${WORKTREE}/src/a.ts` })).toBe(true);
    expect(native("Write(src/**)", "Edit", { file_path: `${WORKTREE}/src/a.ts` })).toBe(false);
    expect(native("WebFetch(domain:example.com)", "WebFetch", { url: "https://Example.com/x" })).toBe(true);
    expect(native("WebFetch(domain:example.com)", "WebFetch", { url: "https://example.com.evil.net/" })).toBe(false);
    expect(native("WebSearch", "WebSearch", { query: "x" })).toBe(true);
    expect(native("WebSearch", "WebFetch", { url: "https://x.test" })).toBe(false);
  });

  it.each(["npm --otp=1 publish", "pnpm -r publish", "cargo publish --dry-run", "bun publish", "pnpm run deploy"])("has a default rule for %s", (command) => {
    const defaults = rules(DEFAULT_PERMISSIONS.map(defaultEntry)).forClot("graphite");
    expect(matchCall(defaults, { kind: "tool", tool: "Bash", input: { command }, cwd: WORKTREE })).toBeDefined();
  });
});

describe("the daemon's forms", () => {
  it("each match their own kind of call only", () => {
    expect(matchCall(one("Clots(email_send)"), { kind: "clots", tool: "email_send" })).toBeDefined();
    expect(matchCall(one("Clots(email_send)"), { kind: "composio", slug: "email_send" })).toBeUndefined();
    expect(matchCall(one("Composio(SLACK_*)"), { kind: "composio", slug: "SLACK_SEND_MESSAGE" })).toBeDefined();
    expect(matchCall(one("Mcp(files:*)"), { kind: "mcp", server: "files", tool: "read" })).toBeDefined();
    expect(matchCall(one("mcp__clots__*"), { kind: "connector", name: "mcp__clots__email_send" })).toBeDefined();
    // No session has a claude.ai connector any more: no rule covers one, one with a wildcard included.
    for (const rule of ["mcp__claude_ai_Slack__*", "mcp__*__send"]) expect(matchCall(one(rule), { kind: "connector", name: "mcp__claude_ai_Slack__send" })).toBeUndefined();
    expect(matchCall(one("Browser(*.chase.com)"), { kind: "browser", host: "www.chase.com" })).toBeDefined();
  });
});

describe("a Clot's rules", () => {
  const list = [
    { rule: "Composio(SLACK_*)", action: "ask" },
    { rule: "Composio(SLACK_SEND_*)", action: "deny", clot: "graphite", note: "No posting" },
    { rule: "Composio(LINEAR_*)", action: "deny", clot: "other" },
    { rule: "Bash(", action: "deny" },
    { rule: "WebSearch", action: "allow", clot: "graphite" },
    "nonsense",
    { rule: "Bash(npm publish:*)", action: "ask" },
    { rule: "Read(~/x)", action: "deny" },
  ];

  it("are the shared ones and its own, deny over ask", () => {
    const mine = rules(list).forClot("graphite");
    expect(mine.deny.map((r) => r.rule)).toEqual(["Composio(SLACK_SEND_*)", "Read(~/x)"]);
    const hit = applyRules(mine, [{ kind: "composio", slug: "SLACK_SEND_MESSAGE" }]);
    expect(hit).toMatchObject({ action: "deny", entry: { rule: "Composio(SLACK_SEND_*)" } });
    expect(applyRules(mine, [{ kind: "composio", slug: "SLACK_LIST" }])).toMatchObject({ action: "ask" });
    expect(applyRules(mine, [{ kind: "composio", slug: "LINEAR_X" }])).toBeUndefined();
    expect(denyText(hit!.entry)).toBe("Refused by the permission rule Composio(SLACK_SEND_*). (No posting)");
    expect(denyText({ rule: "WebSearch", action: "deny" })).toBe("Refused by the permission rule WebSearch.");
  });

  it("skips what cannot be applied, and says why", () => {
    const skipped = rules(list).skipped();
    expect(skipped.map((s) => s.rule)).toEqual(["Bash(", "WebSearch", '"nonsense"']);
    expect(skipped[1]).toMatchObject({ clot: "graphite" });
    expect(skipped.every((s) => s.error !== "")).toBe(true);
  });

  it("give Claude Code only the built-in tools' rules", () => {
    expect(rules(list).native("graphite")).toEqual({ ask: ["Bash(npm publish:*)"], deny: ["Read(~/x)"] });
  });

  it("are read again when the list changes", () => {
    let current: unknown[] = [];
    const live = new PermissionRules(() => current);
    expect(live.forClot("graphite").ask).toEqual([]);
    current = [{ rule: "WebSearch", action: "ask" }];
    expect(live.forClot("graphite").ask).toHaveLength(1);
  });
});

describe("Delete behind a wrapper that changes folder", () => {
  it.each(["env -C /home/clot rm -rf x", "env --chdir=/home/clot rm x", "env --chdir /home/clot rm x", "env -C/home/clot rm x", "sudo -D /home/clot rm x", 'env -C "$DIR" rm x', "env -C ~ sh -c 'rm x'"])("matches %s", (command) => {
    expect(deletes(command)).toBe(true);
  });
  it("keeps the folder to the wrapped command, and the worktree exempt", () => {
    expect(deletes("env -C /home/clot ls && rm x")).toBe(false);
    expect(deletes(`env -C ${WORKTREE}/sub rm x`, "/home/clot")).toBe(false);
  });
});

describe("Delete behind a wrapper's folder options", () => {
  it("takes the last of one wrapper's, and adds up nested wrappers'", () => {
    expect(deletes("env -C /home -C sub rm x")).toBe(false);
    expect(deletes("env -C /home env -C clot rm x")).toBe(true);
  });
  it("reads a substitution in the folder before the wrapper's", () => {
    expect(deletes("env -C /home/clot echo $(rm x)")).toBe(false);
  });
});
