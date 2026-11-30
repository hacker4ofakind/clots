import { promisify } from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Docker as the tests need it: every call is recorded, and a call can be made to fail. */
const calls: { args: string[]; env?: Record<string, string | undefined> }[] = [];
let fail: (args: string[]) => string | undefined;
let volumes: string[];

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const execFile = (() => undefined) as unknown as typeof real.execFile;
  (execFile as unknown as Record<symbol, unknown>)[promisify.custom] = async (file: string, args: string[], opts?: { env?: Record<string, string | undefined> }) => {
    if (file !== "docker") throw new Error(`unexpected command ${file}`);
    calls.push({ args, env: opts?.env });
    const problem = fail(args);
    if (problem !== undefined) throw Object.assign(new Error(problem), { stderr: problem });
    return { stdout: args[0] === "volume" && args[1] === "ls" ? volumes.join("\n") : "", stderr: "" };
  };
  return { ...real, execFile };
});

const { recloneWorkspace, ensureContainer } = await import("../src/agent/container.js");
const verbs = () => calls.map((c) => c.args.slice(0, 2).join(" "));

beforeEach(() => {
  calls.length = 0;
  fail = () => undefined;
  volumes = [];
});

describe("moving a Clot to another repository", () => {
  const o = { clot: "Graphite", image: "clots-clot:dev", repoUrl: "https://github.com/o/new.git", githubToken: "ghp_secret123", at: 1_800_000_000_000 };

  it("clones into a fresh volume in a throwaway container, then puts the Clot's container on it, keeping the old volume", async () => {
    const { volume } = await recloneWorkspace(o);
    expect(volume).toBe(`clot-graphite-work-${o.at.toString(36)}`);
    expect(verbs()).toEqual(["volume create", "run --rm", "stop clot-graphite", "rename clot-graphite", "network create", "run -d", "rm -f"]);
    const run = calls[5]!.args;
    expect(run).toContain(`${volume}:/workspace`);
    expect(run).toContain("clot-graphite-home:/home/clot");
    // The old container is removed by name, and no volume is ever removed on success.
    expect(calls.some((c) => c.args[0] === "volume" && c.args[1] === "rm")).toBe(false);
    expect(calls.some((c) => c.args.includes("-v") && c.args.includes("clot-graphite-work:/workspace"))).toBe(false);
  });

  it("sends the token as an environment variable, never in an argument", async () => {
    await recloneWorkspace(o);
    for (const c of calls) expect(c.args.join(" ")).not.toContain("ghp_secret123");
    expect(calls[1]!.env).toMatchObject({ GH_TOKEN: "ghp_secret123", REPO_URL: o.repoUrl });
    expect(calls[1]!.args).toEqual(expect.arrayContaining(["-e", "GH_TOKEN", "-e", "REPO_URL"]));
  });

  it("leaves the Clot alone when the clone fails: its container is never stopped and the new volume goes", async () => {
    fail = (args) => (args[0] === "run" && args[1] === "--rm" ? "fatal: repository not found" : undefined);
    await expect(recloneWorkspace(o)).rejects.toThrow(/could not be cloned: fatal: repository not found/);
    expect(verbs()).toEqual(["volume create", "run --rm", "volume rm"]);
  });

  it("puts the old container back when the new one will not start", async () => {
    fail = (args) => (args[0] === "run" && args[1] === "-d" ? "port is already allocated" : undefined);
    await expect(recloneWorkspace(o)).rejects.toThrow(/new container could not start/);
    expect(calls.slice(4).map((c) => c.args[0])).toEqual(["network", "run", "rm", "rename", "start", "volume"]);
    const back = calls.find((c) => c.args[0] === "rename" && c.args[2] === "clot-graphite")!;
    expect(back.args[1]).toBe(calls[3]!.args[2]);
  });
});

describe("the old container waits for what follows the swap", () => {
  const o = { clot: "Graphite", image: "clots-clot:dev", repoUrl: "https://github.com/o/new.git", githubToken: "t", at: 1_800_000_000_000 };

  it("keeps the old container until the follow-up step has worked, then removes it", async () => {
    let seen: string[] = [];
    await recloneWorkspace({ ...o, after: async () => void (seen = verbs()) });
    expect(seen).toEqual(["volume create", "run --rm", "stop clot-graphite", "rename clot-graphite", "network create", "run -d"]);
    expect(verbs().at(-1)).toBe("rm -f");
  });

  it("puts the old container back and drops the new volume when the follow-up step fails", async () => {
    await expect(recloneWorkspace({ ...o, after: async () => Promise.reject(new Error("its entry could not be saved")) })).rejects.toThrow(/entry could not be saved/);
    expect(calls.slice(6).map((c) => c.args[0])).toEqual(["rm", "rename", "start", "volume"]);
    // The container removed is the new one, by the Clot's name; the old one was renamed back, never removed.
    expect(calls[6]!.args).toEqual(["rm", "-f", "clot-graphite"]);
    expect(calls[7]!.args[2]).toBe("clot-graphite");
    expect(calls.filter((c) => c.args[0] === "rm" && c.args[2] !== "clot-graphite")).toEqual([]);
  });
});

describe("giving a Clot with no repository its first one", () => {
  const carry = { memoryFrom: "/home/clot/.claude/projects/-workspace/memory", memoryTo: "/home/clot/.claude/projects/-workspace-repo/memory" };
  const o = { clot: "Life", image: "clots-clot:dev", repoUrl: "https://github.com/o/new.git", githubToken: "ghp_secret123", at: 1_800_000_000_000, adopt: carry };
  const volume = `clot-life-work-${o.at.toString(36)}`;
  const copyCall = () => calls.find((c) => c.args[0] === "run" && c.args.some((a) => a.endsWith(":/from:ro")));

  it("copies the old workspace and the memory folder after the clone and before anything about the container changes", async () => {
    volumes = ["clot-life-home", "clot-life-work"];
    let seen: string[] = [];
    await recloneWorkspace({ ...o, beforeSwap: async () => void (seen = verbs()) });
    // The old volume is looked up first; the throwaway containers come before the swap; the swap is the same as for any move.
    expect(verbs()).toEqual(["volume ls", "volume create", "run --rm", "run --rm", "stop clot-life", "rename clot-life", "network create", "run -d", "rm -f"]);
    expect(seen).toEqual(["volume ls", "volume create", "run --rm", "run --rm"]);
    const copy = copyCall()!.args;
    expect(copy).toEqual([
      "run", "--rm", "-v", "clot-life-work:/from:ro", "-v", `${volume}:/workspace`, "-v", "clot-life-home:/home/clot", "clots-clot:dev",
      "sh", "-c", expect.stringContaining("-name workers ! -name repo"), "sh", carry.memoryFrom, carry.memoryTo,
    ]);
    // The old workspace is read-only, the home volume is the container's own (shared, so nothing there is copied onto itself), and no path is in the script.
    const script = copy[11]!;
    expect(script).not.toContain("/home/clot/.claude");
    expect(script).not.toContain("clot-life");
    expect(script).toContain("cp -a");
    // The new container is made as for any move, on the new volume with the same home volume.
    const made = calls.find((c) => c.args[0] === "run" && c.args[1] === "-d")!.args;
    expect(made).toContain(`${volume}:/workspace`);
    expect(made).toContain("clot-life-home:/home/clot");
  });

  it("copies from the newest workspace the Clot has, never from the new volume", async () => {
    const earlier = `clot-life-work-${(1_700_000_000_000).toString(36)}`;
    volumes = ["clot-life-home", "clot-life-work", earlier];
    await recloneWorkspace(o);
    expect(copyCall()!.args).toContain(`${earlier}:/from:ro`);
  });

  it("sends the token as an environment variable only, and the copy needs none", async () => {
    await recloneWorkspace(o);
    for (const c of calls) expect(c.args.join(" ")).not.toContain("ghp_secret123");
    expect(copyCall()!.args).not.toContain("GH_TOKEN");
  });

  it("drops the new volume and the copied memory, and never touches the container, when the copy fails", async () => {
    fail = (args) => (args.some((a) => a.endsWith(":/from:ro")) ? "cp: no space left on device" : undefined);
    await expect(recloneWorkspace(o)).rejects.toThrow(/files could not be copied to the new workspace: cp: no space left/);
    expect(verbs()).toEqual(["volume ls", "volume create", "run --rm", "run --rm", "run --rm", "volume rm"]);
    expect(calls[4]!.args).toEqual(["run", "--rm", "-v", "clot-life-home:/home/clot", "clots-clot:dev", "rm", "-rf", carry.memoryTo]);
    expect(calls.some((c) => c.args[0] === "stop" || c.args[0] === "rename")).toBe(false);
  });

  it("ends the move the same way when the step before the swap (the recap) fails: the container is never stopped", async () => {
    await expect(recloneWorkspace({ ...o, beforeSwap: async () => Promise.reject(new Error("life could not write the recap")) })).rejects.toThrow(/could not write the recap/);
    expect(verbs()).toEqual(["volume ls", "volume create", "run --rm", "run --rm", "run --rm", "volume rm"]);
    expect(calls[4]!.args.slice(-3)).toEqual(["rm", "-rf", carry.memoryTo]);
    expect(calls.some((c) => c.args[0] === "stop")).toBe(false);
  });

  it("puts the old container back and removes the copied memory when what follows the swap fails", async () => {
    await expect(recloneWorkspace({ ...o, after: async () => Promise.reject(new Error("its entry could not be saved")) })).rejects.toThrow(/entry could not be saved/);
    expect(calls.slice(8).map((c) => c.args.slice(0, 2).join(" "))).toEqual(["rm -f", "rename clot-life-before-" + volume.slice(-8), "start clot-life", "volume rm", "run --rm"]);
    expect(calls.at(-1)!.args.slice(-3)).toEqual(["rm", "-rf", carry.memoryTo]);
  });

  it("does none of this for a Clot that has a repository", async () => {
    await recloneWorkspace({ ...o, adopt: undefined });
    expect(calls.some((c) => c.args.some((a) => a.endsWith(":/from:ro")))).toBe(false);
    expect(verbs()[0]).toBe("volume create");
  });
});

describe("a container made again uses the newest workspace", () => {
  it("mounts the volume the Clot was moved to, not the first one", async () => {
    volumes = ["clot-graphite-home", "clot-graphite-work", `clot-graphite-work-${(1_800_000_000_000).toString(36)}`];
    fail = (args) => (args[0] === "inspect" ? "no such container" : args[0] === "exec" ? "skipped in this test" : undefined);
    await ensureContainer({ clot: "graphite", image: "clots-clot:dev", githubToken: "t" }).catch(() => undefined);
    const run = calls.find((c) => c.args[0] === "run")!.args;
    expect(run).toContain(`clot-graphite-work-${(1_800_000_000_000).toString(36)}:/workspace`);
  });
});
