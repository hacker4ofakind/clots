import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";

let calls: string[][] = [];
let problem: string | undefined;

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const execFile = (() => undefined) as unknown as typeof real.execFile;
  (execFile as unknown as Record<symbol, unknown>)[promisify.custom] = async (_file: string, args: string[]) => {
    calls.push(args);
    if (problem !== undefined) throw Object.assign(new Error("Command failed"), { stderr: problem });
    return { stdout: "", stderr: "" };
  };
  return { ...real, execFile };
});

const { stopContainer } = await import("../src/agent/container.js");

describe("stopping a container that may hold the sign-in", () => {
  it("counts one that is not there as stopped, and says when it may still run", async () => {
    problem = undefined;
    await stopContainer("clots-engine", 5);
    expect(calls.at(-1)).toEqual(["stop", "-t", "5", "clots-engine"]);
    problem = "Error response from daemon: No such container: clots-claude";
    await expect(stopContainer("clots-claude")).resolves.toBeUndefined();
    problem = "Cannot connect to the Docker daemon";
    await expect(stopContainer("clots-claude")).rejects.toThrow();
  });
});
