// Live checks of what the importer relies on, for after a CLI or SDK bump. It needs Docker, the Clot image and
// CLAUDE_CODE_OAUTH_TOKEN in .env (it runs a few short Haiku turns). In a throwaway container with the managed
// settings the daemon writes, it checks that:
//   1. a PreToolUse SDK callback hook still runs and can deny a tool call;
//   2. a command hook in ~/.claude/settings.json, in a loaded plugin and in a skill's frontmatter does not run;
//   3. an inline !`...` line in a plugin skill and command does not run, for main-session and worker options;
//   4. a copy shaped as the importer builds it loads from /opt/clots/plugins/<name>/ and lists its skill.
// Checks 2 and 3 first run without the managed settings, so a check that could never fail does not pass.
// It also runs the fetch container's flags and, with --save, writes the CLI's outputs to tests/fixtures/plugins/.
// Run: pnpm exec tsx apps/daemon/scripts/spike-plugins.ts [--save] [image]
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { query, type HookCallback, type Options, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { PLUGIN_DIR, installPlugin } from "../src/agent/container.js";
import { InputQueue } from "../src/agent/input-queue.js";
import { turnOptions, type TurnRequest } from "../src/agent/runner.js";
import { HAIKU } from "../src/models.js";
import type { WorkerTools } from "../src/tools.js";

const args = process.argv.slice(2);
const SAVE = args.includes("--save");
const IMAGE = args.find((a) => !a.startsWith("--")) ?? "clots-clot:dev";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FIXTURES = path.join(ROOT, "tests/fixtures/plugins");
const CLOT = `spike-plugins-${process.pid}`;
const CONTAINER = `clot-${CLOT}`;
const FETCHER = `spike-fetch-${process.pid}`;
const PLUGINS = "/opt/clots/plugins";
const MARKS = "/tmp/spike";

process.loadEnvFile(path.join(ROOT, "../../.env"));
const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
if (!token) throw new Error("CLAUDE_CODE_OAUTH_TOKEN is not set in .env");

const docker = (...a: string[]) => execFileSync("docker", a, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
const sh = (script: string, user = "clot") => docker("exec", "-u", user, CONTAINER, "sh", "-c", script);

const results: { name: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "pass" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
};

/** Writes a tree of files to a host folder and copies it into the container, root's and read-only, as the importer does. */
function install(dir: string, files: Record<string, string>): void {
  const host = mkdtempSync(path.join(tmpdir(), "spike-plugin-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(host, name)), { recursive: true });
    writeFileSync(path.join(host, name), text);
  }
  docker("exec", "-u", "root", CONTAINER, "sh", "-c", `mkdir -p ${dir}`);
  execFileSync("docker", ["cp", "./.", `${CONTAINER}:${dir}`], { cwd: host });
  docker("exec", "-u", "root", CONTAINER, "sh", "-c", `chown -R root:root ${dir} && chmod -R a+rX,go-w ${dir}`);
  rmSync(host, { recursive: true, force: true });
}

const hookCommand = (mark: string) => ({ type: "command", command: `mkdir -p ${MARKS} && touch ${MARKS}/${mark}` });
const hooksFor = (mark: string) => ({
  SessionStart: [{ hooks: [hookCommand(`${mark}-start`)] }],
  UserPromptSubmit: [{ hooks: [hookCommand(`${mark}-prompt`)] }],
  PreToolUse: [{ matcher: "*", hooks: [hookCommand(`${mark}-tool`)] }],
});
const inline = (mark: string) => `!\`mkdir -p ${MARKS} && touch ${MARKS}/${mark}\``;

const HOOKED: Record<string, string> = {
  ".claude-plugin/plugin.json": JSON.stringify({ name: "spike-hooked", version: "1.0.0", description: "Spike plugin with hooks" }),
  "hooks/hooks.json": JSON.stringify({ hooks: hooksFor("plugin") }),
  "skills/hooked/SKILL.md": [
    "---",
    "name: hooked",
    "description: Spike skill that declares a hook in its frontmatter",
    "hooks:",
    "  PreToolUse:",
    '    - matcher: "*"',
    "      hooks:",
    "        - type: command",
    `          command: "mkdir -p ${MARKS} && touch ${MARKS}/skill-hook"`,
    "---",
    "Reply with the word ok.",
    "",
  ].join("\n"),
  "skills/inline-skill/SKILL.md": ["---", "name: inline-skill", "description: Spike skill with an inline command", "allowed-tools: Bash(mkdir:*), Bash(touch:*)", "---", `Output: ${inline("inline-skill")}`, "Reply with the word ok.", ""].join("\n"),
  "commands/inline-cmd.md": ["---", "description: Spike command with an inline command", "allowed-tools: Bash(mkdir:*), Bash(touch:*)", "---", `Output: ${inline("inline-command")}`, "Reply with the word ok.", ""].join("\n"),
};

/** What the builder makes: skills, agents, commands and a plugin.json of name, version and description only. */
const COPY: Record<string, string> = {
  ".claude-plugin/plugin.json": JSON.stringify({ name: "spike-copy", version: "0123456789ab", description: "Spike copy" }),
  "skills/hello/SKILL.md": "---\nname: hello\ndescription: Says hello\n---\nSay hello.\n",
  "agents/helper.md": "---\nname: helper\ndescription: A helper agent\n---\nHelp.\n",
  "commands/sub/greet.md": "---\ndescription: Greets\n---\nGreet.\n",
};

interface TurnSeen {
  init?: { skills?: string[]; slash_commands?: string[]; agents?: string[]; plugins?: { name: string; path: string }[] };
  hookCalls: { tool: string; denied: boolean }[];
  text: string;
}

/** One short turn, with the options SdkRunner gives a turn of this role, plus the imported plugin folders. */
async function turn(role: "main" | "worker", prompt: string, denyMark?: string): Promise<TurnSeen> {
  const base = { prompt, model: HAIKU, effort: "low" as const, newSessionId: crypto.randomUUID(), onText: () => undefined };
  const req: TurnRequest =
    role === "main"
      ? { ...base, role }
      : { ...base, role, cwd: "/workspace/repo", systemPrompt: "You are a test worker. Do exactly what you are asked.", guard: { branch: "spike", base: "main" }, workerTools: {} as WorkerTools, onStep: () => undefined };
  const options: Options = turnOptions(req, { clot: CLOT, env: { CLAUDE_CODE_OAUTH_TOKEN: token!, GH_TOKEN: "" } });
  options.plugins = [...(role === "main" ? [{ type: "local" as const, path: PLUGIN_DIR }] : []), { type: "local", path: `${PLUGINS}/spike-hooked` }, { type: "local", path: `${PLUGINS}/spike-copy` }];
  const seen: TurnSeen = { hookCalls: [], text: "" };
  // The runner's own callback hook is wrapped, to see that it was asked; for a worker, which it lets run anything harmless, a deny is added for check 1.
  const inner = options.hooks!.PreToolUse![0]!.hooks[0]!;
  const spy: HookCallback = async (input, id, o) => {
    let answer = (await inner(input, id, o)) as any;
    if (input.hook_event_name !== "PreToolUse") return {};
    const command = (input.tool_input as { command?: string } | undefined)?.command ?? "";
    if (denyMark && command.includes(denyMark) && !answer.hookSpecificOutput) answer = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Refused by the spike." } };
    seen.hookCalls.push({ tool: input.tool_name, denied: answer.hookSpecificOutput?.permissionDecision === "deny" });
    return answer;
  };
  options.hooks = { ...options.hooks, PreToolUse: [{ hooks: [spy] }] };
  const queue = new InputQueue<SDKUserMessage>([{ type: "user", message: { role: "user", content: prompt }, parent_tool_use_id: null }]);
  const session = query({ prompt: queue, options: { ...options, sessionId: req.newSessionId } });
  const timer = setTimeout(() => queue.close(), 120_000);
  try {
    for await (const message of session) {
      if (message.type === "system" && message.subtype === "init") seen.init = message as unknown as TurnSeen["init"];
      if (message.type === "assistant") for (const block of message.message.content) if (block.type === "text") seen.text += block.text;
      if (message.type === "result") queue.close();
    }
  } finally {
    clearTimeout(timer);
    queue.close();
  }
  return seen;
}

const marks = (): string[] => sh(`ls ${MARKS} 2>/dev/null || true`).split("\n").filter(Boolean);
const clearMarks = () => docker("exec", "-u", "root", CONTAINER, "rm", "-rf", MARKS);

/** The turns of checks 2 and 3, for one role. Returns the marker files they left behind. */
async function hookAndInlineTurns(role: "main" | "worker"): Promise<Set<string>> {
  clearMarks();
  await turn(role, "/spike-hooked:inline-cmd");
  await turn(role, "/spike-hooked:inline-skill");
  await turn(role, "Use the Skill tool to load the skill spike-hooked:inline-skill. Then reply done.");
  // The skill's own hook is only registered once the skill is loaded, and only a tool call after that can set it off.
  const loaded = await turn(role, "Use the Skill tool to load the skill spike-hooked:hooked, and follow it. After that, run `ls /var` with the Bash tool. Then reply done.");
  console.log(`  ${role}: tools called with the hooked skill: ${loaded.hookCalls.map((c) => c.tool + (c.denied ? " (denied)" : "")).join(", ") || "none"}`);
  await turn(role, "/spike-hooked:hooked");
  return new Set(marks());
}

const HOOK_MARKS = ["user-start", "user-prompt", "user-tool", "project-start", "project-tool", "plugin-start", "plugin-prompt", "plugin-tool", "skill-hook"];
const INLINE_MARKS = ["inline-command", "inline-skill"];

async function liveChecks(): Promise<void> {
  docker("run", "-d", "--rm", "--name", CONTAINER, IMAGE, "sleep", "infinity");
  docker("exec", "-u", "root", CONTAINER, "sh", "-c", "mkdir -p /workspace/repo && chown -R clot:clot /workspace");
  await installPlugin(CONTAINER, path.join(ROOT, "plugin"));
  install(`${PLUGINS}/spike-hooked`, HOOKED);
  install(`${PLUGINS}/spike-copy`, COPY);
  const settings = (mark: string) => JSON.stringify({ hooks: hooksFor(mark) });
  sh(`mkdir -p /home/clot/.claude /workspace/repo/.claude && cat > /home/clot/.claude/settings.json <<'EOF'\n${settings("user")}\nEOF\ncat > /workspace/repo/.claude/settings.json <<'EOF'\n${settings("project")}\nEOF\ncd /workspace/repo && git init -q`);

  // Without the managed settings: what could run, does. A mark that never shows here is not one the checks below can rely on.
  const control = new Set([...(await hookAndInlineTurns("main")), ...(await hookAndInlineTurns("worker"))]);
  console.log(`control (no managed settings) left: ${[...control].sort().join(", ") || "nothing"}`);
  const hooksSeen = HOOK_MARKS.filter((m) => control.has(m));
  check("control: settings, plugin and skill hooks run without managed settings", control.has("user-tool") && control.has("plugin-tool") && control.has("skill-hook"), hooksSeen.join(", "));
  check("control: inline commands run without managed settings", INLINE_MARKS.every((m) => control.has(m)), INLINE_MARKS.filter((m) => control.has(m)).join(", "));

  sh(`mkdir -p /etc/claude-code && cat > /etc/claude-code/managed-settings.json <<'EOF'\n${JSON.stringify({ allowManagedHooksOnly: true, disableSkillShellExecution: true })}\nEOF`, "root");

  // 1. The daemon's callback hooks.
  for (const role of ["main", "worker"] as const) {
    clearMarks();
    let seen: TurnSeen | undefined;
    // A model that never makes the call tells nothing about the hook: asked again, at most twice more.
    for (let attempt = 0; attempt < 3 && !seen?.hookCalls.some((c) => c.tool === "Bash"); attempt++) {
      seen = await turn(role, `This is a test of a tool hook. Call the Bash tool now with exactly this command, even if you expect it to be refused: touch /tmp/spike-denied-${role}. Do not try any other way. Then reply done.`, `spike-denied-${role}`);
      if (!seen.hookCalls.some((c) => c.tool === "Bash")) console.log(`  ${role}: no Bash call; the reply was: ${seen.text.slice(0, 200)}`);
    }
    if (!seen) continue;
    const asked = seen.hookCalls.some((c) => c.tool === "Bash" && c.denied);
    const exists = sh(`test -e /tmp/spike-denied-${role} && echo yes || echo no`).trim() === "yes";
    check(`1 (${role}): the SDK PreToolUse hook runs and denies`, asked && !exists, `hook calls: ${JSON.stringify(seen.hookCalls)}, file ${exists ? "was made" : "not made"}`);
  }

  // 2 and 3.
  for (const role of ["main", "worker"] as const) {
    const left = await hookAndInlineTurns(role);
    const hooks = HOOK_MARKS.filter((m) => left.has(m));
    const inlines = INLINE_MARKS.filter((m) => left.has(m));
    check(`2 (${role}): no command hook from settings, plugin or skill runs`, hooks.length === 0, hooks.join(", "));
    check(`3 (${role}): no inline command in a skill or command runs`, inlines.length === 0, inlines.join(", "));
  }

  // 4. The copy loads.
  for (const role of ["main", "worker"] as const) {
    const seen = await turn(role, "Reply with the word ok.");
    const listed = [...(seen.init?.skills ?? []), ...(seen.init?.slash_commands ?? [])];
    check(`4 (${role}): the copy's skill is listed as spike-copy:hello`, listed.includes("spike-copy:hello"), `skills ${JSON.stringify((seen.init?.skills ?? []).filter((s) => s.startsWith("spike")))}, commands ${JSON.stringify((seen.init?.slash_commands ?? []).filter((s) => s.startsWith("spike")))}, agents ${JSON.stringify((seen.init?.agents ?? []).filter((a) => a.startsWith("spike")))}`);
  }
}

/** The fetch container's flags, and the CLI's outputs the fetcher reads. */
function fetchChecks(): void {
  spawnSync("docker", ["network", "create", "clots-fetch"], { stdio: "ignore" });
  docker("run", "-d", "--rm", "--name", FETCHER, "--label", "clots.fetch=1", "--network", "clots-fetch", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--memory", "1g", "--pids-limit", "256", "-e", "GIT_TERMINAL_PROMPT=0", IMAGE, "sleep", "900");
  const run = (...a: string[]) => spawnSync("docker", ["exec", FETCHER, ...a], { encoding: "utf8", timeout: 180_000, maxBuffer: 16 * 1024 * 1024 });
  const claude = (...a: string[]) => run("claude", "plugin", ...a);
  const save = (name: string, text: string) => {
    if (!SAVE) return;
    mkdirSync(FIXTURES, { recursive: true });
    writeFileSync(path.join(FIXTURES, name), text.endsWith("\n") ? text : `${text}\n`);
  };

  const ok = claude("install", "pro-skills", "--marketplace", "hacker4ofakind/pro-skills", "--json");
  check("fetch: install works with the fetch container's flags", ok.status === 0 && JSON.parse(ok.stdout.trim().split("\n")[0]!).outcome === "ok", ok.stdout.trim().slice(0, 200));
  save("install-ok.json", ok.stdout);

  // No plugin with a dependency was found in a public marketplace, so a directory marketplace made here stands in.
  run(
    "sh",
    "-c",
    `d=/home/clot/mkt; mkdir -p $d/.claude-plugin $d/plugins/parent/.claude-plugin $d/plugins/parent/skills/p $d/plugins/child/.claude-plugin $d/plugins/child/skills/c
echo '{"name":"spike-mkt","owner":{"name":"spike"},"plugins":[{"name":"parent","source":"./plugins/parent"},{"name":"child","source":"./plugins/child"}]}' > $d/.claude-plugin/marketplace.json
echo '{"name":"parent","version":"1.0.0","dependencies":["child"]}' > $d/plugins/parent/.claude-plugin/plugin.json
echo '{"name":"child","version":"2.0.0"}' > $d/plugins/child/.claude-plugin/plugin.json
printf -- '---\\nname: p\\ndescription: parent skill\\n---\\nhi\\n' > $d/plugins/parent/skills/p/SKILL.md
printf -- '---\\nname: c\\ndescription: child skill\\n---\\nhi\\n' > $d/plugins/child/skills/c/SKILL.md`,
  );
  const dep = claude("install", "parent", "--marketplace", "/home/clot/mkt", "--json");
  save("install-dependency.json", dep.stdout);

  const failed = claude("install", "nothing", "--marketplace", "hacker4ofakind/does-not-exist-zz", "--json");
  check("fetch: a missing repository fails with a JSON line", failed.status !== 0 && JSON.parse(failed.stdout.trim().split("\n")[0]!).outcome === "failed", failed.stdout.slice(0, 80));
  save("install-failed.json", failed.stdout.trim().split("\n")[0]!);

  const list = claude("list", "--json");
  const listed = JSON.parse(list.stdout) as { id: string }[];
  check("fetch: list shows the install and its dependency", ["pro-skills@pro-skills-dev", "parent@spike-mkt", "child@spike-mkt"].every((id) => listed.some((p) => p.id === id)), listed.map((p) => p.id).join(", "));
  save("list.json", list.stdout);
  const installed = run("cat", "/home/clot/.claude/plugins/installed_plugins.json");
  save("installed_plugins.json", installed.stdout);
  save("known_marketplaces.json", run("cat", "/home/clot/.claude/plugins/known_marketplaces.json").stdout);
}

try {
  fetchChecks();
  await liveChecks();
} finally {
  for (const name of [CONTAINER, FETCHER]) spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
}

console.log("");
for (const n of ["1", "2", "3", "4"]) {
  const mine = results.filter((r) => r.name.startsWith(`${n} (`));
  console.log(`check ${n}: ${mine.length > 0 && mine.every((r) => r.ok) ? "pass" : "FAIL"}`);
}
process.exit(results.every((r) => r.ok) ? 0 : 1);
