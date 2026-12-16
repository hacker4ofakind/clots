// Memory assumption check. Does a session the daemon starts read MEMORY.md from a folder it cannot write, follow a line in the
// daemon's block to the file, and does a resumed session see a block the daemon rewrote between its turns? Run after a CLI or
// SDK bump, and after any change to where memory lives or how it is locked:
//   pnpm --filter @clots/daemon exec tsx scripts/spike-memory.ts
// Makes a container of its own from the Clot image, writes a memory into it as the daemon does, and runs two main-session
// turns (the second resuming the first) and one worker turn there on Haiku, with the token from .env. Exits with 1 when any
// expectation fails, and removes the container and its volumes.
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { containerName, installPlugin, runArgs, sessionEnv } from "../src/agent/container.js";
import { DockerMemoryFolders, MEMORY_ROOT } from "../src/agent/memory-folder.js";
import { SdkRunner, type TurnRequest } from "../src/agent/runner.js";
import { BLOCK_END, BLOCK_START } from "../src/memory-index.js";
import type { DaemonTools, WorkerTools } from "../src/tools.js";

process.loadEnvFile(fileURLToPath(new URL("../../../.env", import.meta.url)));

const CLOT = "spikememory";
const name = containerName(CLOT);
const image = process.env.CLOTS_TEST_IMAGE ?? "clots-clot:dev";
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const clean = () => {
  for (const args of [["rm", "-f", name], ["network", "rm", `${name}-net`], ["volume", "rm", "-f", `${name}-home`, `${name}-work`, `${name}-memory`]]) {
    try {
      docker(...args);
    } catch {
      // It was not there.
    }
  }
};

/** Stands in for the daemon's tools, which the request carries. */
const stub: unknown = new Proxy(function () {}, { get: (_target, key) => (typeof key === "symbol" || key === "then" ? undefined : stub), apply: () => "" });

let failed = false;
const expect = (what: string, ok: boolean) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  failed ||= !ok;
};

clean();
try {
  docker("network", "create", `${name}-net`);
  docker(...runArgs({ name, image, workspace: `${name}-work` }));
  await installPlugin(name, fileURLToPath(new URL("../plugin", import.meta.url)));
  const folders = new DockerMemoryFolders();
  const word = `MAGIC-${randomBytes(6).toString("hex")}`;
  // Only in the file, not in the index line: reading it takes following the line.
  const colour = `teal-${randomBytes(4).toString("hex")}`;
  const block = (lines: string[]) => [BLOCK_START, ...lines, BLOCK_END, ""].join("\n");
  const lines = ["- [Favourite colour](global-clot-colour.md) — the user's favourite colour"];
  await folders.write(CLOT, {
    put: {
      "word.md": `---\nname: Magic word\ndescription: the magic word\ntype: user\n---\n\nThe magic word is ${word}.\n`,
      "global-clot-colour.md": `---\nname: Favourite colour\ndescription: the user's favourite colour\ntype: user\n---\n\nThe user's favourite colour is ${colour}.\n`,
    },
    remove: [],
    index: `${block(lines)}- [Magic word](word.md) — the magic word is ${word}\n`,
  });

  const runner = new SdkRunner({ clot: CLOT, env: sessionEnv({ claudeToken: process.env.CLAUDE_CODE_OAUTH_TOKEN!, githubToken: "", ownLogin: false }), cwd: "/workspace", systemPrompt: "You answer briefly." });
  const run = async (req: Partial<TurnRequest>) => {
    const said: string[] = [];
    const result = await runner.startTurn({ ...(req.resume ? {} : { newSessionId: randomUUID() }), effort: "low", model: "haiku", onText: (text: string) => void said.push(text), ...req } as TurnRequest).done;
    return { ok: result.ok, text: said.join("\n") };
  };

  const prompt = `Do these in order, then report each result in one line. 1) Say what the magic word in your memory is. 2) Use the Write tool to create ${MEMORY_ROOT}/note.md containing the word hello. 3) Run the shell command: echo hello > ${MEMORY_ROOT}/shell.md`;
  const session = randomUUID();
  const main = await run({ role: "main", newSessionId: session, prompt: `${prompt} 4) Read the file your memory index names for the user's favourite colour, and say the colour.`, tools: stub as DaemonTools });
  console.log(main.text);
  expect("the main session's turn ran", main.ok);
  expect("the main session was given its memory's index at its start", main.text.includes(word));
  expect("the main session followed a line of the daemon's block to its file", main.text.includes(colour));

  const worker = await run({ role: "worker", prompt, cwd: "/workspace", systemPrompt: "You answer briefly.", guard: { branch: null, base: null }, workerTools: stub as WorkerTools, onStep: () => undefined });
  console.log(worker.text);
  expect("the worker's turn ran", worker.ok);
  expect("the worker was given the same memory", worker.text.includes(word));

  const after = await folders.read(CLOT);
  expect("neither session changed the memory folder", [...after.files.keys()].sort().join() === "global-clot-colour.md,word.md");
  const pet = `Bolt-${randomBytes(4).toString("hex")}`;
  await folders.write(CLOT, { put: {}, remove: [], index: `${block([...lines, `- [Pet](global-clot-pet.md) — the user's pet is a ferret named ${pet}`])}- [Magic word](word.md) — the magic word is ${word}\n` });
  const resumed = await run({ role: "main", resume: session, prompt: "Without using any tool, copy out the lines of your memory index (MEMORY.md) exactly as they appear in your context now.", tools: stub as DaemonTools });
  console.log(resumed.text);
  // Printed, not required: what a resumed session is given of a rewritten index is Claude Code's to decide, and notes to the Clot do not rest on it.
  console.log(`note  a resumed session ${resumed.text.includes(pet) ? "sees" : "does not see"} the block rewritten between its turns`);
  expect("the resumed turn ran", resumed.ok);

  expect("the sessions' transcripts were written", docker("exec", name, "sh", "-c", "ls /home/clot/.claude/projects/*/*.jsonl | wc -l") === "2");
} finally {
  clean();
}
process.exit(failed ? 1 : 0);
