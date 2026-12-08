// Live check of what the shared sign-in rests on, for after a CLI bump (the Clot image installs an unpinned CLI):
// the sign-in's output against tests/fixtures/claude-login, how a refused renewal reads, and that a session holding a
// copy with no refresh token works and picks up a replaced one. It needs Docker, the Clot image and the internet, and no
// account: throwaway containers, made-up tokens, and a fake API inside a container with no network.
// Run: pnpm exec tsx apps/daemon/scripts/spike-claude-login.ts [image]
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { attemptDirOf, extractLoginUrl, type LoginProcess } from "../src/agent/claude-login.js";
import { RENEW_SCRIPT, spawnLogin, WRITE_COPY_SCRIPT } from "../src/agent/login-container.js";

const IMAGE = process.argv[2] ?? "clots-clot:dev";
// A name of this run's own, so that nothing else is ever removed. Not "clot-…", which is what the Clots' containers are called.
const CONTAINER = `spike-claude-login-${process.pid}-${Date.now()}`;
const fixture = (name: string) => readFileSync(new URL(`../tests/fixtures/claude-login/${name}`, import.meta.url), "utf8");
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` ${detail}`}`);
};

/** Collects a login's output until `until` matches or the process ends. */
function collect(p: LoginProcess, until: RegExp, ms: number): Promise<{ text: string; exit?: number | null }> {
  return new Promise((resolve) => {
    let text = "";
    let done = false;
    const finish = (exit?: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ text, ...(exit === undefined ? {} : { exit }) });
    };
    const timer = setTimeout(() => finish(), ms);
    p.stdout.on("data", (d: Buffer) => {
      text += d.toString();
      if (until.test(text)) finish();
    });
    p.onExit((code) => finish(code));
  });
}

async function attempt(code: string, id: string): Promise<{ text: string; exit?: number | null }> {
  const p = spawnLogin(CONTAINER, attemptDirOf(id));
  const first = await collect(p, /> $/, 20_000);
  check(`[${id}] the prompt has a claude.ai sign-in URL`, /^https:\/\/claude\.ai\/oauth\/authorize\?/.test(extractLoginUrl(first.text) ?? ""), JSON.stringify(first.text));
  check(`[${id}] the prompt reads like the fixture`, first.text.replace(/https:\/\/\S+/, "URL") === fixture("url-prompt.txt").replace(/https:\/\/\S+/, "URL"), JSON.stringify(first.text));
  p.stdin.write(`${code}\n`);
  const after = await collect(p, /(accepted|full code)/, 20_000);
  p.kill();
  return after;
}

/** In a container with no network: a fake Messages API that takes the tokens ending in B and C, around one running session. */
const SESSION_CHECK = `
const fs = require("fs"), http = require("http"), { spawn, spawnSync } = require("child_process");
const copy = (token) => spawnSync("node", ["-e", process.argv[1], "/home/clot"], { input: JSON.stringify({ login: { credentials: { accessToken: token, expiresAt: Date.now() + 3600000, scopes: ["user:inference", "user:profile"] } } }) });
const accepted = new Set(["spike-B", "spike-C"]), calls = [];
http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    if (!req.url.startsWith("/v1/messages") || req.url.includes("count_tokens")) { res.writeHead(404); return res.end("{}"); }
    const token = String(req.headers.authorization).replace("Bearer ", "");
    calls.push(token);
    if (!accepted.has(token)) { res.writeHead(401, { "content-type": "application/json" }); return res.end('{"type":"error","error":{"type":"authentication_error","message":"expired"}}'); }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type, data) => res.write("event: " + type + "\\ndata: " + JSON.stringify({ type, ...data }) + "\\n\\n");
    send("message_start", { message: { id: "m", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    send("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } });
    send("content_block_stop", { index: 0 });
    send("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } });
    send("message_stop", {});
    res.end();
  });
}).listen(9999, async () => {
  const env = { ...process.env, ANTHROPIC_BASE_URL: "http://127.0.0.1:9999", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
  copy("spike-B");
  const status = JSON.parse(spawnSync("claude", ["auth", "status", "--json"], { env, encoding: "utf8" }).stdout);
  const p = spawn("claude", ["-p", "--model", "haiku", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"], { env, stdio: ["pipe", "pipe", "ignore"] });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  const results = () => (out.match(/"type":"result"/g) || []).length;
  const answered = () => (out.match(/"result":"ok"/g) || []).length;
  const ask = async (n) => {
    p.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }) + "\\n");
    for (let i = 0; i < 600 && results() < n; i++) await new Promise((r) => setTimeout(r, 100));
  };
  await ask(1);
  accepted.delete("spike-B");
  copy("spike-C");
  await ask(2);
  p.kill();
  console.log(JSON.stringify({ loggedIn: status.loggedIn, answered: answered(), calls }));
  process.exit(0);
});`;

docker("run", "-d", "--name", CONTAINER, IMAGE, "sleep", "infinity");
try {
  const rejected = await attempt("abcdefghijklmnop#qrstuvwxyz012345", "rejected");
  check("a wrong code gets the rejection line", rejected.text.trim() === fixture("code-rejected.txt").trim(), JSON.stringify(rejected.text));
  const whole = await attempt("nohash", "nohash");
  check("a code with no # gets the re-prompt line", whole.text.trim() === fixture("code-format-error.txt").trim(), JSON.stringify(whole.text));

  docker("exec", CONTAINER, "sh", "-c", `mkdir -p /home/clot/.claude && echo '{"claudeAiOauth":{"accessToken":"spike","refreshToken":"spike-made-up","scopes":["user:inference","user:profile"]}}' > /home/clot/.claude/.credentials.json`);
  const word = docker("exec", CONTAINER, "node", "-e", RENEW_SCRIPT, "/home/clot", JSON.stringify(["claude"]));
  check("a made-up refresh token is read as rejected", word === "rejected", word);

  const session = JSON.parse(docker("run", "--rm", "--network", "none", IMAGE, "node", "-e", SESSION_CHECK, WRITE_COPY_SCRIPT)) as { loggedIn: boolean; answered: number; calls: string[] };
  check("a copy with no refresh token counts as signed in", session.loggedIn === true, JSON.stringify(session));
  check("a running session picks up a replaced copy", session.answered === 2 && session.calls.join() === "spike-B,spike-C", JSON.stringify(session));
} finally {
  try { docker("rm", "-f", CONTAINER); } catch { /* gone */ }
}
console.log(failures === 0 ? "all checks passed" : `${failures} check(s) failed: update tests/fixtures/claude-login, the rejection list in src/agent/claude-login.ts or src/agent/login-container.ts`);
process.exit(failures === 0 ? 0 : 1);
