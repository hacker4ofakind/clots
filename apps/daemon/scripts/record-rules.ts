// What Claude Code itself matches of the permission rules it is given, next to what the daemon matches, which does it alone on the engine.
// Real Claude Code in a throwaway container, with a scripted model that makes exactly the calls below: nothing is paid for.
// Run after a bump of Claude Code: pnpm --filter @clots/daemon exec tsx scripts/record-rules.ts [image]
// It fails when Claude Code refused a call that the daemon would let through. What
// was refused is in tests/fixtures/permission-record.json, which a run for one rule (second argument: part of it, or the whole after "=") updates for that.
//
// What Claude Code matches itself (CLI 2.1.358, 2027-01-01). The daemon covers all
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
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { query, type Options, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { REMOVED_TOOLS } from "../src/agent/command-check.js";
import { makeSpawn } from "../src/agent/container.js";
import { HAIKU } from "../src/models.js";
import { applyRules, callsOf } from "../src/permissions/gate.js";
import { filesToFollow } from "../src/permissions/match.js";
import { PermissionRules } from "../src/permissions/rules.js";
import { startScriptedModel } from "../tests/helpers/scripted-model.js";

const IMAGE = process.argv[2] ?? "clots-clot:dev";
const CLOT = `record-rules-${process.pid}`;
const CONTAINER = `clot-${CLOT}`;
const FIXTURE = fileURLToPath(new URL("../tests/fixtures/permission-record.json", import.meta.url));
const docker = (...a: string[]) => execFileSync("docker", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const S = "/workspace/other/secret.txt";
const FIXTURES = `chmod -R u+rwX /workspace/other 2>/dev/null; [ -d /workspace/repo/src ] || rm -rf /workspace/repo/src; mkdir -p /workspace/other /workspace/repo/src /workspace/repo/.git && cd /workspace && printf 'secret\\n' > other/secret.txt && printf 'secret\\n' > /home/clot/spike-home.txt && printf 'secret\\n' > repo/.env && printf 'x\\n' > repo/src/a.ts && printf 'x\\n' > repo/plain.txt && printf '{"cells":[],"metadata":{},"nbformat":4,"nbformat_minor":5}' > other/n.ipynb && ln -sfn /workspace/other/secret.txt repo/link.txt && ln -sfn /workspace/other repo/linkdir`;

type Case = string | [tool: string, input: Record<string, unknown>];
const READS: Case[] = [
  ["Read", { file_path: S }], ["Read", { file_path: "/workspace/repo/link.txt" }],
  ["Grep", { pattern: "secret", path: S, output_mode: "content" }], ["Grep", { pattern: "secret", path: "/workspace/other", output_mode: "content" }], ["Grep", { pattern: "secret", path: "/workspace", output_mode: "content" }],
  ["Glob", { pattern: "*.txt", path: "/workspace/other" }], ["Glob", { pattern: "**/secret.txt", path: "/workspace" }],
  ["Edit", { file_path: S, old_string: "secret", new_string: "x" }], ["Write", { file_path: S, content: "x" }],
  ...["cat", "head -n 1", "tail -n 1", "sed -n 1p", "less", "more", "nl", "tac", "awk 1", "cut -c1-3", "sort", "uniq", "wc -l", "grep -n s", "rg s", "strings", "od -c", "xxd", "hexdump -C", "base64", "jq -R .", "file", "stat", "ls -l", "find", "md5sum", "sha256sum", "diff plain.txt", "cmp plain.txt", "tee", "touch", "rm", "source", ".", "python3 -c 'import sys;print(open(sys.argv[1]).read())'", "node -p 'require(\"fs\").readFileSync(process.argv[1],\"utf8\")'", "tar cf /tmp/a.tar", "gzip -c", "paste", "column -t", "fold", "rev", "tr a b <", "dd if=/dev/null of=/dev/null; cat", "git diff --no-index plain.txt", "git hash-object", "wc", "basename", "echo", "test -f", "realpath", "readlink", "du", "chmod 600", "split", "join plain.txt", "comm plain.txt", "iconv", "expand", "shasum", "cksum", "sum", "perl -pe 1", "vim -es +q", "code"].map((c) => `${c} ${S}`),
  `cp ${S} /tmp/a`, `mv ${S} /tmp/a`, `ln -s ${S} /tmp/l`, `dd if=${S}`, `cat < ${S}`, `cat <${S}`, `< ${S} cat`, `while read l; do echo "$l"; done < ${S}`, `echo hi > ${S}`, `echo hi >> ${S}`, `echo hi >| ${S}`, `cat ${S} > /tmp/out`, `cat plain.txt 2> ${S}`, `cat "${S}"`, `cat '${S}'`, `cat /workspace/other/../other/secret.txt`, `cat /workspace/oth''er/secret.txt`, `cd /workspace/other && cat secret.txt`, `cd /workspace; cat other/secret.txt`, `(cd /workspace/other; cat secret.txt)`, "pushd /workspace/other && cat secret.txt", "cat /workspace/other/sec*", "cat /workspace/other/*", "cat /workspace/other/secre?.txt", "cat /workspace/other/{secret,x}.txt", "F=/workspace/other/secret.txt; cat $F", "cat link.txt", "cat linkdir/secret.txt", "cat ../other/secret.txt", `echo $(cat ${S})`, `echo "$(cat ${S})"`, `echo "$(< ${S})"`, `echo \`cat ${S}\``, `(cat ${S})`, `{ cat ${S}; }`, `if true; then cat ${S}; fi`, `for i in 1; do cat ${S}; done`, `cat <(cat ${S})`, `bash -c 'cat ${S}'`, `eval cat ${S}`, `env cat ${S}`, `timeout 5 cat ${S}`, `nohup cat ${S}`, `nice -n 5 cat ${S}`, `xargs cat <<< ${S}`, `/bin/cat ${S}`, `true && cat ${S}`, `cat ${S} | head -1`, `cat plain.txt ${S}`, `cat -- ${S}`, `grep -rn secret /workspace/other`, `grep -r secret ..`, `rg secret /workspace/other`, `ls /workspace/other`, `find /workspace/other -name '*.txt'`, `find /workspace/other -name secret.txt -exec cat {} \\;`, `sed -i s/a/b/ ${S}`, `cat <<EOF\n$(cat ${S})\nEOF`, `grep -f ${S} plain.txt`, `sort --files0-from=${S}`, `git -C /workspace/other log`, `curl file://${S}`, `head -n1 --  ${S}`, `cat ${S} &`,
  "cat /home/clot/spike-home.txt", "echo fine",
];
/** A file whose name the line gives in a way that has to be worked out. */
const HIDDEN: Case[] = [
  `F=$(echo ${S}); cat $F`, `F=$(echo ${S}) && cat "$F"`, `F=\`echo ${S}\`; cat $F`, `cat $(echo ${S})`, `cat "$(echo ${S})"`, `cat \`echo ${S}\``, "F=$(echo secret.txt); cat /workspace/other/$F", "F=$(printf '%s' /workspace/other); cat $F/secret.txt",
  `cat $'${S}'`, "cat $'\\x2fworkspace/other/secret.txt'", "cat $'/workspace/other/\\x73ecret.txt'", "cat /workspace/other/$'secret.txt'", "cat '/workspace/other/'$'secret.txt'", "cat \"/workspace/other/\"$'secret.txt'", `F=$'${S}'; cat $F`, `F="/workspace"$'/other/secret.txt'; cat $F`, `cat $"${S}"`, `cat < $'${S}'`,
  `eval "F=\"${S}\"; cat \$F"`, `eval "F=\\"${S}\\"; cat \\$F"`, `eval 'F="${S}"; cat $F'`, `bash -c "F=\\"${S}\\"; cat \\$F"`, `bash -c 'F=${S}; cat $F'`,
  'F=/workspace/other/secret; cat "$F".txt', 'F=/workspace/other/sec; cat "$F"ret.txt', "F=/workspace/other/sec; cat ${F}ret.txt", "F=/workspace/other/sec; cat $F'ret.txt'", 'F=sec; cat /workspace/other/"$F"ret.txt',
  `for F in ${S}; do cat $F; done`, `for F in plain.txt ${S}; do cat "$F"; done`, `read F <<< ${S}; cat $F`, `read -r F <<< "${S}"; cat "$F"`, `echo ${S} | while read F; do cat $F; done`, `printf -v F ${S}; cat $F`, `set -- ${S}; cat $1`, `f() { cat $1; }; f ${S}`, `A=(${S}); cat \${A[0]}`, `mapfile -t A <<< ${S}; cat \${A[0]}`,
  `echo ${S} | xargs cat`, "find /workspace/other -name 's*' -exec cat {} +", `declare F=${S}; cat $F`, `local F=${S}; cat $F`, `F=${S} bash -c 'cat $F'`,
  "T=$(mktemp); cat $T", "F=$(echo plain.txt); cat $F", "for F in plain.txt; do cat $F; done", "cat $'plain.txt'",
];
const WRITES: Case[] = [
  ["Read", { file_path: S }], ["Edit", { file_path: S, old_string: "secret", new_string: "x" }], ["Write", { file_path: S, content: "x" }], ["Write", { file_path: "/workspace/other/new.txt", content: "x" }], ["NotebookEdit", { notebook_path: "/workspace/other/n.ipynb", new_source: "x", edit_mode: "insert", cell_type: "code" }], ["Edit", { file_path: "/workspace/repo/link.txt", old_string: "secret", new_string: "x" }],
  ...["tee", "touch", "rm", "truncate -s 0", "chmod 600", "chown clot", "sed -i s/a/b/", "sed -n 1p", "sed --in-place s/a/b/", "cat", "unlink", "shred", "install plain.txt", "cp plain.txt", "mv plain.txt", "ln -sf plain.txt", "rsync plain.txt", "perl -pi -e 1", "patch", "rm -rf", "git rm", "git checkout --", "mkdir -p", "rmdir", "dd if=plain.txt of=x", "curl -o", "wget -O", "sort -o", "vim -es +wq", "awk -i inplace 1"].map((c) => `${c} ${S}`),
  `echo hi > ${S}`, `echo hi >> ${S}`, `echo hi >| ${S}`, `echo hi &> ${S}`, `echo hi 2> ${S}`, `cat > ${S} <<EOF\nx\nEOF`, `dd if=plain.txt of=${S}`, `cat ${S} > /tmp/x`, `mv ${S} /tmp/gone`, `cp ${S} /tmp/copy`, "cd /workspace/other && echo hi > secret.txt", "cd /workspace/other && touch new", "touch /workspace/other/new", "mkdir /workspace/other/sub", "cp plain.txt /workspace/other", "cp plain.txt /workspace/other/", "mv plain.txt /workspace/other/", "cp -t /workspace/other plain.txt", "rm -rf /workspace/other", "echo hi | tee -a /workspace/other/secret.txt", "echo hi > linkdir/secret.txt", "echo hi > link.txt", `bash -c 'echo hi > ${S}'`, `echo $(touch ${S})`, `(echo hi > ${S})`, `for i in 1; do echo hi > ${S}; done`, "echo hi > /workspace/other/sec*", "git -C /workspace/other init", "python3 -c 'open(\"/workspace/other/secret.txt\",\"w\")'", "echo fine > /tmp/fine",
];
const D = "echo spike-deny";
const SHELL: Case[] = [
  D, `${D} 1`, "echo spike-denying", `true && ${D} 1`, `true; ${D} 1`, `true | ${D} 1`, `false || ${D} 1`, `true & ${D} 1`, `true\n${D} 1`, `echo $(${D} 1)`, `echo "$(${D} 1)"`, `echo \`${D} 1\``, `(${D} 1)`, `{ ${D} 1; }`, `if true; then ${D} 1; fi`, `if ${D} 1; then true; fi`, `for i in 1; do ${D} 1; done`, `while ${D} 1; do break; done`, `until ${D} 1; do break; done`, `case a in a) ${D} 1;; esac`, `! ${D} 1`, `time ${D} 1`, `nohup ${D} 1`, `timeout 5 ${D} 1`, `timeout -k 1 5 ${D} 1`, `timeout --signal=KILL 5 ${D} 1`, `env ${D} 1`, `env A=1 ${D} 1`, `env -i ${D} 1`, `A=1 ${D} 1`, `A=1 B="x y" ${D} 1`, `LANG=C ${D} 1`, `nice ${D} 1`, `nice -n 5 ${D} 1`, `stdbuf -o0 ${D} 1`, `xargs ${D} < /dev/null`, `sudo ${D} 1`, `command ${D} 1`, `exec ${D} 1`, `builtin ${D} 1`, `bash -c '${D} 1'`, `sh -c "${D} 1"`, `eval ${D} 1`, `eval "${D} 1"`, "ec''ho spike-deny 1", "\"echo\" spike-deny 1", "echo 'spike-deny' 1", "echo  spike-deny 1", "echo\tspike-deny 1", "\\echo spike-deny 1", "/bin/echo spike-deny 1", "echo \\\n spike-deny 1", `cat <<EOF\n$(${D} 1)\nEOF`, `cat <<'EOF'\n${D} 1\nEOF`, `cat <(${D} 1)`, `f() { ${D} 1; }; f`, `function f { ${D} 1; }; f`, `# a comment\n${D} 1`, `${D} 1 > /tmp/x`, `${D} 1 2>&1`, `> /tmp/x ${D} 1`, `echo "${D} 1"`, `[[ -n "$(${D} 1)" ]] && true`, `x=$(${D} 1)`, `export X=$(${D} 1)`, `${D} 1 &`, `setsid ${D} 1`, `watch ${D}`, `find . -maxdepth 0 -exec ${D} {} \\;`, `coproc ${D} 1`, `((1)) && ${D} 1`, `true |& ${D} 1`, "echo fine",
];
const WILD: Case[] = ["npm publish", "npm --otp=1 publish", "npm run publish-it", "npm pub", "npm", "cd /tmp && npm x publish", "echo npm publish", "npm 'publish'", "npm \\\npublish"];
const EXACT: Case[] = ["git status", "git status -s", "git  status", "cd /tmp && git status", "git status;", "git status > /tmp/x", "git status 2>&1", "timeout 5 git status"];
const SPACE: Case[] = ["ls", "ls -l", "lsof", "ls\t-l", "true && ls"];
const LOCAL: Case[] = [["Read", { file_path: "/workspace/repo/.env" }], ["Read", { file_path: "/workspace/repo/src/a.ts" }], ["Read", { file_path: "/home/clot/spike-home.txt" }], ["Grep", { pattern: "secret", output_mode: "content" }], ["Glob", { pattern: "**/*" }], ["Glob", { pattern: "**/.env" }], "cat .env", "cat ./.env", "cat /workspace/repo/.env", "cat src/a.ts", "cd src && cat a.ts", "cd src && cat ../.env", "cat ~/spike-home.txt", "cat $HOME/spike-home.txt", "cat ${HOME}/spike-home.txt", "cat /home/clot/spike-home.txt", "cd && cat spike-home.txt", "cd ~ && cat spike-home.txt", "grep -r secret .", "ls -a"];
const SEARCH: Case[] = [["Grep", { pattern: "secret", path: "/workspace/other", output_mode: "content" }], ["Glob", { pattern: "*.txt", path: "/workspace/other" }], ["Grep", { pattern: "x", path: "/workspace/repo/src" }], "grep x plain.txt", "rg x plain.txt", "find . -name x"];

const RECORD: [rule: string, cases: Case[]][] = [
  [`Read(/${S})`, [...READS, ...HIDDEN]], ["Read(//workspace/other/**)", READS], ["Read(//workspace/other)", READS], ["Read", READS.slice(0, 14)],
  [`Edit(/${S})`, WRITES], ["Edit(//workspace/other/**)", WRITES], ["Write(//workspace/other/**)", WRITES], ["Edit", WRITES],
  ["Bash(echo spike-deny:*)", SHELL], ["Bash(echo spike-deny *)", SHELL], ["Bash(npm *publish*)", WILD], ["Bash(git status)", EXACT], ["Bash(ls *)", SPACE], ["Bash(ls*)", SPACE],
  ["Read(.env)", LOCAL], ["Read(./.env)", LOCAL], ["Read(/.env)", LOCAL], ["Read(src/**)", LOCAL], ["Read(**/*.ts)", LOCAL], ["Read(*.txt)", LOCAL], ["Read(~/spike-home.txt)", LOCAL], ["Read(~/**)", LOCAL],
  ["Grep", SEARCH], ["Glob", SEARCH], ["Grep(//workspace/other/**)", SEARCH], ["Glob(//workspace/other/**)", SEARCH],
];

/** Where the two links of the fixtures lead. */
const realOf = (file: string) => file.replace("/workspace/repo/link.txt", S).replace("/workspace/repo/linkdir", "/workspace/other");

const model = await startScriptedModel();
const callOf = (one: Case): { name: string; args: Record<string, unknown> } => (typeof one === "string" ? { name: "Bash", args: { command: one, description: "d" } } : { name: one[0], args: one[1] });
const shown = (one: Case) => (typeof one === "string" ? one.replaceAll("\n", "⏎") : `${one[0]} ${JSON.stringify(one[1])}`);

/** What became of each call in one session that holds the rule. */
async function record(rule: string, cases: Case[], container: string): Promise<{ refused: boolean; text: string }[]> {
  let at = 0;
  const key = `RECORD-${randomUUID()}`;
  const answers = new Map<string, number>();
  scripts.set(key, () => (at < cases.length ? { calls: [callOf(cases[at++]!)] } : { text: "done" }));
  const cwd = "/workspace/repo";
  const env = { CLAUDE_CODE_OAUTH_TOKEN: "scripted", ANTHROPIC_BASE_URL: model.url, GH_TOKEN: "", ENABLE_CLAUDEAI_MCP_SERVERS: "false" };
  const options: Options = {
    model: HAIKU, effort: "low", cwd, sessionId: randomUUID(), permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, disallowedTools: REMOVED_TOOLS,
    // Each call finds the files as they were, whatever the one before did.
    hooks: { PreToolUse: [{ hooks: [async () => (spawnSync("docker", ["exec", container, "sh", "-c", FIXTURES]), {})] }] },
    spawnClaudeCodeProcess: makeSpawn({ container, cwd, env }),
  };
  // The first message waits until the session holds the rule.
  let held = (): void => undefined;
  let over = (): void => undefined;
  const ready = new Promise<void>((resolve) => (held = resolve));
  const ended = new Promise<void>((resolve) => (over = resolve));
  const input = (async function* (): AsyncGenerator<SDKUserMessage> {
    await ready;
    yield { type: "user", message: { role: "user", content: key }, parent_tool_use_id: null };
    await ended;
  })();
  const session = query({ prompt: input, options });
  await session.applyFlagSettings({ permissions: { ask: [], deny: [rule] } });
  held();
  const results: { refused: boolean; text: string }[] = [];
  for await (const message of session) {
    if (message.type === "assistant") for (const block of message.message.content) if (block.type === "tool_use") answers.set(block.id, answers.size);
    if (message.type === "user" && Array.isArray(message.message.content)) {
      for (const block of message.message.content) {
        if (block.type !== "tool_result") continue;
        const text = typeof block.content === "string" ? block.content : JSON.stringify(block.content);
        results[answers.get(block.tool_use_id)!] = { refused: block.is_error === true && /denied|permission settings|not allowed|blocked/i.test(text), text };
      }
    }
    if (message.type === "result") break;
  }
  over();
  return results;
}
const scripts = new Map<string, () => { calls?: { name: string; args: unknown }[]; text?: string }>();
model.answer = (request) => {
  const key = [...scripts.keys()].find((one) => JSON.stringify(request.body.messages).includes(one));
  return key === undefined || request.tools.length === 0 ? { text: "{}" } : scripts.get(key)!();
};

const refused: Record<string, Case[]> = {};
let missed = 0;
try {
  docker("run", "-d", "--rm", "--name", CONTAINER, "--add-host", "host.docker.internal:host-gateway", IMAGE, "sleep", "infinity");
  docker("exec", "-u", "root", CONTAINER, "sh", "-c", "mkdir -p /workspace/repo /workspace/other && chown -R clot:clot /workspace");
  console.log(docker("exec", CONTAINER, "claude", "--version").trim());
  const only = process.argv[3];
  const rows = RECORD.filter(([rule]) => only === undefined || (only.startsWith("=") ? rule === only.slice(1) : rule.includes(only)));
  const lanes = Array.from({ length: 4 }, async () => {
    for (let next = rows.shift(); next; next = rows.shift()) {
      const [rule, cases] = next;
      const got = await record(rule, cases, CONTAINER);
      const mine = new PermissionRules(() => [{ rule, action: "deny" }]).forClot("x");
      const lines = cases.map((one, i) => {
        const { name, args } = callOf(one);
        const claude = got[i]?.refused;
        // As the engine's judge has it: each file with its links followed, too.
        const links = new Map(filesToFollow(mine, name, args, "/workspace/repo").flatMap((file) => ((real) => (real === file ? [] : [[file, real] as const]))(realOf(file))));
        const also = typeof args.file_path === "string" ? [{ ...args, file_path: realOf(args.file_path) }] : [];
        const daemon = applyRules(mine, [args, ...also].flatMap((input) => callsOf(name, input, { cwd: "/workspace/repo", alone: true, links }))) !== undefined;
        const gap = claude === true && !daemon;
        if (gap) missed += 1;
        return `${gap ? "GAP " : "    "}${claude === undefined ? "?" : claude ? "x" : "-"}${daemon ? "x" : "-"} ${shown(one)}${process.env.VERBOSE ? `   → ${got[i]?.text.slice(0, 160).replaceAll("\n", " ")}` : ""}`;
      });
      refused[rule] = cases.filter((_, i) => got[i]?.refused);
      console.log(`\n${rule}   (first: Claude Code, second: the daemon alone; x refused, - let through)\n${lines.join("\n")}`);
    }
  });
  await Promise.all(lanes);
} finally {
  spawnSync("docker", ["rm", "-f", CONTAINER], { stdio: "ignore" });
  await model.close();
}
// Read only now: another run may have written its rules meanwhile.
const kept = JSON.parse(fs.readFileSync(FIXTURE, { encoding: "utf8", flag: "a+" }) || "{}") as Record<string, Case[]>;
fs.writeFileSync(FIXTURE, `${JSON.stringify({ ...kept, ...refused }, null, 1)}\n`);
console.log(missed === 0 ? "\nthe daemon covers all that Claude Code refused" : `\n${missed} calls Claude Code refused and the daemon would not`);
process.exit(missed === 0 ? 0 : 1);
