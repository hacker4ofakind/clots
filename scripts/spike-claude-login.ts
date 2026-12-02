// Live check of the Claude CLI's sign-in output against tests/fixtures/claude-login, for after a CLI bump
// (the Clot image installs an unpinned CLI). It needs Docker and the Clot image, and no account: it starts a
// throwaway container, reads the sign-in prompt, and sends two wrong codes. Run: pnpm exec tsx scripts/spike-claude-login.ts [image]
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { attemptDirOf, extractLoginUrl, type LoginProcess } from "../src/agent/claude-login.js";
import { authStatus, spawnLogin } from "../src/agent/container.js";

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

docker("run", "-d", "--name", CONTAINER, IMAGE, "sleep", "infinity");
try {
  const status = await authStatus(CONTAINER);
  check("a fresh container is signed out", status.loggedIn === false, JSON.stringify(status));

  const rejected = await attempt("abcdefghijklmnop#qrstuvwxyz012345", "rejected");
  check("a wrong code gets the rejection line", rejected.text.trim() === fixture("code-rejected.txt").trim(), JSON.stringify(rejected.text));
  const whole = await attempt("nohash", "nohash");
  check("a code with no # gets the re-prompt line", whole.text.trim() === fixture("code-format-error.txt").trim(), JSON.stringify(whole.text));
} finally {
  try { docker("rm", "-f", CONTAINER); } catch { /* gone */ }
}
console.log(failures === 0 ? "all checks passed" : `${failures} check(s) failed: update tests/fixtures/claude-login and the rejection list in src/agent/claude-login.ts`);
process.exit(failures === 0 ? 0 : 1);
