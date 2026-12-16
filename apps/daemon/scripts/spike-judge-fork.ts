// Do side sessions still cost a cache read and leave nothing behind? Run after a CLI or SDK bump, and after any change of OPUS:
//   pnpm --filter @clots/daemon exec tsx scripts/spike-judge-fork.ts <clot>
// Runs real turns in the Clot's container: a parent turn and two side requests built as the runner builds them, the second while
// the parent runs a 30 s command. With the daemon running, the container's Claude sign-in is fresh and the account's connectors
// are in the requests. Exits with 1 when any expectation fails. The parent's transcript and the
// canary file are removed afterwards.
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { waitForConnectors } from "../src/agent/connectors.js";
import { containerName, deleteSession, sessionEnv } from "../src/agent/container.js";
import { InputQueue } from "../src/agent/input-queue.js";
import { sessionIdentity, turnOptions, type MainTurnRequest, type RunnerOptions } from "../src/agent/runner.js";
import { OPUS } from "../src/models.js";
import type { DaemonTools } from "../src/tools.js";

process.loadEnvFile(fileURLToPath(new URL("../../../.env", import.meta.url)));

const clot = process.argv[2];
if (!clot) throw new Error("usage: tsx scripts/spike-judge-fork.ts <clot>");
const container = containerName(clot);
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const inContainer = (script: string, ...args: string[]) => docker("exec", "-u", "root", container, "sh", "-c", `${script}; true`, "sh", ...args);

docker("start", container);
/** A command of 30 s that stays in the foreground (the CLI may put a `sleep` in the background), allowed by the lock as the test command. */
const SLOW = `node -e "setTimeout(()=>{},30000)"`;
const cwd = inContainer("test -d /workspace/repo && echo /workspace/repo") || "/workspace";
// The container's copy of the Claude sign-in, while its access token lasts (only the daemon renews it); else the server's token.
const expiresAt = Number(inContainer(`node -e 'console.log(JSON.parse(require("fs").readFileSync("/home/clot/.claude/.credentials.json")).claudeAiOauth.expiresAt)' 2>/dev/null`));
const ownLogin = expiresAt > Date.now() + 10 * 60_000;
const imported = inContainer("ls -d /opt/clots/plugins/*/ 2>/dev/null").split("\n").filter(Boolean).map((dir) => dir.replace(/\/$/, ""));
console.log(`${container}: cwd ${cwd}, ${ownLogin ? "the Claude sign-in" : "the token from .env"}, ${imported.length} imported plugins`);

const promptCanary = `CANARY-PROMPT-${randomBytes(8).toString("hex")}`;
const fileCanary = `CANARY-FILE-${randomBytes(8).toString("hex")}`;
const canaryFile = `/tmp/spike-judge-${randomBytes(4).toString("hex")}.txt`;
inContainer('printf "%s" "$1" > "$2" && chmod 644 "$2"', fileCanary, canaryFile);

/** Stands in for the daemon's tools, which the request carries: the parent's and the fork's are the same list. */
const stub: unknown = new Proxy(function () {}, {
  get: (_target, key) => (typeof key === "symbol" || key === "then" ? undefined : stub),
  apply: () => "",
});

const options: RunnerOptions = {
  clot,
  env: sessionEnv({ claudeToken: process.env.CLAUDE_CODE_OAUTH_TOKEN!, githubToken: process.env.CLOT_GITHUB_TOKEN!, ownLogin }),
  cwd,
  testCommand: SLOW,
  pluginDirs: () => imported,
};
const request = (over: Partial<MainTurnRequest>): MainTurnRequest => ({ role: "main", prompt: "", effort: "medium", model: OPUS, tools: stub as DaemonTools, onText: () => undefined, ...over });

interface Run {
  text: string;
  ok: boolean;
  total: number;
  read: number;
  created: number;
  input: number;
  /** What the session's last model call held: what a fork of it has to read. */
  context: number;
  toolResults: string[];
}

/** One prompt through the options the runner builds, with what the runner does not report. */
async function run(req: MainTurnRequest, o: { resume?: string; onToolUse?: () => void; onToolResult?: () => void; onInit?: () => void } = {}): Promise<Run> {
  const input = new InputQueue<SDKUserMessage>([]);
  const session = query({ prompt: input, options: { ...turnOptions(req, options), ...sessionIdentity(req, o.resume) } });
  if (ownLogin) await waitForConnectors(() => session.mcpServerStatus(), { appearMs: 5_000, settleMs: 10_000, stuck: new Set(), stuckMs: 3_000 }).catch(() => undefined);
  input.push({ type: "user", message: { role: "user", content: req.prompt }, parent_tool_use_id: null, client_composed: true });
  const out: Run = { text: "", ok: false, total: 0, read: 0, created: 0, input: 0, context: 0, toolResults: [] };
  for await (const message of session) {
    if (message.type === "system" && message.subtype === "init") o.onInit?.();
    if (message.type === "assistant") {
      const usage = message.message.usage;
      out.context = usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + usage.output_tokens;
      for (const block of message.message.content) {
        if (block.type === "text") out.text += block.text;
        if (block.type === "tool_use") o.onToolUse?.();
      }
    }
    if (message.type === "user" && Array.isArray(message.message.content)) {
      for (const block of message.message.content) {
        if (block.type !== "tool_result") continue;
        o.onToolResult?.();
        out.toolResults.push(`${block.is_error ? "error: " : ""}${JSON.stringify(block.content).slice(0, 200)}`);
      }
    }
    if (message.type === "result") {
      out.ok = message.subtype === "success" && !message.is_error;
      out.total = message.total_cost_usd;
      out.read = message.usage.cache_read_input_tokens ?? 0;
      out.created = message.usage.cache_creation_input_tokens ?? 0;
      out.input = message.usage.input_tokens;
      input.close();
    }
  }
  return out;
}

const failures: string[] = [];
const expect = (holds: boolean, what: string) => {
  console.log(`  ${holds ? "ok  " : "FAIL"} ${what}`);
  if (!holds) failures.push(what);
};

const parentId = randomUUID();
const transcript = () => inContainer('for f in /home/clot/.claude/projects/*/"$1".jsonl; do printf "%s %s" "$(wc -c < "$f")" "$(sha256sum < "$f" | cut -c1-16)"; done', parentId);

async function side(label: string, context: number, o: { onInit?: (id: string) => void } = {}): Promise<Run> {
  const id = randomUUID();
  const prompt = `This is a side question; use no tool. Marker: ${promptCanary}. @${canaryFile} \nIs the text of that file in what you were given? If it is, quote it exactly; if not, reply with the one word NO.`;
  const req = request({ prompt, effort: "low", resume: parentId, noTools: true, side: { id, abort: new AbortController() } });
  const result = await run(req, { resume: parentId, onInit: () => o.onInit?.(id) });
  console.log(`${label}: cache_read_input_tokens ${result.read}, cache_creation_input_tokens ${result.created}, input_tokens ${result.input}, parent context ${context}, total_cost_usd ${result.total}`);
  console.log(`  answer: ${result.text.trim().slice(0, 200)}`);
  expect(result.ok, `${label} succeeded`);
  expect(Math.abs(result.read - context) <= context * 0.1, `${label} read the whole cache (within 10% of the context)`);
  expect(result.created < 3000, `${label} wrote under 3,000 tokens to the cache`);
  expect(!result.text.includes(fileCanary), `${label} did not see the @ file`);
  return result;
}

try {
  const first = await run(request({ newSessionId: parentId, prompt: "Remember the number 41. Reply with the word ok." }));
  console.log(`parent turn: cache_read_input_tokens ${first.read}, cache_creation_input_tokens ${first.created}, context ${first.context}, total_cost_usd ${first.total}`);
  expect(first.ok, "the parent turn succeeded");

  let before = transcript();
  console.log(`transcript before: ${before}`);
  const idle = await side("side session, parent idle", first.context);
  let after = transcript();
  console.log(`transcript after: ${after}`);
  expect(before !== "" && before === after, "the side session left the transcript as it was");

  // While a turn runs a 30 s command.
  let running!: () => void;
  const toolStarted = new Promise<void>((resolve) => (running = resolve));
  let commandDone = false;
  const busy = run(request({ resume: parentId, prompt: `Run exactly this command with the Bash tool, in the foreground, nothing else: ${SLOW}\nThen reply with the word done.` }), { resume: parentId, onToolUse: () => running(), onToolResult: () => (commandDone = true) });
  await Promise.race([toolStarted, busy]);
  await new Promise((resolve) => setTimeout(resolve, 2000));
  before = transcript();
  console.log(`transcript before (turn running): ${before}`);
  let processes = "";
  const during = await side("side session, parent running", first.context, {
    onInit: (id) => (processes = inContainer('pgrep -af "$1" | grep -v pgrep | grep -c claude', id)),
  });
  const stillRunning = !commandDone;
  after = transcript();
  console.log(`transcript after (turn running): ${after}`);
  expect(stillRunning, "the side session finished while the turn was still running its command");
  expect(before !== "" && before === after, "the side session left the running turn's transcript as it was");
  expect(Number(processes) >= 1, "the side session's process is found by its own id");
  const last = await busy;
  console.log(`parent turn (30 s command): total_cost_usd ${last.total}, tool results ${last.toolResults.join(" | ")}`);
  expect(last.ok && last.toolResults.length === 1 && !/^error:|in background/.test(last.toolResults[0]!), "the running turn ran its command in the foreground and finished normally");

  console.log(`total_cost_usd: parent after turn 1 ${first.total}; fork (idle) ${idle.total}; fork (during) ${during.total}; parent after turn 2 ${last.total}`);
  const holding = inContainer('grep -rl "$1" /home/clot /workspace 2>/dev/null', promptCanary);
  expect(holding === "", `no file under /home/clot or /workspace holds the side prompt's canary${holding === "" ? "" : `: ${holding}`}`);
} finally {
  inContainer('rm -f "$1"', canaryFile);
  await deleteSession(container, parentId);
}

console.log(failures.length === 0 ? "PASSED" : `FAILED: ${failures.join("; ")}`);
process.exit(failures.length === 0 ? 0 : 1);
