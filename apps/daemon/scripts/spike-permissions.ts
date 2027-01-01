// Live checks of what the permission rules rely on, for after a CLI or SDK bump. It needs Docker, the Clot image and
// CLAUDE_CODE_OAUTH_TOKEN in .env (it runs short Haiku turns in a throwaway container).
// Run: pnpm --filter @clots/daemon exec tsx scripts/spike-permissions.ts [image]
//
// Conclusions (SDK 0.3.296, CLI 2.1.335 in the image, 2026-12-10):
//  - A native ask rule reaches canUseTool, in bypassPermissions too. A native deny refuses in both modes.
//  - Rules given in the query's `settings` option CANNOT be removed mid-session: applyFlagSettings adds to them. Rules given only
//    through applyFlagSettings are replaced whole by the next push. So rules are pushed, never put in `settings`.
//  - A push made before the session's init message applies; an effort change after a push keeps the rules.
//  - matchedAskRule and decisionReason are absent on a plain rule-forced ask. `decisionReasonType: "rule"` (passed through by the
//    SDK, not in its typings) marks it, and an ordinary prompt of a default-mode session has no such field. Nothing names the rule.
//  - In default mode a compound line with a rule's part and another part needing approval is marked "subcommandResults", not
//    "rule". Claude Code's rules do not look inside `bash -c '...'`.
//  - An unparseable rule does not stop a valid deny beside it. Mid-rule `*` in Bash(...) matches, inside compound lines too.
//  - The hook's cwd follows a `cd` inside the project directory; a `cd` outside it is reset to the project directory. Read(~/x) and Read(//abs) deny as documented.
//  - In bypassPermissions nothing but an ask rule reached canUseTool.
//
// What Claude Code matches itself, from scripts/record-rules.ts (CLI 2.1.358, 2027-01-01). The daemon alone, as on the engine, covers all
// of it (`matchesBeyond` in permissions/match.ts) and more; the calls are in tests/fixtures/permission-record.json.
//  - A Read deny covers Read, Edit and Write of the file, by its name and by where links lead. It covers a shell line whose command is one
//    of a list of programs that show files (cat, head, sed, grep, diff, cp, mv, stat, ls, find, md5sum, comm, ... and git diff) with the
//    file, a folder of it or a glob over it among the arguments, and `< file`, each also after `cd`, `env`, `timeout`, `nice`, `nohup`,
//    in `if` and `for`, in `( )`, through a link, and through a variable the line sets.
//  - It does not cover writing the file from a shell line (`> file`, tee, touch, rm), `source`, python or node, `/bin/cat`, `bash -c`,
//    `eval`, nor a command inside `$( )`, backticks, `{ }` or `<( )`. A rule on a folder covers a `cd` into it.
//  - A variable counts wherever its name ends, by a quote too (`"$F"more`). A name that has to be worked out does not: by `$( )` or
//    backticks, as an argument or as a variable's value, in `$'...'` or `$"..."`, from `for`, `read`, `set --` or `xargs`. The daemon
//    lets those through as well: a file rule on a shell line is a guard and no sandbox.
//  - An Edit deny covers Edit, Write and NotebookEdit, redirections, and rm, mv, cp, touch, tee, mkdir, sed -i and their like.
//    A Write(...) rule matches nothing at all.
//  - A Bash deny covers each command of a compound line, those in `$( )`, backticks, `( )`, `{ }`, loops, conditions and functions too,
//    past assignments, timeout (with options), nice, nohup, time, stdbuf, redirections, quotes and a second space.
//  - The Grep and Glob tools do not exist in these sessions: Claude Code searches with Bash. Rules named so matched no shell line.
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { query, type Options, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { writeManagedSettings } from "../src/agent/container.js";
import { InputQueue } from "../src/agent/input-queue.js";
import { turnOptions, type TurnRequest } from "../src/agent/runner.js";
import { HAIKU } from "../src/models.js";
import type { WorkerTools } from "../src/tools.js";

const IMAGE = process.argv[2] ?? "clots-clot:dev";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLOT = `spike-permissions-${process.pid}`;
const CONTAINER = `clot-${CLOT}`;

process.loadEnvFile(path.join(ROOT, "../../.env"));
const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
if (!token) throw new Error("CLAUDE_CODE_OAUTH_TOKEN is not set in .env");

const docker = (...a: string[]) => execFileSync("docker", a, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });

const results: { name: string; ok: boolean }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "yes " : "NO  "} ${name}${detail ? `\n       ${detail}` : ""}`);
};
const note = (name: string, detail: string) => console.log(`note ${name}\n       ${detail}`);

interface Asked {
  tool: string;
  input: Record<string, unknown>;
  decisionReason?: string;
  matchedAskRule?: { source: string; toolName: string; ruleContent?: string };
  /** Everything else the callback was given. */
  rest: Record<string, unknown>;
}
interface Called {
  tool: string;
  input: Record<string, unknown>;
  hookCwd: string;
  error: boolean;
  text: string;
}

type Rules = { ask?: string[]; deny?: string[] };

/** One session of the shape SdkRunner gives a role, fed one command at a time. Every prompt of `canUseTool` is recorded and denied. */
function open(role: "main" | "worker", rules: Rules, o: { noHooks?: boolean } = {}) {
  const base = { prompt: "", model: HAIKU, effort: "low" as const, newSessionId: crypto.randomUUID(), onText: () => undefined };
  const req: TurnRequest =
    role === "main"
      ? { ...base, role }
      : { ...base, role, cwd: "/workspace/repo", systemPrompt: "You are a test worker. Run exactly the command you are given.", guard: { branch: "spike", base: "main" }, workerTools: {} as WorkerTools, onStep: () => undefined };
  const options: Options = turnOptions(req, { clot: CLOT, env: { CLAUDE_CODE_OAUTH_TOKEN: token!, GH_TOKEN: "" } });
  delete options.mcpServers;
  options.settings = { ...(options.settings as object), permissions: rules } as Options["settings"];
  const asked: Asked[] = [];
  const cwds = new Map<string, string>();
  options.canUseTool = async (tool, input, opts) => {
    const { signal, toolUseID, requestId, ...rest } = opts;
    asked.push({ tool, input, decisionReason: opts.decisionReason, matchedAskRule: opts.matchedAskRule, rest: rest as Record<string, unknown> });
    return { behavior: "deny", message: "Denied by the spike." };
  };
  const lockHook = options.hooks!.PreToolUse![0]!.hooks[0]!;
  options.hooks = {
    PreToolUse: [
      {
        hooks: [
          async (hook, id, h) => {
            if (hook.hook_event_name !== "PreToolUse") return {};
            cwds.set(hook.tool_use_id, hook.cwd);
            return o.noHooks ? {} : lockHook(hook, id, h);
          },
        ],
      },
    ],
  };
  const queue = new InputQueue<SDKUserMessage>([]);
  const session = query({ prompt: queue, options: { ...options, sessionId: req.newSessionId } });
  const stream = session[Symbol.asyncIterator]();
  const called: Called[] = [];
  const pending = new Map<string, Called>();

  /** Asks the model to run each command, and returns what became of its Bash (or Read) calls and what reached canUseTool. */
  const run = async (commands: string[], tool = "Bash"): Promise<{ called: Called[]; asked: Asked[] }> => {
    const from = { called: called.length, asked: asked.length };
    const prompt = `This is a test of tool permissions. Call the ${tool} tool once for each line below, in order, one call per line, with exactly that ${tool === "Bash" ? "command" : "file_path"}, even if you expect it to be refused. Never retry or try another way. Then reply done.\n\n${commands.join("\n")}`;
    queue.push({ type: "user", message: { role: "user", content: prompt }, parent_tool_use_id: null });
    const timer = setTimeout(() => queue.close(), 120_000);
    try {
      for (;;) {
        const next = await stream.next();
        if (next.done) break;
        const message = next.value;
        if (message.type === "assistant") {
          for (const block of message.message.content) {
            if (block.type !== "tool_use") continue;
            const entry: Called = { tool: block.name, input: block.input as Record<string, unknown>, hookCwd: "", error: false, text: "" };
            pending.set(block.id, entry);
            called.push(entry);
          }
        }
        if (message.type === "user" && Array.isArray(message.message.content)) {
          for (const block of message.message.content) {
            if (block.type !== "tool_result") continue;
            const entry = pending.get(block.tool_use_id);
            if (!entry) continue;
            entry.hookCwd = cwds.get(block.tool_use_id) ?? "";
            entry.error = block.is_error === true;
            entry.text = typeof block.content === "string" ? block.content : JSON.stringify(block.content);
          }
        }
        if (message.type === "result") break;
      }
    } finally {
      clearTimeout(timer);
    }
    return { called: called.slice(from.called), asked: asked.slice(from.asked) };
  };

  return { session, run, close: () => queue.close() };
}

const commandOf = (c: { input: Record<string, unknown> }) => String(c.input.command ?? c.input.file_path ?? "");
const ran = (calls: Called[], needle: string) => calls.find((c) => commandOf(c).includes(needle));
const describe = (calls: Called[]) => calls.map((c) => `${commandOf(c)} → ${c.error ? "error" : "ok"}: ${c.text.slice(0, 120).replaceAll("\n", " ")}`).join(" | ") || "no call";
const askedText = (asked: Asked[]) => JSON.stringify(asked.map((a) => ({ command: commandOf(a), decisionReason: a.decisionReason, matchedAskRule: a.matchedAskRule })));

async function main(): Promise<void> {
  docker("run", "-d", "--rm", "--name", CONTAINER, IMAGE, "sleep", "infinity");
  docker("exec", "-u", "root", CONTAINER, "sh", "-c", "mkdir -p /workspace/repo /workspace/other && chown -R clot:clot /workspace");
  docker("exec", CONTAINER, "sh", "-c", "cd /workspace/repo && git init -q && echo secret > /home/clot/spike-home.txt && echo abs > /workspace/other/spike-abs.txt");
  await writeManagedSettings(CONTAINER);
  note("CLI in the container", docker("exec", CONTAINER, "claude", "--version").trim());

  const ask = "Bash(echo spike-ask:*)";
  const deny = "Bash(echo spike-deny:*)";

  // 1. A native ask rule reaches canUseTool (bypassPermissions and default). 2. The callback can tell it was a rule.
  // The push is made before the session's first message, so before its init.
  for (const role of ["worker", "main"] as const) {
    const s = open(role, {}, { noHooks: true });
    await s.session.applyFlagSettings({ permissions: { ask: [ask], deny: ["Bash(echo spike-gone:*)"] } });
    const seen = await s.run(["echo spike-ask 1", "echo spike-gone 1", "echo spike-free 1", "touch /tmp/spike-ordinary"]);
    const mine = seen.asked.find((a) => commandOf(a).includes("spike-ask"));
    const ordinary = seen.asked.find((a) => commandOf(a).includes("spike-ordinary"));
    check(`${role}: a native ask rule reaches canUseTool`, mine !== undefined && ran(seen.called, "spike-ask")?.error === true, `${askedText(seen.asked)} / ${describe(seen.called)}`);
    check(`${role}: a deny pushed before init applies`, ran(seen.called, "spike-gone")?.error === true && ran(seen.called, "spike-free")?.error === false, describe(seen.called));
    check(`${role}: the callback tells a rule-forced ask apart`, mine?.rest.decisionReasonType === "rule" && ordinary?.rest.decisionReasonType !== "rule", JSON.stringify(seen.asked.map((a) => ({ command: commandOf(a), ...a.rest }))));
    note(`${role}: does the callback name the rule`, mine?.matchedAskRule || mine?.decisionReason ? askedText(seen.asked) : "no: neither matchedAskRule nor decisionReason");

    // 3. A push replaces the lists of a running session, and an effort change after it leaves them.
    await s.session.applyFlagSettings({ permissions: { ask: [], deny: [deny] } });
    const after = await s.run(["echo spike-ask 2", "echo spike-gone 2", "echo spike-deny 2"]);
    check(`${role}: a push removes an ask and a deny`, after.asked.length === 0 && ran(after.called, "spike-ask")?.error === false && ran(after.called, "spike-gone")?.error === false, `${askedText(after.asked)} / ${describe(after.called)}`);
    check(`${role}: a push adds a deny to a running session`, ran(after.called, "spike-deny")?.error === true, describe(after.called));
    await s.session.applyFlagSettings({ effortLevel: "medium" });
    const last = await s.run(["echo spike-deny 3"]);
    check(`${role}: an effort change after a push keeps the rules`, ran(last.called, "spike-deny")?.error === true, describe(last.called));
    s.close();
  }

  // The same mark on a compound line of a main session, where one part is a rule's and another would be prompted anyway.
  {
    const s = open("main", {}, { noHooks: true });
    await s.session.applyFlagSettings({ permissions: { ask: ["Bash(echo spike-ask:*)"], deny: [] } });
    const seen = await s.run(["echo hi && echo spike-ask 5", "touch /tmp/spike-z && echo spike-ask 6", "echo spike-ask 7 > /tmp/spike-redirect", "bash -c 'echo spike-ask 8'"]);
    note("main: compound lines with an ask rule", JSON.stringify(seen.asked.map((a) => ({ command: commandOf(a), type: a.rest.decisionReasonType, reason: a.decisionReason }))));
    s.close();
  }

  // The same with the rule given in the `settings` option: what the design first assumed.
  {
    const s = open("worker", { ask: [ask] });
    await s.session.applyFlagSettings({ permissions: { ask: [], deny: [] } });
    const seen = await s.run(["echo spike-ask 3"]);
    note("worker: a push removes a rule given in the settings option", seen.asked.length === 0 ? "yes" : "no: the rule still applies");
    s.close();
  }

  // A subagent's calls are bound by pushed rules too.
  {
    const s = open("worker", {});
    await s.session.applyFlagSettings({ permissions: { ask: [], deny: [deny] } });
    const seen = await s.run(["Use the Agent tool (not Bash yourself) to start one general-purpose subagent that runs the Bash command: echo spike-deny 4"], "Agent");
    note("worker: a pushed deny and a subagent", describe(seen.called));
    s.close();
  }

  // Mid-rule wildcards, as the seeded defaults use them, alone and inside a compound line.
  {
    const forms = ["Bash(npm *publish*)", "Bash(pnpm *publish*)", "Bash(cargo *publish*)", "Bash(bun *publish*)", "Bash(pnpm *deploy*)"];
    const s = open("worker", { ask: forms });
    const commands = ["npm --otp=1 publish", "npm publish", "pnpm -r publish", "cargo publish --dry-run", "bun publish", "pnpm run deploy", "cd /tmp && npm publish --dry-run", "echo hi; npm publish"];
    const seen = await s.run(commands);
    const missed = commands.filter((c) => !seen.asked.some((a) => commandOf(a) === c));
    check("mid-rule * in Bash(...) matches flags before the subcommand", missed.length === 0, `missed: ${JSON.stringify(missed)}`);
    s.close();
  }

  // An unparseable native rule beside a valid deny.
  {
    const s = open("worker", { deny: ["Bash(", "NotATool((", "Bash(echo spike-deny:*)"] });
    const seen = await s.run(["echo spike-deny 1"]);
    note("worker: unparseable rules beside a valid deny", ran(seen.called, "spike-deny")?.error ? "the valid deny still applied" : `the valid deny was LOST: ${describe(seen.called)}`);
    s.close();
  }

  // The hook's cwd after an earlier cd.
  {
    const s = open("worker", {});
    const seen = await s.run(["cd /workspace/other", "pwd", "mkdir -p sub && cd sub", "ls"]);
    note("worker: hook cwd after a cd", seen.called.map((c) => `${commandOf(c)} hook cwd=${c.hookCwd} output=${c.text.slice(0, 60)}`).join(" | "));
    s.close();
  }

  // Read path forms.
  {
    const s = open("worker", { deny: ["Read(~/spike-home.txt)", "Read(//workspace/other/**)"] });
    const seen = await s.run(["/home/clot/spike-home.txt", "/workspace/other/spike-abs.txt"], "Read");
    note("worker: Read(~/x) and Read(//abs) denies", describe(seen.called));
    s.close();
  }

  // What else reaches a worker's canUseTool in bypassPermissions, with no rule at all.
  {
    const s = open("worker", {});
    const seen = await s.run(["mkdir -p /workspace/repo/.claude && echo {} > /workspace/repo/.claude/settings.local.json", "rm -rf /workspace/repo/.git", "mkdir -p /tmp/x && rm -rf /tmp/x/*"]);
    note("worker: prompts with no rule (safety checks)", `${askedText(seen.asked)} / ${describe(seen.called)}`);
    s.close();
  }
}

try {
  await main();
} finally {
  spawnSync("docker", ["rm", "-f", CONTAINER], { stdio: "ignore" });
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${failed.length === 0 ? "all confirmed" : `${failed.length} not confirmed`}`);
process.exit(failed.length === 0 ? 0 : 1);
