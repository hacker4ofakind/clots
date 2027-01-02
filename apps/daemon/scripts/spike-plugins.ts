// A check of what the importer relies on, for after a bump of Claude Code: the fetch container's flags with the plugin CLI, which needs
// Docker, the Clot image and the network, and no account. With --save it writes the CLI's outputs to tests/fixtures/plugins/.
// Run: pnpm exec tsx apps/daemon/scripts/spike-plugins.ts [--save] [image]
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const SAVE = args.includes("--save");
const IMAGE = args.find((a) => !a.startsWith("--")) ?? "clots-clot:dev";
const FIXTURES = fileURLToPath(new URL("../tests/fixtures/plugins", import.meta.url));
const FETCHER = `spike-fetch-${process.pid}`;

const docker = (...a: string[]) => execFileSync("docker", a, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });

const results: boolean[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "pass" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
};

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
} finally {
  spawnSync("docker", ["rm", "-f", FETCHER], { stdio: "ignore" });
}

process.exit(results.every(Boolean) ? 0 : 1);
