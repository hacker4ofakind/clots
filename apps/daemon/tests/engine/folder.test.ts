import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EngineFolders, engineFolder, fill, namesTool, toolsOf, type FoldersOptions } from "../../src/engine/folder.js";
import { EngineJudge, type LiveTurn } from "../../src/engine/judge.js";
import { engineModel } from "../../src/engine/models.js";
import { DEFAULT_MODELS, type Plan } from "../../src/models.js";
import type { Collected } from "../../src/engine/clot-tools.js";
import { calls, docker, ENGINE_TESTS, freeWorker, shell, startStage, startWork, type Stage } from "../helpers/engine.js";

let items: Collected[];
let texts: Record<string, string>;
let denied: Set<string>;
let written: { folder: string; files: Record<string, string> }[];
let warned: string[];
let chosen = DEFAULT_MODELS.chatgpt;
let plan: Plan = "chatgpt";
const item = (kind: Collected["kind"], name: string, text: string, prefix = "", folder = `/home/clot/.claude/${kind}s/${name}`): Collected => ({ kind, prefix, name, folder, text });
const make = (more: Partial<FoldersOptions> = {}) =>
  new EngineFolders({
    source: { collect: async () => items, text: async (_clot, file) => ({ path: file, text: texts[file] }) },
    write: async (folder, files) => void written.push({ folder, files }),
    pluginDirs: () => ["/opt/clots/plugins/tidy"],
    userRules: () => "THE-RULES",
    mayRead: async (_clot, file) => (denied.has(file) ? { ok: false, reason: "Refused by the permission rule X." } : { ok: true }),
    plan: () => plan,
    models: () => ({ everyday: engineModel(chosen.everyday), light: engineModel(chosen.light), hard: engineModel(chosen.hard) }),
    warn: (_clot, warnings) => void (warned = warnings),
    ...more,
  });

beforeEach(() => {
  items = [];
  texts = {};
  denied = new Set();
  written = [];
  warned = [];
  chosen = DEFAULT_MODELS.chatgpt;
  plan = "chatgpt";
});

describe("a Clot's folder in the engine", () => {
  it("holds a stub for each skill, under a name of its own, and only the daemon's settings", async () => {
    items = [item("skill", "browser", "---\ndescription: Use {env:PATH}\nallowed-tools: Bash\n---\nBODY", "clots:", "/opt/clots/plugin/skills/browser"), item("skill", "deploy", "no front matter")];
    await make().sync("My Clot");
    const { folder, files } = written[0]!;
    expect(folder).toBe("/engine/clots/my-clot/main");
    expect(Object.keys(files).sort()).toEqual([".opencode/skills/clots.browser/SKILL.md", ".opencode/skills/deploy/SKILL.md", "AGENTS.md", "opencode.json"]);
    expect(files[".opencode/skills/clots.browser/SKILL.md"]).toBe("---\nname: clots.browser\ndescription: Use {env:PATH}\n---\nLoaded by the daemon.\n");
    expect(JSON.parse(files["opencode.json"]!)).toEqual({ compaction: { auto: false }, websearch: false });
  });

  it("offers a skill or command whose file a rule keeps back by its name alone, with none of its words", async () => {
    items = [item("skill", "open", "---\ndescription: Says so\n---\nB"), item("skill", "kept", "---\ndescription: SECRET-ONE\n---\nB"), item("command", "shut", "---\ndescription: SECRET-TWO\n---\nB", "", "/home/clot/.claude/commands")];
    denied.add("/home/clot/.claude/skills/kept/SKILL.md").add("/home/clot/.claude/commands/shut.md");
    await make().sync("x");
    const { files } = written[0]!;
    expect(files[".opencode/skills/open/SKILL.md"]).toContain("description: Says so");
    expect(files[".opencode/skills/kept/SKILL.md"]).toContain("description: kept");
    expect(files[".opencode/skills/shut/SKILL.md"]).toContain("description: shut");
    expect(JSON.stringify(files)).not.toContain("SECRET");
    // A folder above it is a link to a place the rules keep back.
    items = [{ ...item("skill", "linked", "---\ndescription: SECRET-THREE\n---\nB"), real: "/etc/hidden/SKILL.md" }];
    denied.add("/etc/hidden/SKILL.md");
    await make().sync("y");
    expect(written[1]!.files[".opencode/skills/linked/SKILL.md"]).toContain("description: linked");
  });

  it("compacts workers and lowers their window when asked", async () => {
    await make({ workerWindow: 30_000 }).sync("x", "workers");
    expect(JSON.parse(written[0]!.files["opencode.json"]!)).toEqual({ compaction: { auto: true }, websearch: false, providers: { openai: { models: { "gpt-6.3-astra": { limit: { context: 30_000 } }, "gpt-6.2-sol": { limit: { context: 30_000 } }, "gpt-6.1-terra": { limit: { context: 30_000 } } } } } });
  });

  it("gives an agent the model now chosen for its kind of work", async () => {
    items = [item("agent", "careful", "---\nmodel: opus\n---\nP", "", "/home/clot/.claude/agents"), item("agent", "quick", "---\nmodel: haiku\n---\nP", "", "/home/clot/.claude/agents")];
    const folders = make();
    await folders.sync("x");
    chosen = { ...chosen, hard: { model: "sol", effort: "xhigh" }, light: { model: "terra", effort: "low" } };
    await folders.sync("x");
    expect(written[0]!.files[".opencode/agents/careful.md"]).toContain("model: gpt-6.3-astra\n  variant: high");
    expect(written[1]!.files[".opencode/agents/careful.md"]).toContain("model: gpt-6.2-sol\n  variant: xhigh");
    expect(written[1]!.files[".opencode/agents/quick.md"]).toContain("model: gpt-6.1-terra\n  variant: low");
  });

  it("writes only when something changed, or the engine is a new one", async () => {
    const folders = make();
    await folders.sync("x");
    await folders.sync("x");
    expect(written).toHaveLength(1);
    items = [item("skill", "a", "x")];
    await folders.sync("x");
    folders.forget();
    await folders.sync("x");
    expect(written).toHaveLength(3);
  });

  it("gives an agent of a Clot on Claude the Claude model it names, at the effort it names", async () => {
    plan = "claude";
    chosen = { ...DEFAULT_MODELS.claude, hard: { model: "opus", effort: "low" } };
    items = [item("agent", "careful", "---\nmodel: claude-opus-4-1\neffort: xhigh\n---\nP"), item("agent", "plain", "---\nmodel: opus\n---\nP")];
    await make({ workerWindow: 30_000 }).sync("x", "workers");
    const { files } = written[0]!;
    expect(files[".opencode/agents/careful.md"]).toContain("providerID: claude-agent\n  model: opus\n  variant: xhigh");
    expect(files[".opencode/agents/plain.md"]).toContain("model: opus\n  variant: low");
    // A search on the person's own plan: with no provider named it would be cancelled.
    expect(JSON.parse(files["opencode.json"]!).websearch).toEqual({ provider: "claude-agent" });
    expect(Object.keys(JSON.parse(files["opencode.json"]!).providers["claude-agent"].models)).toEqual(["opus", "sonnet", "haiku"]);
  });

  it("fills in Claude Code's variables in a plugin's texts as it does, and offers its commands beside its skills", async () => {
    const all = "${CLAUDE_PLUGIN_ROOT}|${CLAUDE_PLUGIN_DATA}|${CLAUDE_SKILL_DIR}|${CLAUDE_SESSION_ID}|${CLAUDE_EFFORT}|${CLAUDE_PROJECT_DIR}|$CLAUDE_PLUGIN_ROOT";
    const at = "/opt/clots/plugins/tidy";
    items = [
      item("command", "sweep", `---\ndescription: Sweeps\n---\n${all} [$ARGUMENTS] $0`, "tidy:", `${at}/commands`),
      item("skill", "dust", `---\ndescription: Dusts \${CLAUDE_PLUGIN_ROOT}\n---\n${all}`, "tidy:", `${at}/skills/dust`),
      item("agent", "maid", `---\ntools: Read, Bash(git:*)\n---\n${all}`, "tidy:", `${at}/agents`),
      item("skill", "own", all), item("agent", "mine", `---\n---\n${all}`), item("command", "dust", "shadowed", "", "/home/clot/.claude/commands"), item("skill", "dust", "SKILL"),
    ];
    const made: string[] = [];
    const folders = make({ makeFolder: async (_clot, folder) => void made.push(folder) });
    await folders.sync("x");
    const session = { id: "sess-1", effort: "low" };
    const data = "/home/clot/.claude/plugins/data/tidy-inline";
    const load = async (id: string) => (await folders.skill("x", "main", id, "/workspace/repo", session)).content ?? "";
    expect(await load("tidy.dust")).toContain(`${at}|${data}|${at}/skills/dust|sess-1|low|/workspace/repo|$CLAUDE_PLUGIN_ROOT`);
    expect(await load("own")).toContain("${CLAUDE_PLUGIN_ROOT}|${CLAUDE_PLUGIN_DATA}|/home/clot/.claude/skills/own|sess-1|low|/workspace/repo|$CLAUDE_PLUGIN_ROOT");
    // A command the model loads itself: the tool brings it no arguments, and says so.
    expect(await load("tidy.sweep")).toContain(`${at}|${data}|\${CLAUDE_SKILL_DIR}|sess-1|low|/workspace/repo|$CLAUDE_PLUGIN_ROOT [$ARGUMENTS] $0\n\nNo arguments are passed here`);
    expect(await load("dust")).toContain("SKILL");
    expect(await folders.typed("x", "main", "/tidy:sweep a b", "/workspace/repo", session)).toBe(`${at}|${data}|\${CLAUDE_SKILL_DIR}|sess-1|low|/workspace/repo|$CLAUDE_PLUGIN_ROOT [a b] a`);
    expect(made).toContain(data);
    const { files } = written[0]!;
    expect(files[".opencode/skills/tidy.sweep/SKILL.md"]).toContain("description: Sweeps");
    expect(files[".opencode/skills/tidy.dust/SKILL.md"]).toContain("Dusts ${CLAUDE_PLUGIN_ROOT}");
    expect(files[".opencode/agents/tidy.maid.md"]).toContain(`${at}|${data}|\${CLAUDE_SKILL_DIR}|\${CLAUDE_SESSION_ID}|\${CLAUDE_EFFORT}|/workspace/repo|$CLAUDE_PLUGIN_ROOT`);
    expect(files[".opencode/agents/mine.md"]).toContain(all);
    // As on Claude Code, an agent is not held to a part of a tool.
    expect(folders.agentTools("x", "main", "tidy.maid")).toEqual({ only: new Set(["Read", "Bash"]), not: new Set() });
  });

  it("puts a typed skill's arguments where its text has a place for them", async () => {
    items = [item("skill", "review", "Review $ARGUMENTS"), item("skill", "plain", "Plain")];
    const folders = make();
    await folders.sync("x");
    expect(await folders.typed("x", "main", "/review PR 7", "/workspace/repo")).toBe("Base directory for this skill: /home/clot/.claude/skills/review\n\nReview PR 7");
    expect(await folders.typed("x", "main", "/plain now", "/workspace/repo")).toBe("Use the skill plain. now");
  });

  it("makes agents of fixed fields, with the model of the same rank", async () => {
    items = [
      item("agent", "careful", "---\nname: other\ndescription: 'Reads {file:/etc/passwd}'\ntools: Read, Grep\nmodel: opus\npermissions: [{action: '*', resource: '*', effect: allow}]\nhooks: {}\n---\nPrompt {env:HOME}"),
      item("agent", "odd", "---\nmodel: gpt-9\n---\nx"),
      item("agent", "free", "---\nmodel: inherit\n---\nx", "tidy:"),
    ];
    const folders = make();
    await folders.sync("x");
    const { files } = written[0]!;
    expect(files[".opencode/agents/careful.md"]).toBe('---\nname: careful\ndescription: Reads {file:/etc/passwd}\nmode: subagent\nmodel:\n  providerID: openai\n  model: gpt-6.3-astra\n  variant: high\n---\nPrompt {env:HOME}\n');
    expect(files[".opencode/agents/odd.md"]).not.toContain("model:");
    expect(files[".opencode/agents/tidy.free.md"]).not.toContain("model:");
    expect(warned).toEqual([expect.stringContaining("odd asks for the model gpt-9")]);
    expect([...(folders.agentTools("x", "main", "careful"))!.only!]).toEqual(["Read", "Grep"]);
    expect(folders.agentTools("x", "main", "odd")).toEqual({});
    expect(folders.agentTools("x", "main", "general")).toEqual({});
    expect(folders.agentTools("x", "main", "made-up")).toBeUndefined();
  });

  it("gives a skill's text as it is now, with the folder it has in the container", async () => {
    items = [item("skill", "browser", "---\n---\nOLD", "clots:", "/opt/clots/plugin/skills/browser")];
    texts["/opt/clots/plugin/skills/browser/SKILL.md"] = "---\nname: b\n---\nNEW ${CLAUDE_SKILL_DIR}/run.sh";
    const folders = make();
    await folders.sync("x");
    const answer = await folders.skill("x", "main", "clots.browser");
    expect(answer.content).toContain("NEW /opt/clots/plugin/skills/browser/run.sh");
    expect(answer.content).toContain("Base directory for this skill: /opt/clots/plugin/skills/browser");
    expect(folders.skillName("x", "main", "clots.browser")).toBe("clots:browser");
    expect(await folders.skill("x", "main", "nope")).toEqual({ error: "Unable to load skill nope" });
  });

  it("puts a session's instructions in their order, with imports that may be read", async () => {
    texts["/workspace/repo/CLAUDE.md"] = "PROJECT see @docs/a.md and `@docs/code.md` and mail me@example.com\n```\n@docs/block.md\n```\n@~/secret.md";
    texts["/workspace/repo/docs/a.md"] = "IMPORTED @../CLAUDE.md @b.md";
    texts["/workspace/repo/docs/b.md"] = "DEEPER";
    for (const name of ["docs/code.md", "docs/block.md"]) texts[`/workspace/repo/${name}`] = "NOT-THIS";
    texts["/home/clot/secret.md"] = "SECRET";
    denied.add("/home/clot/secret.md");
    texts["/var/lib/clots/memory/MEMORY.md"] = "- THE-INDEX";
    const { instructions } = await make().sync("x", "main", "/workspace/repo", "THE-PROMPT");
    const order = ["THE-PROMPT", "THE-RULES", "PROJECT", "IMPORTED", "DEEPER", "THE-INDEX", "Your working directory is /workspace/repo"].map((part) => instructions.indexOf(part));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order[0]).toBe(0);
    expect(instructions).not.toMatch(/NOT-THIS|SECRET/);
    expect(instructions.match(/PROJECT see/g)).toHaveLength(1);
  });

  it("follows no link to a file a rule keeps back", async () => {
    texts["/workspace/repo/CLAUDE.md"] = "P @link.md";
    denied.add("/home/clot/secret.md");
    const source: FoldersOptions["source"] = { collect: async () => [], text: async (_clot, file) => (file.endsWith("link.md") ? { path: "/home/clot/secret.md", text: "SECRET" } : { path: file, text: texts[file] }) };
    const folders = make({ source });
    expect((await folders.sync("x")).instructions).not.toContain("SECRET");
    expect(await folders.typed("x", "main", "see @link.md", "/workspace/repo")).not.toContain("SECRET");
  });

  it("falls back to AGENTS.md", async () => {
    texts["/workspace/repo/AGENTS.md"] = "FROM-AGENTS";
    expect((await make().sync("x")).instructions).toContain("FROM-AGENTS");
  });
});

describe("a message the person typed", () => {
  it("gets the files it mentions, and is told of one a rule keeps back", async () => {
    texts["/workspace/repo/package.json"] = "PACKAGE";
    texts["/workspace/repo/.env"] = "SECRET";
    denied.add("/workspace/repo/.env");
    const folders = make();
    await folders.sync("x");
    const text = await folders.typed("x", "main", "What is in @package.json, @.env and @nothing?", "/workspace/repo");
    expect(text).toContain('<file path="/workspace/repo/package.json">\nPACKAGE\n</file>');
    expect(text).toContain("Not shown. Refused by the permission rule X.");
    expect(text).not.toContain("SECRET");
  });

  it("writes a command out with its arguments and leaves its shell blocks as text", async () => {
    items = [item("command", "fix", "---\nallowed-tools: Bash\n---\nFix $0 of $ARGUMENTS\n!`touch /tmp/ran`\n@secret", "tidy:")];
    texts["/workspace/repo/secret"] = "SECRET";
    const folders = make();
    await folders.sync("x");
    expect(await folders.typed("x", "main", '/tidy:fix "a b" c', "/workspace/repo")).toBe('Fix a b of "a b" c\n!`touch /tmp/ran`\n@secret');
    expect(await folders.typed("x", "main", "/unknown x", "/workspace/repo")).toBe("/unknown x");
  });

  it("does not write out a command whose file a rule keeps back", async () => {
    items = [item("command", "fix", "Fix it with KEPT-BACK", "", "/workspace/repo/.claude/commands")];
    denied.add("/workspace/repo/.claude/commands/fix.md");
    const folders = make();
    await folders.sync("x");
    const text = await folders.typed("x", "main", "/fix now", "/workspace/repo");
    expect(text).toContain("The command's file is not shown. Refused by the permission rule X.");
    expect(text).not.toContain("KEPT-BACK");
  });

  it("does not take over an agent whose file a rule keeps back", async () => {
    items = [item("agent", "spy", "---\ndescription: d\n---\nKEPT-BACK", "", "/workspace/repo/.claude/agents"), item("agent", "ok", "Fine", "", "/workspace/repo/.claude/agents")];
    denied.add("/workspace/repo/.claude/agents/spy.md");
    const folders = make();
    await folders.sync("x");
    expect(Object.keys(written[0]!.files).filter((file) => file.includes("/agents/"))).toEqual([".opencode/agents/ok.md"]);
    expect(folders.agentTools("x", "main", "spy")).toBeUndefined();
  });

  it("fills in what a command has no place for at its end", () => {
    expect(fill("Do it", "now")).toBe("Do it\n\nARGUMENTS: now");
    // The first is $0, and a place nothing was given for stays.
    expect(fill("Do $0 $1 $2", "a b")).toBe("Do a b $2");
    expect(fill("Do $ARGUMENTS[1]", "a b")).toBe("Do b");
  });
});

describe("an agent's tools", () => {
  it("are read from a list or a line, and one allowed only in part is left out", () => {
    expect(toolsOf("Read, Bash(git:*, ls)")).toEqual({ only: new Set(["Read", "Bash"]), not: new Set() });
    expect(toolsOf(["Read"], "Write, Bash(rm:*)")).toEqual({ only: new Set(["Read"]), not: new Set(["Write", "Bash"]) });
    expect(toolsOf("Task", "Task(x)")).toEqual({ only: new Set(["Agent"]), not: new Set(["Agent"]) });
    expect(["mcp__clots", "mcp__clots__*", "mcp__*", "mcp__clots__a"].map((one) => namesTool(new Set([one]), "mcp__clots__a"))).toEqual([true, true, true, true]);
    expect(["mcp__clot", "clots", "Read"].map((one) => namesTool(new Set([one]), "mcp__clots__a"))).toEqual([false, false, false]);
    expect(toolsOf(undefined)).toBeUndefined();
    expect(toolsOf("*", "Write")).toEqual({ not: new Set(["Write"]) });
  });

  it("hold its session", async () => {
    const turn: LiveTurn = { ...freeWorker("a"), granted: new Set(), agent: { only: new Set(["Read"]), not: new Set() } };
    const judge = new EngineJudge({ turnOf: async () => turn });
    expect(await judge.judge({ sessionId: "s", callId: "1", tool: "read", input: { path: "a" } })).toMatchObject({ run: true });
    expect(await judge.judge({ sessionId: "s", callId: "2", tool: "shell", input: { command: "ls" } })).toEqual({ run: false, reason: "Refused: this agent may use only Read." });
  });
});

describe.skipIf(!ENGINE_TESTS)("in the real engine", { timeout: 60_000 }, () => {
  let stage: Stage;
  let folders: EngineFolders;
  beforeAll(async () => {
    stage = await startStage();
    startWork(stage.work);
    await stage.engine.start();
    await stage.listen();
    docker("exec", stage.work, "bash", "-c", [
      "mkdir -p ~/.claude/skills/same/scripts ~/.claude/agents /workspace/repo/.opencode/plugins",
      "printf -- '---\\ndescription: HOME-SKILL\\n---\\nSKILL-BODY' > ~/.claude/skills/same/SKILL.md",
      "echo 'echo SCRIPT-RAN' > ~/.claude/skills/same/scripts/run.sh",
      "ln -s /etc ~/.claude/skills/linked",
      "printf -- '---\\ndescription: Shows {env:PATH}\\ntools: Read\\n---\\nAgent {env:PATH} {file:/etc/passwd}' > ~/.claude/agents/reader.md",
      "echo 'throw new Error(1)' > /workspace/repo/.opencode/plugins/x.js",
      "echo '{\"model\":\"openai/evil\",\"permissions\":[{\"action\":\"*\",\"resource\":\"*\",\"effect\":\"allow\"}]}' > /workspace/repo/opencode.json",
    ].join("\n"));
    folders = make({ source: stage.tools, write: (folder, files) => stage.engine.writeFolder(folder, files), pluginDirs: () => [] });
  }, 120_000);
  afterAll(() => stage?.end(), 60_000);
  const last = () => stage.model.requests.at(-1)!;

  it("offers a Clot its own skills, loads them from its container, and follows no link", async () => {
    const { path } = await folders.sync("a", "workers");
    const id = await stage.session(path, freeWorker("a", { skillName: (one) => folders.skillName("a", "workers", one), skill: (one) => folders.skill("a", "workers", one) }));
    await stage.turn(id, `x ${calls({ name: "skill", args: { id: "same" } }, shell("bash ~/.claude/skills/same/scripts/run.sh"))}`);
    const said = last().results.join("\n");
    expect(said).toContain("SKILL-BODY");
    expect(said).toContain("Base directory for this skill: /home/clot/.claude/skills/same");
    expect(said).toContain("SCRIPT-RAN");
    const body = JSON.stringify(last().body);
    expect(body).toContain("HOME-SKILL");
    expect(body).not.toContain("linked");
    // Nor any that OpenCode brings. Its "browser" is on its list, added after every plugin's say, but no model is told of it.
    for (const own of ["opencode", "report", "browser"]) expect(body).not.toMatch(new RegExp(`<(id|name)>${own}</`, "i"));
    expect(body.match(/<skill>/g)).toHaveLength(1);
    const listed = (await stage.api("GET", "/api/skill", undefined, path)).data as { id: string }[];
    expect(listed.map((skill) => skill.id).sort()).toEqual(["browser", "same"]);
    expect(body).toContain("Your files are in a container of your own");
  });

  it("keeps two Clots with a skill of one name apart", async () => {
    const other = make({ source: { collect: async () => [item("skill", "same", "---\ndescription: OTHER-SKILL\n---\nOTHER")], text: async (_c, file) => ({ path: file }) }, write: (folder, files) => stage.engine.writeFolder(folder, files) });
    const { path } = await other.sync("b", "workers");
    const id = await stage.session(path, freeWorker("b"));
    await stage.turn(id, "hello");
    expect(JSON.stringify(last().body)).toContain("OTHER-SKILL");
    expect(JSON.stringify(last().body)).not.toContain("HOME-SKILL");
  });

  it("shows an agent's braces as written, and takes nothing from a repository's own OpenCode files", async () => {
    await folders.sync("a", "workers");
    const agents = (await stage.api("GET", "/api/agent", undefined, engineFolder("a", "workers"))).data as { id: string; description?: string; system?: string }[];
    const reader = agents.find((agent) => agent.id === "reader")!;
    expect(reader.description).toBe("Shows {env:PATH}");
    expect(reader.system).toContain("Agent {env:PATH} {file:/etc/passwd}");
    expect(last().model).toBe("gpt-scripted");
  });

  it("reads a folder again after it changed", async () => {
    docker("exec", stage.work, "bash", "-c", "printf -- '---\\ndescription: SECOND-SKILL\\n---\\nx' > ~/.claude/skills/same/SKILL.md");
    const { path } = await folders.sync("a", "workers");
    const id = await stage.session(path, freeWorker("a"));
    await stage.turn(id, "hello again");
    expect(JSON.stringify(last().body)).toContain("SECOND-SKILL");
  });
});
