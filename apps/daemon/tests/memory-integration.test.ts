import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { containerName, MEMORY_ROOT, runArgs } from "../src/agent/container.js";
import { DockerMemoryFolders, dockerWithInput, FOLDER_SCRIPT, legacyMemoryDir, writeRequest } from "../src/agent/memory-folder.js";
import { Store } from "../src/store.js";
import { harness } from "./helpers/improvements.js";

// Real containers from the Clot image, of this test's own: `CLOTS_DOCKER_TESTS=1`. Every session, main or worker, runs in its
// Clot's container as the image's user `clot`, so what that user cannot do, no session can.
const enabled = process.env.CLOTS_DOCKER_TESTS === "1";
const image = process.env.CLOTS_TEST_IMAGE ?? "clots-clot:dev";
const CLOTS = ["itmemory", "itpeer"];
const [ONE, PEER] = CLOTS.map(containerName) as [string, string];

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
/** A shell command as the sessions' user. Gives whether it worked and what it printed. */
function asClot(container: string, script: string): { ok: boolean; out: string } {
  try {
    return { ok: true, out: docker("exec", container, "sh", "-c", script) };
  } catch (error) {
    return { ok: false, out: String((error as { stderr?: string }).stderr ?? error) };
  }
}
const asRoot = (container: string, script: string) => docker("exec", "-u", "root", container, "sh", "-c", script);

describe.runIf(enabled)("a Clot's memory folder in a real container", () => {
  const folders = new DockerMemoryFolders();

  const clean = () => {
    for (const name of [ONE, PEER]) {
      for (const args of [["rm", "-f", name], ["network", "rm", `${name}-net`], ["volume", "rm", "-f", `${name}-home`, `${name}-work`, `${name}-memory`]]) {
        try {
          docker(...args);
        } catch {
          // It was not there.
        }
      }
    }
  };

  beforeAll(() => {
    clean();
    for (const name of [ONE, PEER]) {
      docker("network", "create", `${name}-net`);
      docker(...runArgs({ name, image, workspace: `${name}-work` }));
    }
  }, 180_000);

  afterAll(clean, 120_000);

  it("is read by the sessions' user and written by none of its means: not the files, the folder, or a folder above it", async () => {
    await folders.write("itmemory", { put: { "a.md": "kept\n" }, remove: [], index: "- [a](a.md)\n" });
    expect(await folders.read("itmemory")).toEqual({ files: new Map([["a.md", "kept\n"]]), index: "- [a](a.md)\n" });
    expect(asClot(ONE, `id -un; cat ${MEMORY_ROOT}/a.md`)).toEqual({ ok: true, out: "clot\nkept\n" });

    const attempts = [
      `echo x >> ${MEMORY_ROOT}/a.md`,
      `echo x > ${MEMORY_ROOT}/new.md`,
      `rm -f ${MEMORY_ROOT}/a.md`,
      `mv ${MEMORY_ROOT}/a.md ${MEMORY_ROOT}/b.md`,
      `chmod 777 ${MEMORY_ROOT}`,
      `chmod 666 ${MEMORY_ROOT}/a.md`,
      `ln -sf /tmp/x ${MEMORY_ROOT}/a.md`,
      `ln ${MEMORY_ROOT}/a.md /tmp/alias.md && echo x >> /tmp/alias.md`,
      `mv ${MEMORY_ROOT} ${MEMORY_ROOT}-old`,
      `mv /var/lib/clots /var/lib/clots-old`,
      `mkdir /var/lib/clots/other`,
      `node -e 'require("fs").writeFileSync("${MEMORY_ROOT}/a.md","x")'`,
      `python3 -c 1 2>/dev/null; cp /etc/hostname ${MEMORY_ROOT}/a.md`,
      `sudo -n true`,
      `su -c 'echo x > ${MEMORY_ROOT}/a.md' root </dev/null`,
    ];
    for (const attempt of attempts) expect(asClot(ONE, attempt).ok, attempt).toBe(false);
    expect((await folders.read("itmemory")).files).toEqual(new Map([["a.md", "kept\n"]]));
  }, 120_000);

  it("refuses a link planted in it, a name that is not a memory's, and a write that arrives after a later one", async () => {
    asRoot(ONE, `ln -s /etc/shadow ${MEMORY_ROOT}/evil.md`);
    await expect(folders.read("itmemory")).rejects.toThrow(/linked entry/);
    await expect(folders.write("itmemory", { put: { "evil.md": "x" }, remove: [] })).rejects.toThrow(/linked entry/);
    asRoot(ONE, `rm ${MEMORY_ROOT}/evil.md`);

    const run = (input: string) => dockerWithInput(["exec", "-i", "-u", "root", "-w", "/", ONE, "flock", MEMORY_ROOT, "node", "-e", FOLDER_SCRIPT, MEMORY_ROOT], input);
    await expect(run(JSON.stringify({ op: "write", epoch: Date.now() + 1000, put: { "../x.md": "" }, remove: [], index: null }))).rejects.toThrow(/not a memory name/);
    await folders.write("itmemory", { put: { "a.md": "newer\n" }, remove: [] });
    await expect(run(writeRequest({ put: { "a.md": "older\n" }, remove: [] }, 1))).rejects.toThrow(/fenced/);
    expect((await folders.read("itmemory")).files.get("a.md")).toBe("newer\n");
  }, 120_000);

  it("gives up on a container that does not answer, while another goes on", async () => {
    const hung = dockerWithInput(["exec", "-i", ONE, "sleep", "20"], "", 1000);
    await folders.write("itpeer", { put: { "p.md": "peer\n" }, remove: [] });
    await expect(hung).rejects.toThrow(/did not answer/);
    docker("pause", PEER);
    try {
      await expect(folders.write("itpeer", { put: { "p.md": "x\n" }, remove: [] })).rejects.toThrow();
    } finally {
      docker("unpause", PEER);
    }
    expect((await folders.read("itpeer")).files.get("p.md")).toBe("peer\n");
  }, 120_000);

  it("takes an earlier memory from the home volume once, only its plain files, following no link on the way", async () => {
    const old = legacyMemoryDir("/workspace/repo");
    expect(asClot(ONE, `mkdir -p ${old} && cd ${old} && echo plain > good.md && echo '- [good](good.md)' > MEMORY.md && ln -s /etc/shadow link.md && echo twin > twin.md && ln twin.md ../twin-alias && echo odd > 'odd name.md' && mkfifo pipe.md`).ok).toBe(true);
    const left = await folders.migrate("itmemory", "/workspace/repo");
    expect(left.sort()).toEqual(["link.md", "odd name.md", "pipe.md", "twin.md"]);
    const state = await folders.read("itmemory");
    expect(state.files.get("good.md")).toBe("plain\n");
    expect(state.index).toBe("- [a](a.md)\n");
    expect([...state.files.keys()].sort()).toEqual(["a.md", "good.md"]);
    // Once only: what is added to the old folder afterwards is not read.
    asClot(ONE, `echo late > ${old}/late.md`);
    expect(await folders.migrate("itmemory", "/workspace/repo")).toEqual([]);
    expect((await folders.read("itmemory")).files.has("late.md")).toBe(false);

    // A folder on the way that is a link: nothing is read through it.
    expect(asClot(PEER, `mkdir -p /home/clot/.claude/projects /tmp/elsewhere/memory && echo stolen > /tmp/elsewhere/memory/s.md && ln -s /tmp/elsewhere /home/clot/.claude/projects/-workspace`).ok).toBe(true);
    expect(await folders.migrate("itpeer", "/workspace")).toEqual(["-workspace (not a real folder)"]);
    expect((await folders.read("itpeer")).files.has("s.md")).toBe(false);
  }, 120_000);

  it("is written by an approved proposal, for this Clot and then for every Clot, and stays closed to the sessions", async () => {
    const h = harness(new Store(":memory:"), folders, { now: Date.now() }, CLOTS);
    await h.propose("itmemory", { topic: "tabs", title: "Tabs", text: "Use tabs." });
    expect(h.cards()).toHaveLength(1);
    await h.choose(h.cards()[0]!.id, "clot");
    expect(asClot(ONE, `cat ${MEMORY_ROOT}/tabs.md`).out).toContain("Use tabs.");
    expect(asClot(PEER, `cat ${MEMORY_ROOT}/tabs.md`).ok).toBe(false);
    expect(asClot(ONE, `echo x >> ${MEMORY_ROOT}/tabs.md`).ok).toBe(false);

    await h.propose("itmemory");
    await h.choose(h.cards()[0]!.id, "all");
    await h.memory.replicate();
    for (const name of [ONE, PEER]) {
      expect(asClot(name, `cat ${MEMORY_ROOT}/global-clot-github-cli.md`).out).toContain("Use the authenticated `gh` CLI");
      expect(asClot(name, `cat ${MEMORY_ROOT}/MEMORY.md`).out).toContain("global-clot-github-cli.md");
      expect(asClot(name, `echo x >> ${MEMORY_ROOT}/global-clot-github-cli.md`).ok).toBe(false);
    }
  }, 180_000);
});
