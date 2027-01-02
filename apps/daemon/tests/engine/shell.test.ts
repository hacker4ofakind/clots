import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Ticket } from "../../src/engine/judge.js";
import { Shell } from "../../src/engine/shell.js";

/** Commands as they run: in a container of the Clot image, made for this test and removed. */
describe.skipIf(!process.env.CLOTS_ENGINE_TESTS)("commands in a container", { timeout: 60_000 }, () => {
  const NAME = `clots-test-shell-${process.pid}`;
  const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" });
  const tickets = new Map<string, Ticket>();
  const made = (runId?: string) => new Shell({ take: (id) => ((t) => (tickets.delete(id), t))(tickets.get(id)), env: () => ({ GH_TOKEN: "tok en'\"$x" }), container: () => NAME, runner: "/tmp/clot-run.mjs", runId });
  const shell = made();
  let last = 0;
  const ticket = (command: string, cwd?: string, kind: "worker" | "main" = "worker"): string => {
    const id = `t${process.pid}x${(last += 1)}`;
    tickets.set(id, { id, clot: "x", sessionId: "s", callId: id, tool: "shell", input: { command }, calls: [{ name: "Bash", input: { command }, ...(cwd ? { cwd } : {}) }], turn: { clot: "x", kind, cwd: "/workspace", granted: new Set() }, hidden: [], real: [] });
    return id;
  };
  const run = async (id: string, by = shell, signal?: AbortSignal) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let exit: number | undefined;
    for await (const chunk of by.exec(id, signal)) {
      if ("out" in chunk) out.push(Buffer.from(chunk.out, "base64"));
      else if ("err" in chunk) err.push(Buffer.from(chunk.err, "base64"));
      else exit = chunk.exit;
    }
    return { out: Buffer.concat(out).toString("utf8"), err: Buffer.concat(err).toString("utf8"), exit };
  };
  const alive = (seconds: number) => docker("exec", NAME, "sh", "-c", "for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null; echo; done").split("\n").filter((line) => line.trim() === `sleep ${seconds}`).length;
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 50 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(done()).toBe(true);
  };

  beforeAll(() => {
    docker("run", "-d", "--rm", "--init", "--name", NAME, "clots-clot:dev", "sleep", "600");
    for (const file of ["clot-run.mjs", "clot-confine.sh"]) docker("cp", fileURLToPath(new URL(`../../docker/${file}`, import.meta.url)), `${NAME}:/tmp/${file}`);
  }, 60_000);
  afterAll(() => void docker("rm", "-f", NAME));

  it("brings both streams, the exit code, quotes, substitutions and newlines through whole", async () => {
    const command = "echo \"a 'b' $(printf '%s' \"$((1+2))\")\"\necho err >&2\nprintf '%s' \"$GH_TOKEN\"; pwd; exit 3";
    expect(await run(ticket(command))).toEqual({ out: "a 'b' 3\ntok en'\"$x/workspace\n", err: "err\n", exit: 3 });
    expect((await run(ticket("pwd", "/tmp"))).out).toBe("/tmp\n");
    expect((await run(ticket("kill -TERM $$"))).exit).toBe(143);
  });

  it("brings 5 MB through whole, and keeps it where its path says", async () => {
    const id = ticket("head -c 5242880 /dev/zero | tr '\\0' x");
    const { out, exit } = await run(id);
    expect([Buffer.byteLength(out), exit]).toEqual([5242880, 0]);
    await shell.name("x", id, "sh_1");
    expect(docker("exec", NAME, "sh", "-c", "wc -c < /tmp/clots-output/sh_1.log").trim()).toBe("5242880");
  });

  it("holds an endless command back until its output is taken, and ends it when it is left", async () => {
    const before = process.memoryUsage().rss;
    let pieces = 0;
    for await (const _ of shell.exec(ticket("yes; sleep 987"))) {
      pieces += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (pieces === 100) break;
    }
    expect(process.memoryUsage().rss - before).toBeLessThan(80 * 1024 * 1024);
    await until(() => !docker("exec", NAME, "sh", "-c", "cat /proc/[0-9]*/comm").split("\n").includes("yes"));
  });

  it("keeps a worker's command, and what it starts, from changing the main checkout", async () => {
    const git = "git -c user.name=a -c user.email=a@b.c";
    docker("exec", NAME, "sh", "-c", `cd /workspace && git init -q repo && cd repo && echo a > a && git add a && ${git} commit -qm a && git worktree add -q -b w /workspace/worktrees/w && ln -s /workspace/repo /workspace/link`);
    const repo = () => docker("exec", NAME, "sh", "-c", "cd /workspace/repo && ls && cat a && git status --short");
    const inWorktree = (command: string, kind?: "main") => run(ticket(command, "/workspace/worktrees/w", kind));
    for (const command of ["touch /workspace/repo/x", "echo b > /workspace/repo/a", "rm /workspace/repo/a", "mkdir /workspace/link/d", "mv /workspace/repo/a b", `node -e 'require("fs").writeFileSync("../../repo/x", "")'`, "sh -c '(cd ../../repo && cp a b)'"]) {
      expect(await inWorktree(command), command).toMatchObject({ exit: 1, err: expect.stringMatching(/permission denied/i) });
    }
    expect(repo()).toBe("a\na\n");
    const work = `echo b > b && mkdir d && mv b d/b && git add . && ${git} commit -qm b && git log --format=%s && cat ../../repo/a && echo x > ~/x && echo x > /tmp/x && echo x > /dev/null && printf %s "$CLOTS_CONFINED"`;
    expect(await inWorktree(work)).toEqual({ out: "b\na\na\n", err: "", exit: 0 });
    // Only a worker is held to it: the main session's commands are judged by the lock.
    expect((await inWorktree("touch /workspace/repo/x", "main")).exit).toBe(0);
  });

  it("runs nothing for a ticket that is unknown or was used", async () => {
    const id = ticket("echo once");
    expect((await run(id)).out).toBe("once\n");
    expect(await run(id)).toMatchObject({ out: "", exit: 126 });
    expect(await run("made-up")).toMatchObject({ out: "", exit: 126 });
  });

  it("does not wait for what a command leaves in the background, and ends both when the turn ends", async () => {
    const from = Date.now();
    expect((await run(ticket("sleep 611 & echo started"))).out).toBe("started\n");
    expect(Date.now() - from).toBeLessThan(5_000);
    const second = run(ticket("sleep 612 & sleep 613"));
    await until(() => alive(612) + alive(613) === 2);
    await shell.killTurn("x", "s");
    expect((await second).exit).toBe(137);
    expect(alive(611) + alive(612) + alive(613)).toBe(0);
  });

  it("ends a command whose relay is gone, or whose turn is over, before it starts too", async () => {
    const one = ticket("setsid sleep 621 & sleep 622");
    const running = run(one);
    await until(() => alive(621) + alive(622) === 2);
    await shell.cancel(one);
    await running;
    expect(alive(621) + alive(622)).toBe(0);
    const abort = new AbortController();
    const two = run(ticket("sleep 623"), shell, abort.signal);
    await until(() => alive(623) === 1);
    abort.abort();
    expect((await two).exit).toBe(137);
    const early = ticket("sleep 624");
    await shell.cancel(early);
    expect((await run(early)).exit).toBe(126);
  });

  it("ends at the next start what a daemon that died left, and leaves its own", async () => {
    const old = made("old-run");
    void run(ticket("sleep 631 & sleep 632"), old);
    void run(ticket("sleep 633"));
    await until(() => alive(631) + alive(632) + alive(633) === 3);
    await shell.sweep("x");
    expect([alive(631) + alive(632), alive(633)]).toEqual([0, 1]);
    await shell.killTurn("x", "s");
  });
});
