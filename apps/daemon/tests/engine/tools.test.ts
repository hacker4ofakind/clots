import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { calls, docker, ENGINE_TESTS, freeWorker, shell, startStage, startWork, until, type Stage } from "../helpers/engine.js";

const FOLDER = "/engine/clots/a/workers";

describe.skipIf(!ENGINE_TESTS)("tools of a session, from the model to the Clot's container", { timeout: 60_000 }, () => {
  let stage: Stage;
  let ids = 0;
  beforeAll(async () => {
    stage = await startStage();
    startWork(stage.work);
    await stage.engine.start();
    await stage.listen();
  }, 120_000);
  afterAll(() => stage?.end(), 60_000);

  const long = Array.from({ length: 6_000 }, (_, n) => `row ${n}`).join("\n");
  /** A session of its own for each test, so that they can run beside each other. */
  const open = async () => {
    const id = await stage.session(FOLDER, freeWorker("a", { callTool: async (name) => ({ content: name.endsWith("long") ? long : "short" }) }));
    const mine = () => stage.model.requests.filter((r) => JSON.stringify(r.body).includes(tag));
    const tag = `tag-${(ids += 1)}-end`;
    return { id, tag, run: (text: string, ms?: number) => stage.turn(id, `${tag} ${text}`, ms), results: () => mine().at(-1)!.results.join("\n"), /** What was said, without the instructions before it. */
      body: () => JSON.stringify(mine().at(-1)!.body.input.filter((item: { role?: string }) => item.role !== "developer" && item.role !== "system")) };
  };
  const sh = (script: string) => docker("exec", stage.work, "bash", "-c", script);
  const alive = (line: string) => docker("exec", stage.work, "sh", "-c", "for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null; echo; done").split("\n").filter((one) => one.trim() === line).length;

  it("finds nothing behind a link to the engine's sign-in", async () => {
    sh("ln -sfn /engine/data/opencode /workspace/repo/login");
    const s = await open();
    await s.run(calls({ name: "read", args: { path: "login" } }, { name: "read", args: { path: "/engine/data" } }));
    expect(s.results().match(/File not found/g)).toHaveLength(2);
  });

  it("brings streams, exit code and awkward text through, and never names the relay", async () => {
    const s = await open();
    await s.run(calls(shell("echo \"it's $(echo sub)\"\necho err >&2; exit 3"), shell("true"), shell("pwd", { workdir: "/tmp" })));
    expect(s.results()).toContain("it's sub");
    expect(s.results()).toContain("err");
    expect(s.results()).toContain("Exit code: 3");
    expect(s.results()).toContain("/tmp");
    expect(s.body()).not.toMatch(/relay|CLOTS_|\/engine\//);
  });

  it("keeps 5 MB of output where the result says", async () => {
    const s = await open();
    await s.run(calls(shell("seq 1 750000")));
    const file = /\/tmp\/clots-output\/[\w-]+\.log/.exec(s.results())![0];
    expect(sh(`sed -n '1p;$p' ${file}; wc -l < ${file}`)).toBe("1\n750000\n750000");
    expect(s.body()).not.toContain("/engine/");
    await s.run(calls({ name: "read", args: { path: file, offset: 700000, limit: 1 } }));
    expect(s.results()).toContain("700000: 700000");
  });

  it("cuts a long answer of the daemon's own tools the same way", async () => {
    docker("exec", stage.name, "mkdir", "-p", `${FOLDER}-own`);
    const spec = (name: string) => ({ name: `mcp__clots_worker__${name}`, description: name, input: { type: "object", properties: {} } });
    await stage.engine.ready(`${FOLDER}-own`, [spec("long"), spec("short")]);
    const id = await stage.session(`${FOLDER}-own`, freeWorker("a", { callTool: async (name) => ({ content: name.endsWith("long") ? long : "short" }) }));
    await stage.turn(id, `own-tools ${calls({ name: "mcp__clots_worker__long", args: {} }, { name: "mcp__clots_worker__short", args: {} })}`);
    const request = stage.model.requests.filter((r) => r.prompt.includes("own-tools")).at(-1)!;
    expect(request.tools).toContain("mcp__clots_worker__long");
    const said = request.results.join("\n");
    expect(said).toContain("This answer was cut: it has 6000 lines");
    const file = /\/tmp\/clots-output\/[\w-]+\.log/.exec(said)![0];
    expect(sh(`tail -n 1 ${file}`)).toBe("row 5999");
    expect(said).toContain("short");
  });

  it("shows the instructions of a folder once, with the first file read in it", async () => {
    sh("cd /workspace/repo && mkdir -p pkg/deep && echo 'BE-KIND' > pkg/CLAUDE.md && echo one > pkg/deep/1 && echo two > pkg/deep/2 && echo ROOT > CLAUDE.md");
    const s = await open();
    await s.run(calls({ name: "read", args: { path: "pkg/deep/1" } }));
    expect(s.results()).toContain("BE-KIND");
    expect(s.results()).not.toContain("ROOT");
    await s.run(calls({ name: "read", args: { path: "pkg/deep/2" } }));
    expect(s.results()).not.toContain("BE-KIND");
  });

  it("returns a PNG as an image", async () => {
    sh("echo iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC | base64 -d > /workspace/repo/p.png");
    const s = await open();
    await s.run(calls({ name: "read", args: { path: "p.png" } }));
    expect(s.body()).toMatch(/data:image\/png;base64,iVBORw0KGgo/);
  });

  it("leaves nothing of a command when the turn is stopped", async () => {
    const s = await open();
    await stage.api("POST", `/api/session/${s.id}/prompt`, { text: calls(shell("sleep 641 & sleep 642")) });
    await until(() => alive("sleep 641") + alive("sleep 642") === 2);
    await stage.api("POST", `/api/session/${s.id}/interrupt`);
    await until(() => alive("sleep 641") + alive("sleep 642") === 0, 10_000, "their end");
  });

  it("ends a command when its relay is killed", async () => {
    const s = await open();
    const turn = s.run(calls(shell("sleep 651")));
    await until(() => alive("sleep 651") === 1);
    docker("exec", stage.name, "pkill", "-9", "-f", "relay.mj[s]");
    await turn;
    await until(() => alive("sleep 651") === 0, 10_000, "its end");
  });

  it("goes on with a command that outlasts its time limit, and the model answers with its result", async () => {
    const s = await open();
    const from = stage.events.length;
    await s.run(calls(shell("sleep 6; echo LATE-RESULT", { timeout: 2_000 })));
    expect(s.results()).toContain("moved to the background");
    await until(() => stage.events.slice(from).filter((e) => e.type === "session.execution.succeeded" && e.data.sessionID === s.id).length === 2, 20_000, "the second answer");
    expect(s.body()).toContain("LATE-RESULT");
    expect(s.body()).not.toMatch(/relay|\/engine\//);
  });

  it("says of a command put in the background that it ends with the turn, and a dev server does not hold the turn", async () => {
    const s = await open();
    const from = Date.now();
    await s.run(calls(shell("sleep 661", { background: true })));
    expect(Date.now() - from).toBeLessThan(15_000);
    expect(s.results()).toContain("is stopped when you end your reply");
    expect(s.results()).not.toContain("You will be notified automatically");
    await stage.shell.killTurn("a", "w-a");
    expect(alive("sleep 661")).toBe(0);
  });

  it("does not follow a public site to a private address", async () => {
    // The helper's own way out: a name that resolves to loopback is a site that leads there.
    const server = http.createServer((_req, res) => res.writeHead(302, { location: "http://127.0.0.1:9222/json" }).end());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const s = await open();
    await s.run(calls({ name: "webfetch", args: { url: "http://127.0.0.1:9222/json" } }, { name: "webfetch", args: { url: `http://host.docker.internal:${(server.address() as { port: number }).port}/` } }));
    server.close();
    expect(s.results().match(/local or private address/g)).toHaveLength(2);
  });
});
