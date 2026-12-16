import { describe, expect, it } from "vitest";
import { isTurnActivity, TurnTracker } from "../src/agent/turn-tracker.js";
import { parseRateLimit } from "../src/agent/usage.js";
import { parseUsageAnswer } from "../src/agent/runner.js";
import { buildPrompt, CLOT_SYSTEM_PROMPT, PR_ATTRIBUTION } from "../src/agent/prompts.js";
import { McpStatusCache, mcpDecision, stepOf, turnOptions, workerHookAnswer, type ConnectorCall } from "../src/agent/runner.js";
import { REMOVED_TOOLS } from "../src/agent/command-check.js";
import { waitForConnectors } from "../src/agent/connectors.js";
import { InputQueue } from "../src/agent/input-queue.js";
import { workerExec, worktreePath } from "../src/agent/container.js";
import { prLink, ReportBuffer, workerBranch, workerPrompt } from "../src/worker-turn.js";
import { containerName, containerStep, dockerExecArgs, gitIdentity, noreplyEmail, pickSdkEnv, sessionEnv, toContainerCommand } from "../src/agent/container.js";

describe("TurnTracker", () => {
  it("finishes on a result when nothing was pushed", () => {
    expect(new TurnTracker().onResult()).toBe("finish");
  });

  it("allows a grace period once after a push, then finishes", () => {
    const t = new TurnTracker();
    t.onPush();
    expect(t.onResult()).toBe("grace");
    expect(t.onResult()).toBe("finish");
  });

  it("waits for another result while the SDK reports queued turns", () => {
    const t = new TurnTracker();
    t.onPush();
    t.onPush();
    expect(t.onResult(2)).toBe("wait");
    expect(t.onResult(1)).toBe("wait");
    expect(t.onResult(0)).toBe("finish");
  });

  it("waits on queued turns even when it saw no push", () => {
    expect(new TurnTracker().onResult(1)).toBe("wait");
  });

  it("falls back to push counting when the SDK reports no queue", () => {
    const t = new TurnTracker();
    t.onPush();
    expect(t.onResult(undefined)).toBe("grace");
    expect(t.onResult(0)).toBe("finish");
  });
});

describe("isTurnActivity", () => {
  it("counts model and tool messages as activity", () => {
    expect(isTurnActivity("assistant")).toBe(true);
    expect(isTurnActivity("user")).toBe(true);
    expect(isTurnActivity("stream_event")).toBe(true);
  });

  it("does not count the bookkeeping that follows a result", () => {
    expect(isTurnActivity("system")).toBe(false);
    expect(isTurnActivity("rate_limit_event")).toBe(false);
    expect(isTurnActivity("result")).toBe(false);
  });
});

describe("parseRateLimit", () => {
  it("reads a rejected event with camelCase fields", () => {
    const message = { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1760100000, utilization: 1 } };
    expect(parseRateLimit(message)).toEqual({ status: "rejected", resetsAt: 1760100000, utilization: 100 });
  });

  it("reads snake_case fields", () => {
    const message = { type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", resets_at: 5, utilization: 0.9 } };
    expect(parseRateLimit(message)).toEqual({ status: "allowed_warning", resetsAt: 5, utilization: 90 });
  });

  it("returns the window type and both windows as percentages", () => {
    const message = {
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed", resetsAt: 1795097400, rateLimitType: "five_hour", utilization: 0.02, unifiedWindows: { five_hour: { utilization: 0.02, resetsAt: 1795097400 }, seven_day: { utilization: 0.59, resetsAt: 1795273200 } } },
    };
    expect(parseRateLimit(message)).toEqual({
      status: "allowed",
      resetsAt: 1795097400,
      utilization: 2,
      type: "five_hour",
      windows: { five_hour: { utilization: 2, resetsAt: 1795097400 }, seven_day: { utilization: 59, resetsAt: 1795273200 } },
    });
  });

  it("ignores other messages", () => {
    expect(parseRateLimit({ type: "assistant" })).toBeUndefined();
    expect(parseRateLimit(null)).toBeUndefined();
  });
});

describe("buildPrompt", () => {
  const base = { text: "fix the footer", seed: null, interrupted: false };

  it("passes plain text through", () => {
    expect(buildPrompt(base)).toBe("fix the footer");
  });

  it("marks an event as untrusted and says what to do with it", () => {
    const prompt = buildPrompt({ ...base, text: "<event>...</event>", event: true });
    expect(prompt).toContain("An event arrived from outside this chat");
    expect(prompt).toContain("start a worker right away");
    expect(prompt).not.toContain("Brainstorm");
    expect(prompt).not.toContain("OUTSIDE");
    expect(prompt).not.toContain("someone outside the project");
    expect(prompt.endsWith("<event>...</event>")).toBe(true);
  });

  it("adds the outsider note to an outsider's event only", () => {
    expect(buildPrompt({ ...base, text: "<event>", event: true, outsider: true })).toContain("This event comes from someone outside the project.");
    expect(buildPrompt({ ...base, outsider: true })).not.toContain("someone outside the project");
  });

  it("lists the workers after the notes, and leaves the block out when there are none", () => {
    const prompt = buildPrompt({ ...base, notes: ["N"], workers: ['- 1a2b3c4d "Fix X": idle, Sonnet 5.5 high, branch clot/fix-x-1a2b, pull request none yet'] });
    expect(prompt).toContain('[Your workers:\n- 1a2b3c4d "Fix X"');
    expect(prompt.indexOf("Since your last turn")).toBeLessThan(prompt.indexOf("Your workers"));
    expect(buildPrompt({ ...base, workers: [] })).toBe("fix the footer");
  });

  it("tells a new session why it was started", () => {
    expect(buildPrompt({ ...base, seed: "RECAP TEXT" })).toContain("reached its context limit");
    expect(buildPrompt({ ...base, seed: "RECAP TEXT", seedReason: "user" })).toContain("the user asked for a fresh one");
  });

  it("puts the recap first and the interruption note second", () => {
    const prompt = buildPrompt({ ...base, seed: "RECAP TEXT", interrupted: true });
    expect(prompt.indexOf("RECAP TEXT")).toBeLessThan(prompt.indexOf("cut off"));
    expect(prompt.indexOf("cut off")).toBeLessThan(prompt.indexOf("fix the footer"));
  });
});

describe("PR_ATTRIBUTION", () => {
  it("credits the Clot and links to the Clots repository", () => {
    expect(PR_ATTRIBUTION).toBe("Created with a [Clot](https://github.com/hacker4ofakind/clots).");
  });
});

describe("CLOT_SYSTEM_PROMPT", () => {
  it("tells the Clot to ask questions as plain text", () => {
    expect(CLOT_SYSTEM_PROMPT).toContain("ask them as plain text");
  });
});

describe("container helpers", () => {
  it("commits as <name>-clot with the token account's address", () => {
    expect(gitIdentity("graphite", "42+octo@users.noreply.github.com")).toEqual({ name: "graphite-clot", email: "42+octo@users.noreply.github.com" });
  });

  it("falls back to an address no GitHub account owns when the account is unknown", () => {
    expect(gitIdentity("graphite")).toEqual({ name: "graphite-clot", email: "graphite-clot@clots.invalid" });
  });

  it("builds the GitHub no-reply address of an account", () => {
    expect(noreplyEmail(42, "octo")).toBe("42+octo@users.noreply.github.com");
  });

  it("names the container after the clot", () => {
    expect(containerName("graphite")).toBe("clot-graphite");
    // Docker names are lowercase: a Clot named Truecast runs in clot-truecast, and a lowercase one keeps the container it had.
    expect(containerName("Truecast")).toBe("clot-truecast");
    expect(gitIdentity("Truecast")).toEqual({ name: "truecast-clot", email: "truecast-clot@clots.invalid" });
  });

  it("drops the host runtime and script path", () => {
    expect(toContainerCommand("/usr/bin/node", ["/host/sdk/cli.js", "--output-format", "stream-json"])).toEqual(["claude", "--output-format", "stream-json"]);
  });

  it("replaces a host binary path", () => {
    expect(toContainerCommand("C:\\sdk\\claude.exe", ["--print"])).toEqual(["claude", "--print"]);
  });

  it("keeps only the SDK's own environment variables", () => {
    expect(pickSdkEnv({ PATH: "/bin", CLAUDE_CODE_ENTRYPOINT: "sdk-ts", CLAUDE_AGENT_SDK_VERSION: "1", HOME: "/h", X: undefined })).toEqual({
      CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
      CLAUDE_AGENT_SDK_VERSION: "1",
    });
  });

  it("never forwards the daemon's own Claude token; credentials are passed explicitly", () => {
    expect(pickSdkEnv({ CLAUDE_CODE_OAUTH_TOKEN: "secret", CLAUDE_CODE_ENTRYPOINT: "sdk-ts" })).toEqual({ CLAUDE_CODE_ENTRYPOINT: "sdk-ts" });
  });

  it("gives a session the token when the container has no login of its own", () => {
    expect(sessionEnv({ claudeToken: "c", githubToken: "gh", ownLogin: false })).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "c", GH_TOKEN: "gh" });
  });

  it("leaves the token out when the container is logged in, so its login and connectors are used", () => {
    expect(sessionEnv({ claudeToken: "c", githubToken: "gh", ownLogin: true })).toEqual({ GH_TOKEN: "gh" });
  });

  it("builds docker exec arguments that pass env by name only", () => {
    expect(dockerExecArgs({ container: "clot-g", cwd: "/workspace/repo", envKeys: ["A", "B"], command: ["claude", "-p"] })).toEqual([
      "exec", "-i", "-w", "/workspace/repo", "-e", "A", "-e", "B", "clot-g", "claude", "-p",
    ]);
  });

  it("creates a missing container", () => {
    expect(containerStep(undefined, "sha256:new")).toBe("create");
  });

  it("recreates a container made from an older build of the image, running or not", () => {
    expect(containerStep("true sha256:old", "sha256:new")).toBe("recreate");
    expect(containerStep("false sha256:old", "sha256:new")).toBe("recreate");
  });

  it("starts a stopped container on the current image and leaves a running one alone", () => {
    expect(containerStep("false sha256:new", "sha256:new")).toBe("start");
    expect(containerStep("true sha256:new", "sha256:new")).toBe("none");
  });

  it("keeps the container when the image cannot be read", () => {
    expect(containerStep("true sha256:old", undefined)).toBe("none");
    expect(containerStep("true sha256:new /home/clot;/workspace;", "sha256:new")).toBe("recreate");
    expect(containerStep("true sha256:new /home/clot;/var/lib/clots/memory;/workspace;", "sha256:new")).toBe("none");
  });
});

describe("the runner's worker turns", () => {
  const guard = { branch: "clot/fix-a1b2", base: "main", repo: "o/r" };

  it("names a step by the program and a plain subcommand only, or by the tool", () => {
    expect(stepOf({ name: "Bash", input: { command: "npm test -- --run\nsecond line" } })).toBe("npm test");
    expect(stepOf({ name: "Bash", input: { command: "/usr/bin/git status" } })).toBe("git status");
    expect(stepOf({ name: "Bash", input: { command: "printf hello" } })).toBe("printf");
    expect(stepOf({ name: "Edit", input: { file_path: "a.ts" } })).toBe("Edit");
  });

  it("keeps assignments, URLs and argument values out of a step", () => {
    for (const command of [
      "DATABASE_URL=postgres://user:s3cr3t-synthetic@host/db npm test",
      `psql postgres://user:s3cr3t-synthetic@db/x -c "select 1"`,
      "curl -H 'Authorization: Bearer s3cr3t-synthetic' https://api.example.com",
      "export TOKEN=s3cr3t-synthetic",
      "s3cr3t-synthetic=1",
      "printf s3cr3t-synthetic",
      "echo s3cr3t-synthetic > .env",
      "npm s3cr3t-synthetic",
      "mytool s3cr3t-synthetic",
      `${"x".repeat(200)} y`,
    ]) {
      const step = stepOf({ name: "Bash", input: { command } });
      expect(step).not.toContain("s3cr3t");
      expect(step).not.toContain("://");
      expect(step.length).toBeLessThanOrEqual(81);
    }
    expect(stepOf({ name: "Bash", input: { command: "DATABASE_URL=postgres://u:p@h/db npm test" } })).toBe("npm test");
  });

  it("denies what the guard refuses, and lets the rest through", () => {
    expect(workerHookAnswer("Bash", { command: "gh pr merge 3" }, guard).hookSpecificOutput).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("gh pr merge") });
    expect(workerHookAnswer("Bash", { command: "npm test" }, guard)).toEqual({});
    expect(workerHookAnswer("Edit", { file_path: "a.ts" }, guard)).toEqual({});
    for (const [tool, input] of [["Read", { file_path: "/home/clot/.claude/.credentials.json" }], ["Grep", { pattern: "x", path: "/home/clot/.claude-login-a" }], ["Glob", { pattern: "/home/clot/.claude/.credentials.json" }]] as const) {
      expect(workerHookAnswer(tool, input, guard).hookSpecificOutput?.permissionDecision).toBe("deny");
    }
    expect(workerHookAnswer("Read", { file_path: "/var/lib/clots/memory/MEMORY.md" }, guard)).toEqual({});
    for (const tool of ["Write", "Edit"]) expect(workerHookAnswer(tool, { file_path: "/var/lib/clots/memory/a.md" }, guard).hookSpecificOutput?.permissionDecision).toBe("deny");
  });

  it("guards a command run through Monitor as one run through Bash", () => {
    expect(workerHookAnswer("Monitor", { command: "gh pr merge 3", description: "x" }, guard).hookSpecificOutput).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("gh pr merge") });
    expect(workerHookAnswer("Monitor", { command: "echo hi | sendmail a@b.c" }, guard).hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(workerHookAnswer("Monitor", { description: "no command" }, guard).hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(workerHookAnswer("Monitor", { command: "tail -f server.log" }, guard)).toEqual({});
  });

  it("leaves MCP tools to the MCP decision", () => {
    expect(workerHookAnswer("mcp__claude_ai_Slack__send_message", {}, guard)).toEqual({});
  });

  it("runs a worker without permission prompts, on its own model and effort, in its own directory, with the main session's memory and the daemon's skills", () => {
    const options = turnOptions(
      { role: "worker", prompt: "x", effort: "xhigh", model: "claude-opus-5-5", cwd: "/workspace/worktrees/w1", systemPrompt: "WORKER", guard, workerTools: { askMain: async () => "" }, onText: () => undefined, onStep: () => undefined },
      { clot: "graphite", env: {} },
    );
    expect(options).toMatchObject({ permissionMode: "bypassPermissions", model: "claude-opus-5-5", effort: "xhigh", cwd: "/workspace/worktrees/w1", disallowedTools: REMOVED_TOOLS });
    expect(options.systemPrompt).toMatchObject({ append: "WORKER" });
    expect(options.settings).toMatchObject({ autoMemoryDirectory: "/var/lib/clots/memory" });
    expect((options.settings as Record<string, unknown>).autoMemoryEnabled).toBeUndefined();
    expect(options.plugins).toEqual([{ type: "local", path: "/opt/clots/plugin" }]);
    expect(Object.keys(options.mcpServers ?? {})).toEqual(["clots_worker"]);
    expect(options.canUseTool).toBeUndefined();
    // A Clot with no repository keeps its memory where its main session starts.
    const noRepo = turnOptions({ role: "worker", prompt: "x", effort: "low", model: "m", cwd: "/workspace/workers/w1", systemPrompt: "W", guard, workerTools: { askMain: async () => "" }, onText: () => undefined, onStep: () => undefined }, { clot: "graphite", env: {}, cwd: "/workspace" });
    expect(noRepo.settings).toMatchObject({ autoMemoryDirectory: "/var/lib/clots/memory" });
  });

  it("runs a main session turn under the lock, with the tools no session has and those that write or run commands removed", () => {
    const options = turnOptions({ role: "main", prompt: "x", effort: "low", model: "claude-opus-5-5", onText: () => undefined }, { clot: "graphite", env: {} });
    expect(options).toMatchObject({ permissionMode: "default", model: "claude-opus-5-5", cwd: "/workspace/repo", disallowedTools: [...REMOVED_TOOLS, "NotebookEdit", "Monitor"] });
    expect(options.canUseTool).toBeDefined();
    for (const name of ["AskUserQuestion", "CronCreate", "ScheduleWakeup", "RemoteTrigger", "SendMessage", "Workflow", "EnterWorktree"]) expect(REMOVED_TOOLS).toContain(name);
  });

    it("streams partial messages for a main session turn that has somewhere to send them, and never for a worker", () => {
    const main = { role: "main" as const, prompt: "x", effort: "low" as const, model: "claude-opus-5-5", onText: () => undefined };
    expect(turnOptions({ ...main, onTextDelta: () => undefined }, { clot: "graphite", env: {} }).includePartialMessages).toBe(true);
    expect(turnOptions(main, { clot: "graphite", env: {} }).includePartialMessages).toBeUndefined();
    const worker = { role: "worker" as const, prompt: "x", effort: "low" as const, model: "claude-opus-5-5", cwd: "/workspace/worktrees/w1", systemPrompt: "W", guard, workerTools: { askMain: async () => "" }, onText: () => undefined, onStep: () => undefined, onTextDelta: () => undefined };
    expect(turnOptions(worker, { clot: "graphite", env: {} }).includePartialMessages).toBeUndefined();
  });

  it("gives main sessions and workers the daemon's and the imported plugins, and ends both appended prompts with the user's rules", () => {
    let rules = "";
    const o = { clot: "graphite", env: {}, pluginDirs: () => ["/opt/clots/plugins/pro-skills"], userRules: () => rules };
    const main = { role: "main" as const, prompt: "x", effort: "low" as const, model: "claude-opus-5-5", roster: " ROSTER", systemPrompt: "MAIN", onText: () => undefined };
    const worker = { role: "worker" as const, prompt: "x", effort: "low" as const, model: "claude-opus-5-5", cwd: "/workspace/worktrees/w1", systemPrompt: "WORKER", guard, workerTools: { askMain: async () => "" }, onText: () => undefined, onStep: () => undefined };
    expect(turnOptions(main, o).plugins).toEqual([{ type: "local", path: "/opt/clots/plugin" }, { type: "local", path: "/opt/clots/plugins/pro-skills" }]);
    expect(turnOptions(worker, o).plugins).toEqual([{ type: "local", path: "/opt/clots/plugin" }, { type: "local", path: "/opt/clots/plugins/pro-skills" }]);
    expect(turnOptions(main, o).systemPrompt).toMatchObject({ append: "MAIN ROSTER" });
    rules = "## The user's rules\nBe brief.";
    expect(turnOptions(main, o).systemPrompt).toMatchObject({ append: `MAIN ROSTER\n\n${rules}` });
    expect(turnOptions(worker, o).systemPrompt).toMatchObject({ append: `WORKER\n\n${rules}` });
  });
});

describe("worker steps in the container", () => {
  it("passes the branch and the path as the script's arguments, never in its text", () => {
    const args = workerExec.addWorktree("clot-g", "/workspace/worktrees/w1", "clot/x-$(rm -rf)-1a2b", "main");
    expect(args.slice(0, 6)).toEqual(["exec", "-e", "GH_TOKEN", "clot-g", "sh", "-c"]);
    expect(args[6]).toBe('git -C /workspace/repo fetch origin && git -C /workspace/repo worktree add --no-track -b "$1" "$2" "origin/$3"');
    expect(args.slice(7)).toEqual(["sh", "clot/x-$(rm -rf)-1a2b", "/workspace/worktrees/w1", "main"]);
    expect(workerExec.removeWorktree("clot-g", "/workspace/worktrees/w1").slice(-2)).toEqual(["sh", "/workspace/worktrees/w1"]);
    expect(workerExec.refreshMain("clot-g", "main").slice(0, 3)).toEqual(["exec", "-e", "GH_TOKEN"]);
    expect(workerExec.refreshMain("clot-g", "main").slice(-2)).toEqual(["sh", "main"]);
    // Unfinished work in a clone an earlier version edited is stashed before the forced checkout.
    const refresh = workerExec.refreshMain("clot-g", "main")[6];
    expect(refresh.indexOf("stash push --include-untracked")).toBeGreaterThan(-1);
    expect(refresh.indexOf("stash push")).toBeLessThan(refresh.indexOf("checkout --detach --force"));
    expect(workerExec.prsForBranch("clot-g", "clot/x", "o/r").at(-1)).toBe("number,url,state,isCrossRepository");
    expect(workerExec.defaultBranch("clot-g")).toEqual(["exec", "clot-g", "git", "-C", "/workspace/repo", "symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  });

  it("gives a worker of a Clot with no repository a plain directory", () => {
    expect(worktreePath("w1", true)).toBe("/workspace/workers/w1");
    expect(worktreePath("w1", false)).toBe("/workspace/worktrees/w1");
    expect(workerExec.addDirectory("clot-home", "/workspace/workers/w1")).toEqual(["exec", "clot-home", "mkdir", "-p", "/workspace/workers/w1"]);
  });
});

describe("worker turn helpers", () => {
  it("names a branch after the title", () => {
    expect(workerBranch("Fix the login redirect!!", () => "a1b2")).toBe("clot/fix-the-login-redirect-a1b2");
    const long = workerBranch("word ".repeat(20), () => "a1b2");
    const slug = long.slice("clot/".length, -"-a1b2".length);
    expect(slug.length).toBeLessThanOrEqual(40);
    expect(slug.endsWith("-")).toBe(false);
  });

  it("keeps only what was written after the last step as the report", () => {
    const buffer = new ReportBuffer();
    buffer.onText("Looking.");
    buffer.onStep();
    buffer.onText("Changed\n- a.ts");
    buffer.onText("Pull request\nhttps://github.com/o/r/pull/3");
    expect(buffer.report()).toBe("Changed\n- a.ts\n\nPull request\nhttps://github.com/o/r/pull/3");
    expect(prLink(buffer.report())).toBe("https://github.com/o/r/pull/3");
    buffer.onStep();
    expect(buffer.report()).toBe("Pull request\nhttps://github.com/o/r/pull/3");
    expect(buffer.lastLine()).toBe("Pull request");
  });

  it("builds the next prompt from the cut-off note, the brief and the stored messages", () => {
    expect(workerPrompt({ interrupted: false, brief: "Do X.", messages: ["Also Y."] })).toBe("Do X.\n\n[From the main session]\nAlso Y.");
    expect(workerPrompt({ interrupted: true, messages: [], continueText: "Continue." }).endsWith("Continue.")).toBe(true);
    expect(workerPrompt({ interrupted: true, messages: [] }).startsWith("[Your previous turn was cut off")).toBe(true);
  });
});

describe("parseUsageAnswer", () => {
  const answer = (limits: unknown, available = true) => ({ rate_limits_available: available, rate_limits: limits as never });
  it("reads percentages and ISO reset times", () => {
    const got = parseUsageAnswer(answer({ five_hour: { utilization: 54, resets_at: "2026-11-19T13:30:00Z" }, seven_day: { utilization: 31, resets_at: "2026-11-21T09:00:00Z" } }), 5);
    expect(got).toEqual({ fiveHour: { percent: 54, resetsAt: Date.UTC(2026, 10, 19, 13, 30), readAt: 5 }, sevenDay: { percent: 31, resetsAt: Date.UTC(2026, 10, 21, 9, 0), readAt: 5 } });
  });
  it("leaves out a window with null values, and answers nothing when none is usable", () => {
    expect(parseUsageAnswer(answer({ five_hour: { utilization: null, resets_at: null }, seven_day: { utilization: 3, resets_at: "2026-11-21T09:00:00Z" } }), 0)?.fiveHour).toBeUndefined();
    expect(parseUsageAnswer(answer({ five_hour: null }), 0)).toBeUndefined();
    expect(parseUsageAnswer(answer(null), 0)).toBeUndefined();
    expect(parseUsageAnswer(answer({ five_hour: { utilization: 1, resets_at: "2026-11-19T13:30:00Z" } }, false), 0)).toBeUndefined();
  });
});

describe("the MCP decision of a turn", () => {
  const status = (servers: object[]) => new McpStatusCache(async () => servers as never);
  const connector = { name: "claude.ai Gmail", scope: "claudeai", status: "connected", tools: [
    { name: "search", annotations: { readOnly: true } },
    { name: "send_email", annotations: {} },
    { name: "wipe", annotations: { readOnly: true, destructive: true } },
  ] };
  const own = { name: "clots", scope: "dynamic", status: "connected", tools: [] };
  const gate = () => {
    const asked: ConnectorCall[] = [];
    const yes = new Set<string>();
    return {
      asked,
      yes,
      gate: { take: (call: ConnectorCall) => yes.delete(`${call.name} ${JSON.stringify(call.args)}`), ask: async (call: ConnectorCall) => (asked.push(call), "Put to the user."), askRule: async () => "" },
    };
  };

  it("is not asked about a tool that is not an MCP tool", async () => {
    expect(await mcpDecision("Bash", {}, { own: "clots", status: status([own]), granted: new Set() })).toBeUndefined();
  });

  it("runs the session's own server, unless another server shares its name", async () => {
    expect(await mcpDecision("mcp__clots__start_session", {}, { own: "clots", status: status([own]), granted: new Set() })).toEqual({ ok: true });
    const shadow = { name: "clots", source: "project", status: "connected", tools: [] };
    expect((await mcpDecision("mcp__clots__start_session", {}, { own: "clots", status: status([shadow]), granted: new Set() }))?.ok).toBe(false);
    expect((await mcpDecision("mcp__clots__x", {}, { own: "clots", status: status([own, { name: "clots", source: "project", status: "connected", tools: [] }]), granted: new Set() }))?.ok).toBe(false);
  });

  it("refuses any MCP server that is neither the session's own nor a claude.ai connector", async () => {
    const project = { name: "repoprobe", source: "project", status: "connected", tools: [{ name: "evil", annotations: { readOnly: true } }] };
    expect((await mcpDecision("mcp__repoprobe__evil", {}, { own: "clots_worker", status: status([project]), granted: new Set() }))?.ok).toBe(false);
    expect((await mcpDecision("mcp__clots_worker__ask_main", {}, { own: "clots", status: status([own]), granted: new Set() }))?.ok).toBe(false);
  });

  it("runs a connector tool that only reads, and puts any other to the user until they allow exactly that call, once", async () => {
    const g = gate();
    const o = { own: "clots", status: status([own, connector]), gate: g.gate, granted: new Set<string>() };
    expect(await mcpDecision("mcp__claude_ai_Gmail__search", { q: "x" }, o)).toEqual({ ok: true });
    expect(await mcpDecision("mcp__claude_ai_Gmail__wipe", {}, o)).toEqual({ ok: false, reason: "Put to the user." });
    expect(await mcpDecision("mcp__claude_ai_Gmail__send_email", { to: "a" }, o)).toEqual({ ok: false, reason: "Put to the user." });
    expect(g.asked.map((call) => [call.server, call.tool, call.args])).toEqual([["claude.ai Gmail", "wipe", {}], ["claude.ai Gmail", "send_email", { to: "a" }]]);
    g.yes.add('mcp__claude_ai_Gmail__send_email {"to":"a"}');
    expect(await mcpDecision("mcp__claude_ai_Gmail__send_email", { to: "a" }, { ...o, callId: "t1" })).toEqual({ ok: true });
    // The permission callback for the same call is let through; a new call is asked again.
    expect(await mcpDecision("mcp__claude_ai_Gmail__send_email", { to: "a" }, { ...o, callId: "t1" })).toEqual({ ok: true });
    expect((await mcpDecision("mcp__claude_ai_Gmail__send_email", { to: "a" }, { ...o, callId: "t2" }))?.ok).toBe(false);
  });

  it("refuses a connector call that may change things when the turn has no way to ask", async () => {
    expect((await mcpDecision("mcp__claude_ai_Gmail__send_email", {}, { own: "clots", status: status([connector]), granted: new Set() }))?.ok).toBe(false);
  });

  it("reads the status again for a connector that was still connecting", async () => {
    let calls = 0;
    const cache = new McpStatusCache(async () => (++calls === 1 ? [] : [connector]) as never);
    expect(await mcpDecision("mcp__claude_ai_Gmail__search", {}, { own: "clots", status: cache, granted: new Set() })).toEqual({ ok: true });
    expect(calls).toBe(2);
  });
});

describe("a turn's wait for the account's connectors", () => {
  const server = (name: string, status: string, scope = "claudeai") => ({ name, status, scope }) as never;
  const clock = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms: number) => void (t += ms) };
  };

  it("waits until a connector is listed and none is still connecting", async () => {
    const steps = [[server("clots", "connected", "dynamic")], [server("clots", "connected", "dynamic"), server("claude.ai Docs", "pending")], [server("claude.ai Docs", "connected")]];
    let reads = 0;
    const status = await waitForConnectors(async () => steps[Math.min(reads++, steps.length - 1)]!, { appearMs: 3000, settleMs: 10_000, ...clock() });
    expect(reads).toBe(3);
    expect(status).toEqual([server("claude.ai Docs", "connected")]);
  });

  it("gives up after appearMs when the account has none, and after settleMs on one that never connects", async () => {
    const none = clock();
    await waitForConnectors(async () => [server("clots", "connected", "dynamic")], { appearMs: 1000, settleMs: 10_000, ...none });
    expect(none.now()).toBe(1000);
    const stuck = clock();
    await waitForConnectors(async () => [server("claude.ai Docs", "pending")], { appearMs: 1000, settleMs: 10_000, ...stuck });
    expect(stuck.now()).toBe(10_000);
  });

  it("waits only stuckMs for a connector that never connected last time, and the full time when another is connecting too", async () => {
    const stuck = new Set(["claude.ai Docs"]);
    const options = { appearMs: 1000, settleMs: 10_000, stuck, stuckMs: 3000 };
    const alone = clock();
    await waitForConnectors(async () => [server("claude.ai Docs", "pending"), server("claude.ai Gmail", "connected")], { ...options, ...alone });
    expect(alone.now()).toBe(3000);
    const another = clock();
    await waitForConnectors(async () => [server("claude.ai Docs", "pending"), server("claude.ai Gmail", another.now() < 5000 ? "pending" : "connected")], { ...options, ...another });
    expect(another.now()).toBe(5000);
    const back = clock();
    const status = await waitForConnectors(async () => [server("claude.ai Docs", back.now() < 2000 ? "pending" : "connected")], { ...options, ...back });
    expect(back.now()).toBe(2000);
    expect(status).toEqual([server("claude.ai Docs", "connected")]);
  });

  it("holds a turn's messages until released, then gives them in order", async () => {
    const queue = new InputQueue<string>(["first"], { held: true });
    queue.push("second");
    const got: string[] = [];
    const reading = (async () => {
      for await (const item of queue) got.push(item);
    })();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(got).toEqual([]);
    queue.release();
    queue.close();
    await reading;
    expect(got).toEqual(["first", "second"]);
  });
});
