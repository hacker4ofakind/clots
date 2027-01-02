import { APPROVED, DELETES, GUARD_PASSES, GUARD_REFUSES, NO_DELETES, REFUSED } from "../helpers/lock-cases.js";
import { beforeEach, describe, expect, it } from "vitest";
import { CREDENTIALS_REFUSAL, MEMORY_REFUSAL } from "../../src/agent/command-check.js";
import type { CallGate, RunnerOptions, TurnRequest } from "../../src/agent/runner.js";
import { EngineJudge, JUDGED_BEFORE, NO_CALLS, UNKNOWN_SESSION, type LiveTurn } from "../../src/engine/judge.js";
import { PermissionRules } from "../../src/permissions/rules.js";

const WORKTREE = "/workspace/worktrees/w1";
const REPO = "/workspace/repo";
let list: unknown[];
let yes: Set<string>;
let asked: { name: string; rule?: string }[];
let gone: string | undefined;

const rules = new PermissionRules(() => list);
const key = (call: { name: string; args: Record<string, unknown>; cwd?: string }) => `${call.name} ${JSON.stringify(call.args)}${call.cwd ? ` in ${call.cwd}` : ""}`;
const gate: CallGate = {
  take: (call) => yes.delete(key(call)),
  askRule: async (call, rule) => (asked.push({ name: call.name, rule: rule?.rule }), `Asked about ${rule?.rule}.`),
};
const options: RunnerOptions = {
  clot: "graphite",
  env: {},
  testCommand: "npm test",
  permissions: { rules: () => rules.forClot("graphite") },
  revoked: (tool) => (tool === "Skill" ? gone : undefined),
  clapboardPathOk: async (file) => !file.includes("linked"),
};
const base = { prompt: "go", effort: "low" as const, model: "m", onText: () => undefined, calls: gate };
const requests = {
  worker: (): TurnRequest => ({ ...base, role: "worker", cwd: WORKTREE, systemPrompt: "W", guard: { branch: "clot/fix-a1b2", base: "main", repo: "o/r" }, workerTools: {} as never, onStep: () => undefined, newSessionId: "w1" }),
  main: (): TurnRequest => ({ ...base, role: "main", newSessionId: "m1" }),
  side: (): TurnRequest => ({ ...base, role: "main", newSessionId: "m1", noTools: true }),
  confined: (): TurnRequest => ({ ...base, role: "main", newSessionId: "m1", confined: {} }),
};
type Kind = keyof typeof requests;

function engine(kind: Kind, extra: Partial<LiveTurn> = {}) {
  const request = requests[kind]();
  const turn: LiveTurn = { clot: "graphite", kind: kind === "side" ? "none" : kind, cwd: kind === "worker" ? WORKTREE : REPO, request, options, granted: new Set(), ...extra };
  const judge = new EngineJudge({ turnOf: async (id) => (id === "s" || id === "child" ? turn : undefined) });
  let n = 0;
  const call = (tool: string, input: unknown, callId = `c${++n}`, sessionId = "s") => judge.judge({ sessionId, callId, tool, input });
  return { judge, turn, call, refusal: async (tool: string, input: unknown) => ((answer) => (answer.run ? undefined : answer.reason))(await call(tool, input)) };
}

beforeEach(() => {
  list = [];
  yes = new Set();
  asked = [];
  gone = undefined;
});

const patch = (...lines: string[]) => ({ patchText: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") });

describe("the lock's answers", () => {
  const MEMORY = "/var/lib/clots/memory/a.md";
  const LOCKED = "ocked";
  /** The engine's call, and what of the refusal it is given: none for one that runs. */
  const cases: [Kind, string, unknown, string | undefined][] = [
    ["main", "shell", { command: "git log -1" }, undefined],
    ["main", "shell", { command: "npm test" }, undefined],
    ["main", "shell", { command: "touch a" }, LOCKED],
    ["main", "shell", { command: "ls > a" }, LOCKED],
    ["main", "shell", { command: "cat ~/.claude/.credentials.json" }, CREDENTIALS_REFUSAL],
    ["main", "read", { path: "a" }, undefined],
    ["main", "read", { path: "~/.claude/.credentials.json" }, CREDENTIALS_REFUSAL],
    ["main", "write", { path: "a", content: "x" }, LOCKED],
    ["main", "write", { path: MEMORY, content: "x" }, MEMORY_REFUSAL],
    ["main", "edit", { path: MEMORY, oldString: "a", newString: "b" }, MEMORY_REFUSAL],
    ["main", "write", { path: "~/clapboards/plan.clap", content: "x" }, undefined],
    ["main", "write", { path: "~/clapboards/linked.clap", content: "x" }, "is a link to somewhere else"],
    ["main", "webfetch", { url: "https://x.test" }, undefined],
    ["main", "websearch", { query: "x" }, undefined],
    ["main", "mcp__clots__email_send", {}, undefined],
    ["main", "mcp__clots_worker__report", {}, "Only the daemon's tools are"],
    ["worker", "shell", { command: "npm run build > log" }, undefined],
    ["worker", "shell", { command: "git push origin main" }, "never pushes"],
    ["worker", "shell", { command: "gh pr merge 3" }, "gh pr merge"],
    ["worker", "write", { path: "a", content: "x" }, undefined],
    ["worker", "write", { path: "../../repo/x.txt", content: "x" }, "main session's checkout"],
    ["worker", "edit", { path: `${REPO}/.git/config`, oldString: "a", newString: "b" }, "main session's checkout"],
    ["worker", "write", { path: "/workspace/repository/a", content: "x" }, undefined],
    ["worker", "read", { path: `${REPO}/a` }, undefined],
    ["worker", "write", { path: MEMORY, content: "x" }, MEMORY_REFUSAL],
    ["worker", "mcp__clots_worker__report", {}, undefined],
    ["worker", "mcp__clots__email_send", {}, "Only the daemon's tools are"],
    ["side", "read", { path: "a" }, NO_CALLS],
    ["confined", "read", { path: "a" }, "only this review's own tools run here"],
    ["confined", "mcp__clots__email_send", {}, "only this review's own tools run here"],
  ];
  it.each(cases)("%s: %s %j", async (kind, tool, input, refused) => {
    const said = await engine(kind).refusal(tool, input);
    if (refused === undefined) expect(said).toBeUndefined();
    else expect(said).toContain(refused);
  });

  it("keeps a worker off the main checkout through a link, and with a patch", async () => {
    const linked = engine("worker", { resolve: async (file) => file.replace(`${WORKTREE}/link`, REPO) });
    expect(await linked.refusal("write", { path: "link/new.txt", content: "x" })).toContain("main session's checkout");
    expect(await linked.refusal("patch", patch(`*** Delete File: ${REPO}/a`))).toContain("main session's checkout");
    expect(await linked.refusal("write", { path: "new.txt", content: "x" })).toBeUndefined();
  });

  const commandOf = (one: unknown) => (Array.isArray(one) ? one[0] : one) as string;
  it.each(APPROVED.map(commandOf))("the lock lets a main session run: %s", async (command) => {
    expect(await engine("main").refusal("shell", { command })).toBeUndefined();
  });
  it.each(REFUSED.map(commandOf))("the lock refuses a main session: %s", async (command) => {
    expect(await engine("main").refusal("shell", { command })).toMatch(/^Refused/);
  });
  it.each(GUARD_PASSES.map(commandOf))("the guard lets a worker run: %s", async (command) => {
    expect(await engine("worker").refusal("shell", { command })).toBeUndefined();
  });
  it.each(GUARD_REFUSES.map(commandOf))("the guard refuses a worker: %s", async (command) => {
    expect(await engine("worker").refusal("shell", { command })).toMatch(/^Refused/);
  });
  it.each(DELETES)("a delete rule covers: %s", async (command) => {
    list = [{ rule: "Delete(**)", action: "deny" }];
    expect(await engine("worker").refusal("shell", { command })).toBe("Refused by the permission rule Delete(**).");
  });
  it.each(NO_DELETES)("a delete rule leaves: %s", async (command) => {
    list = [{ rule: "Delete(**)", action: "deny" }];
    expect(await engine("worker").refusal("shell", { command })).toBeUndefined();
  });

  it("refuses a revoked skill, by the name it has on Claude Code", async () => {
    gone = "That version was replaced.";
    expect(await engine("main").refusal("skill", { id: "x" })).toBe(gone);
  });
});

describe("the permission rules, matched by the daemon alone", () => {
  const denied = async (rule: string, tool: string, input: unknown, kind: Kind = "worker") => {
    list = [{ rule, action: "deny" }];
    return (await engine(kind).refusal(tool, input))?.startsWith("Refused by the permission rule") === true;
  };

  it.each(["npm publish", "cd x && npm publish", "echo $(npm publish)", 'echo "a $(npm publish --tag x)"', "echo `npm publish`", "(cd x; npm publish)", "for d in a b; do npm publish; done", "if true; then npm publish; fi", "{ npm publish; }", "X=1 timeout 5 npm publish", "cat <(npm publish)", "! npm publish", "npm \\\npublish", "# don't\nnpm publish", "ls # it's\nnpm publish", "cat <<EOF\nit's\nEOF\nnpm publish", "cat <<EOF\n$(npm publish)\nEOF", "cat <<-'E'\n\tdon't\n\tE\nnpm publish", "echo 'open\nnpm publish", 'npm "publish"', "npm  publish", "n\\pm publish", "/usr/local/bin/npm publish", "env -i A=1 npm publish", "nice -n 5 npm publish", "echo x | xargs npm publish", "bash -c 'npm publish'", "eval npm publish", "npm publish>log", "# x\\\nnpm publish", "echo $((1<<2))\nnpm publish", "((x = 1 << 2))\nnpm publish", "cat <<EOF\nnpm publish", "echo \\ #; npm publish", "cat <<'E'\nx\\\nE\nnpm publish", "echo $\\\n(npm publish)", "((x)) # it's\nnpm publish", "echo ${x:-((1))#}; npm publish", "echo a((1))#; npm publish", "for ((;;)) do npm publish; done", "cat <<E\nx\nE\\\n\nnpm publish", "((npm publish); (true))", "$((npm publish); (true))", "cat <(echo x)#; (npm publish)", "cat <<'E'#; (npm publish)\nE#", "env sh -c 'npm publish'", "eval ".repeat(6) + "npm publish", "echo \\>& npm publish", "$(".repeat(40) + "npm publish" + ")".repeat(40)])("Bash(npm publish:*) covers %s", async (command) => {
    expect(await denied("Bash(npm publish:*)", "shell", { command })).toBe(true);
  });
  it.each(["echo 'npm publish'", "echo '$(npm publish)'", "npm publisher", "grep 'a; npm publish' x", "ls # npm publish"])("Bash(npm publish:*) leaves %s", async (command) => {
    expect(await denied("Bash(npm publish:*)", "shell", { command })).toBe(false);
  });

  const secret: [string, unknown][] = [
    ["read", { path: "secret.txt" }],
    ["grep", { pattern: "x", path: "secret.txt" }],
    ["edit", { path: "secret.txt", oldString: "a", newString: "b" }],
    ["write", { path: "secret.txt", content: "" }],
    ["patch", patch("*** Update File: secret.txt", "@@", "-a", "+b")],
    ["patch", patch("*** Update File: other.txt", "@@", "-a", "+b", "*** Delete File: secret.txt")],
    ...["cat secret.txt", "head -n 5 secret.txt", "tail ./secret.txt", "sed -n 1p secret.txt", "grep x secret.txt", "wc < secret.txt", "cd sub && cat ../secret.txt", "echo $(cat secret.txt)", "cat 'secret.txt'", "echo x > secret.txt", "echo x >| secret.txt", "cat x; cd sub; cat ../secret.txt", "echo x >\\\n| secret.txt", "sh -c 'cat secret.txt'", "bash -lc 'echo x > secret.txt'", "eval cat secret.txt", "sudo cat secret.txt", "env -i sh -c 'cat secret.txt'", "xargs -n 1 cat secret.txt", "cd missing; cat secret.txt", "(cd sub); cat secret.txt", "cat secret.txt; cd sub; cat secret.txt", "cd sub; cd sub; cat ../../secret.txt", "echo $(cd sub; cd sub; cat ../../secret.txt)", "eval ".repeat(6) + "cat secret.txt", "sudo " + "x ".repeat(3000) + "ls", "cd a; cd b; cd c; cd d; cd e; cd f; cd g; ls"].map((command): [string, unknown] => ["shell", { command }]),
  ];
  it.each(secret)("Read(./secret.txt) covers %s %j", async (tool, input) => {
    expect(await denied("Read(./secret.txt)", tool, input)).toBe(true);
  });
  it.each(["cat other.txt", "echo secret.txt", "ls secret.txt.d"])("Read(./secret.txt) leaves %s", async (command) => {
    expect(await denied("Read(./secret.txt)", "shell", { command })).toBe(false);
  });

  it("begins a relative rule at the session's folder, wherever the command runs", async () => {
    const read = (command: string, workdir: string) => denied("Read(./keys/**)", "shell", { command, workdir });
    expect(await read("cat keys/a", "/tmp")).toBe(false);
    expect(await read(`cat ${WORKTREE}/keys/a`, "/tmp")).toBe(true);
    expect(await read("cat ../keys/a", "sub")).toBe(true);
    expect(await read("cat a", "keys")).toBe(true);
  });

  it("covers a link that leads to the file", async () => {
    list = [{ rule: "Read(~/keys/**)", action: "deny" }];
    const turn = engine("worker", { resolve: async (file) => (file.endsWith("/link") ? "/home/clot/keys/a" : file) });
    expect(await turn.refusal("read", { path: "link" })).toContain("Refused by the permission rule");
    expect(await turn.refusal("read", { path: "plain" })).toBeUndefined();
  });

  it("covers a shell line that names such a link, and refuses one whose files cannot be looked up", async () => {
    list = [{ rule: "Read(~/keys/**)", action: "deny" }];
    const turn = engine("worker", { resolve: async (file) => (file.endsWith("/link") ? "/home/clot/keys/a" : file) });
    expect(await turn.refusal("shell", { command: "cat plain link" })).toContain("Refused by the permission rule");
    expect(await turn.refusal("shell", { command: "cat plain" })).toBeUndefined();
    expect(await turn.refusal("shell", { command: `cat ${Array.from({ length: 300 }, (_, i) => `f${i}`).join(" ")} link` })).toContain("names too many of them");
    const broken = engine("worker", { resolve: async () => Promise.reject(new Error("the helper is gone")) });
    await expect(broken.refusal("shell", { command: "cat link" })).rejects.toThrow("the helper is gone");
  });

  it("gives a search the files it must leave out", async () => {
    list = [{ rule: "Read(.env)", action: "deny" }];
    const { call, judge } = engine("worker");
    const answer = await call("grep", { pattern: "x" });
    expect(answer.run && judge.take(answer.ticket, () => true)!.hidden).toEqual(["**/.env"]);
  });

  it("asks about a delete outside the worktree: a command's own folder, and a patch", async () => {
    list = [{ rule: "Delete(**)", action: "ask" }];
    const { refusal } = engine("worker");
    expect(await refusal("shell", { command: "rm a", workdir: "/home/clot" })).toBe("Asked about Delete(**).");
    expect(await refusal("shell", { command: "rm a" })).toBeUndefined();
    expect(await refusal("patch", patch("*** Delete File: ~/a"))).toBe("Asked about Delete(**).");
    expect(await refusal("patch", patch("*** Update File: ~/a", "*** Move to: b", "@@", "-x", "+y"))).toBe("Asked about Delete(**).");
    expect(await refusal("patch", patch("*** Delete File: a"))).toBeUndefined();
  });
});

describe("one verdict for one call", () => {
  it("runs a call after a yes once, and not twice", async () => {
    list = [{ rule: "Bash(git log:*)", action: "ask" }];
    const { call } = engine("main");
    expect(await call("shell", { command: "git log -1" })).toEqual({ run: false, reason: "Asked about Bash(git log:*)." });
    yes.add(key({ name: "Bash", args: { command: "git log -1" }, cwd: REPO }));
    expect(await call("shell", { command: "git log -1" })).toMatchObject({ run: true });
    expect(await call("shell", { command: "git log -1" })).toMatchObject({ run: false });
    expect(asked).toHaveLength(2);
  });

  it("refuses a patch whole for one file, and does not use up a yes to it", async () => {
    list = [{ rule: "Edit(a/**)", action: "ask" }, { rule: "Edit(b/**)", action: "deny" }];
    const input = patch("*** Add File: a/x", "+1", "*** Add File: b/y", "+1");
    yes.add(key({ name: "Patch", args: input }));
    const { refusal } = engine("worker");
    expect(await refusal("patch", input)).toContain("Refused by the permission rule Edit(b/**)");
    expect(yes.size).toBe(1);
  });

  it("asks once for a patch several rules ask about, and one yes covers it", async () => {
    list = [{ rule: "Edit(a/**)", action: "ask" }];
    const input = patch("*** Add File: a/x", "+1", "*** Add File: a/y", "+1");
    const { refusal } = engine("worker");
    expect(await refusal("patch", input)).toBe("Asked about Edit(a/**).");
    expect(asked).toEqual([{ name: "Patch", rule: "Edit(a/**)" }]);
    yes.add(key({ name: "Patch", args: input }));
    expect(await refusal("patch", input)).toBeUndefined();
  });

  it("judges a call ID once in a session, and gives a ticket that runs once with what was judged", async () => {
    const { call, judge } = engine("worker");
    const first = await call("shell", { command: "ls" }, "same");
    expect(await call("shell", { command: "ls" }, "same")).toEqual({ run: false, reason: JUDGED_BEFORE });
    expect(await call("shell", { command: "ls" }, "same", "child")).toMatchObject({ run: true });
    const { ticket } = first as { ticket: string };
    expect(judge.take(ticket, (tool) => tool === "read")).toBeUndefined();
    expect(judge.take(ticket, (tool) => tool === "shell")!.input).toEqual({ command: "ls" });
    expect(judge.take(ticket, () => true)).toBeUndefined();
  });

  it("refuses a session that is not known, and what a finished turn left", async () => {
    const { call, judge, turn } = engine("worker");
    expect(await call("read", { path: "a" }, "x", "stranger")).toEqual({ run: false, reason: UNKNOWN_SESSION });
    const { ticket } = (await call("read", { path: "a" })) as { ticket: string };
    judge.forget(turn);
    expect(judge.take(ticket, () => true)).toBeUndefined();
  });

  it("holds a subagent to the worker's limits, and to subagents of its own turn", async () => {
    const { call, refusal } = engine("worker", { owns: (id) => id === "child" });
    expect(await call("shell", { command: "git push origin main" }, "p", "child")).toMatchObject({ run: false });
    const follow = (sessionID: string) => refusal("subagent", { agent: "general", description: "d", prompt: "p", sessionID });
    expect(await follow("child")).toBeUndefined();
    expect(await follow("other")).toContain("not one of this session's own subagents");
  });

  it("refuses a tool or a field it does not know", async () => {
    const { refusal } = engine("worker");
    expect(await refusal("execute", { code: "fetch()" })).toContain("not available");
    expect(await refusal("shell", { command: "ls", machine: "m" })).toContain("not called with what it takes");
  });
});
