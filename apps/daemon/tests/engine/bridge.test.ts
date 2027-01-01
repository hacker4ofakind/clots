import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EngineContainer, plainReason } from "../../src/engine/container.js";
import { calls, docker, ENGINE_TESTS, engineOptions, freeWorker, removeEngine, shell, startStage, startWork, testName, until, type Stage } from "../helpers/engine.js";
import { startScriptedModel, type ScriptedModel } from "../helpers/scripted-model.js";

const A = "/engine/clots/a/workers";
const B = "/engine/clots/b/workers";
describe.skipIf(!ENGINE_TESTS)("the channel to the real engine", { timeout: 60_000 }, () => {
  let stage: Stage;
  let a: string;
  let b: string;
  beforeAll(async () => {
    stage = await startStage();
    startWork(stage.work);
    await stage.engine.start();
    await stage.listen();
    [a, b] = [await stage.session(A, freeWorker("a")), await stage.session(B, freeWorker("b"))];
  }, 120_000);
  afterAll(() => stage?.end(), 60_000);
  const last = () => stage.model.requests.at(-1)!.results.join("\n");

  it("checks each folder on its own, and both Clots reach the daemon", async () => {
    const [one, two] = await Promise.all([stage.engine.ready(A), stage.engine.ready(B)]);
    expect(one.bootId).toBe(two.bootId);
    await Promise.all([stage.turn(a, `x ${calls(shell("echo AAA"))}`), stage.turn(b, `x ${calls(shell("echo BBB"))}`)]);
    for (const [id, mine, other] of [[a, "AAA", "BBB"], [b, "BBB", "AAA"]] as const) {
      const said = JSON.stringify((await stage.api("GET", `/api/session/${id}/message`)).data);
      expect(said).toContain(mine);
      expect(said).not.toContain(other);
    }
  });

  it("offers exactly these tools", async () => {
    await stage.turn(a, "hello");
    expect([...stage.model.requests.at(-1)!.tools].sort()).toEqual(["glob", "grep", "patch", "read", "shell", "skill", "subagent", "webfetch", "websearch"]);
  });

  it("does nothing to a file that is only in the engine, by any tool", async () => {
    docker("exec", stage.name, "sh", "-c", "mkdir -p /tmp/marker && echo ENGINE-ONLY > /tmp/marker/m.txt");
    await stage.turn(a, `x ${calls({ name: "read", args: { path: "/tmp/marker/m.txt" } }, { name: "glob", args: { pattern: "*.txt", path: "/tmp/marker" } }, { name: "grep", args: { pattern: "ENGINE", path: "/tmp/marker" } }, shell("cat /tmp/marker/m.txt"), { name: "patch", args: { patchText: "*** Begin Patch\n*** Update File: /tmp/marker/m.txt\n@@\n-ENGINE-ONLY\n+CHANGED\n*** End Patch" } })}`);
    expect(last()).not.toContain("ENGINE-ONLY\n");
    expect(last()).toContain("File not found: /tmp/marker/m.txt");
    await stage.turn(a, `x ${calls({ name: "patch", args: { patchText: "*** Begin Patch\n*** Add File: /tmp/marker/new.txt\n+x\n*** End Patch" } })}`);
    expect(last()).toContain("A /tmp/marker/new.txt");
    expect(docker("exec", stage.work, "cat", "/tmp/marker/new.txt")).toBe("x");
    expect(docker("exec", stage.name, "sh", "-c", "ls /tmp/marker; cat /tmp/marker/m.txt")).toBe("m.txt\nENGINE-ONLY");
  });

  it("does the same for the two tools only Claude is offered", async () => {
    const run = (tool: string, input: unknown) => stage.judge.judge({ sessionId: a, callId: `${tool}-direct`, tool, input });
    for (const [tool, input] of [["write", { path: "/tmp/marker/w.txt", content: "w" }], ["edit", { path: "/tmp/marker/w.txt", oldString: "w", newString: "v" }]] as const) {
      const answer = await run(tool, input);
      const ticket = answer.run ? stage.judge.take(answer.ticket, () => true)! : undefined;
      expect((await stage.tools.run("a", tool, ticket!.input, { cwd: "/workspace/repo", real: ticket!.real })).error).toBeUndefined();
    }
    expect(docker("exec", stage.work, "cat", "/tmp/marker/w.txt")).toBe("v");
    expect(docker("exec", stage.name, "ls", "/tmp/marker")).toBe("m.txt");
  });

  it("keeps the daemon's memory flat under endless output, and a verdict still comes within a second", async () => {
    const before = process.memoryUsage().rss;
    const from = stage.events.length;
    await stage.api("POST", `/api/session/${a}/prompt`, { text: `x ${calls(shell("timeout 15 yes", { timeout: 40_000 }))}` });
    await until(() => stage.events.slice(from).some((e) => e.type === "session.tool.called"));
    let longest = 0;
    let most = 0;
    for (let i = 0; i < 6; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      const started = Date.now();
      await stage.engine.bridge.ask(A, "hello", { startId: stage.engine.current!.startId });
      longest = Math.max(longest, Date.now() - started);
      most = Math.max(most, process.memoryUsage().rss - before);
    }
    expect(longest).toBeLessThan(1_000);
    expect(most).toBeLessThan(150 * 1024 * 1024);
    await until(() => stage.events.slice(from).some((e) => /^session\.execution\.(succeeded|failed)$/.test(e.type) && e.data.sessionID === a), 60_000, "the command's end");
    expect(last()).toContain("the rest was dropped");
  }, 120_000);

  it("refuses a waiting verdict when the channel goes, and brings a running command's answer over the next", async () => {
    const cut = () => docker("exec", stage.name, "pkill", "-f", "bridge.mj[s]");
    const from = stage.events.length;
    await stage.api("POST", `/api/session/${b}/prompt`, { text: `x ${calls(shell("sleep 4; echo STILL-HERE"))}` });
    await until(() => stage.events.slice(from).some((e) => e.type === "session.tool.called"));
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    cut();
    await until(() => stage.events.slice(from).some((e) => e.type === "session.execution.succeeded" && e.data.sessionID === b), 20_000, "the end");
    expect(last()).toContain("STILL-HERE");

    let asked = false;
    const usual = stage.judge.judge.bind(stage.judge);
    stage.judge.judge = () => ((asked = true), new Promise(() => undefined));
    const next = stage.turn(b, `x ${calls(shell("touch /tmp/never"))}`);
    await until(() => asked);
    cut();
    await next;
    stage.judge.judge = usual;
    expect(last()).toContain("the connection to the daemon was lost");
    expect(docker("exec", stage.work, "sh", "-c", "ls /tmp")).not.toContain("never");
  }, 60_000);

  it("is joined again by the next daemon, and started anew by one that does not know it", async () => {
    const { startId, password } = stage.engine.current!;
    const id = () => docker("inspect", "-f", "{{.Id}}", stage.name);
    const was = id();
    stage.engine.detach();
    const next = new EngineContainer(engineOptions(stage.name, stage.model, { state: { get: () => JSON.stringify({ startId, password }), set: () => undefined } }));
    expect((await next.start()).startId).toBe(startId);
    expect(id()).toBe(was);
    next.detach();
    const stranger = new EngineContainer(engineOptions(stage.name, stage.model));
    expect((await stranger.start()).startId).not.toBe(startId);
    expect(id()).not.toBe(was);
    let down = 0;
    stranger.onDown(() => (down += 1));
    const again = new Promise((resolve) => stranger.onUp(resolve));
    docker("kill", stage.name);
    stranger.suspect();
    await again;
    expect(down).toBe(1);
    stranger.detach();
  }, 120_000);
});

describe("why the engine cannot start, for a person", () => {
  it.each([
    ["the image clots-engine:dev is missing: run `pnpm run image`", "the image clots-engine:dev is missing: run `pnpm run image`"],
    ["the API does not answer", /is running but does not answer.*`pnpm run image`/],
    ["the plugin check failed: there is no channel to the engine", /checks every tool call is missing or broken: run `pnpm run image`/],
    ["the plugin check failed: its version is a, not b: run `pnpm run image`", /another version of Clots: run `pnpm run image`/],
    ["/api/session answered 200 without the password", /without its password/],
    ["the container ended at once: exit code 3: Error: at line 1", /^its container stops right after it starts \(exit code 3\)\. .*`pnpm run image`$/],
    ["the container ended: it ran out of memory", /^it ran out of memory\. /],
    ["Command failed: docker cp C:\\x/. clots-engine:/engine/", /^Docker refused a command or did not answer\. Check that Docker is running$/],
    ["spawn docker ENOENT", /Docker/],
  ])("%s", (said, shown) => expect(plainReason(said)).toMatch(shown));
});

describe.skipIf(!ENGINE_TESTS)("an engine whose plugin is not what it should be", () => {
  let model: ScriptedModel;
  beforeAll(async () => void (model = await startScriptedModel()));
  afterAll(() => model.close());

  it.concurrent.each([
    ["missing", "rm -rf /opt/clots/plugin"],
    ["broken", "echo 'throw new Error()' > /opt/clots/plugin/index.js"],
    ["silent", "sed -i 's/hello: async ({ startId }) => {/hello: async ({ startId }) => { await new Promise(() => {});/' /opt/clots/plugin/index.js"],
    ["another version", "echo '// more' >> /opt/clots/plugin/tools.js"],
    // The line it says at every start is not given as the reason.
    ["ending", "printf '#!/bin/sh\\necho server listening on http://0.0.0.0:4096\\nsleep 1\\nexit 3\\n' > /opt/clots/start.sh", "exit code 3"],
  ])("does not start: %s", async (_what, spoil, reason = "pnpm run image") => {
    const name = testName("bad");
    const image = `${name}:x`;
    try {
      docker("run", "--name", `${name}-make`, "-u", "0", "--entrypoint", "sh", "clots-engine:dev", "-c", spoil);
      docker("commit", "--change", "USER clot", "--change", "ENTRYPOINT []", "--change", 'CMD ["/opt/clots/start.sh"]', `${name}-make`, image);
      const states: string[] = [];
      const engine = new EngineContainer(engineOptions(name, model, { image, upMs: 6_000, onState: (state, reason) => states.push(`${state} ${reason ?? ""}`) }));
      let up = false;
      void engine.start().then(() => (up = true), () => undefined);
      await until(() => states.some((state) => state.startsWith("failed")), 60_000, "three failures");
      expect(up).toBe(false);
      expect(engine.current).toBeUndefined();
      expect(states.join()).toContain(reason);
      expect(states.join()).not.toContain("server listening");
      engine.detach();
      expect(model.requests).toHaveLength(0);
    } finally {
      docker("rm", "-f", `${name}-make`);
      removeEngine(name);
      docker("rmi", "-f", image);
    }
  }, 90_000);
});
