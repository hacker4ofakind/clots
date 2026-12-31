import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ClotTools, patternSource, type FileOp } from "../../src/engine/clot-tools.js";
import { globMatch } from "@clots/ui-api-schemas";
// @ts-expect-error a plain module of the Clot image
import { checkUrl, isPublic, toMarkdown } from "../../docker/clot-tools.mjs";

describe("patterns a search leaves out", () => {
  it.each([["/a/secrets/**", "/a/secrets/x/y", true], ["/a/secrets/**", "/a/secrets", true], ["/a/secrets/**", "/a/secretsx", false], ["**/.env", "/a/b/.env", true], ["/a/*.ts", "/a/x.ts", true], ["/a/*.ts", "/a/b/x.ts", false], ["/a/(b)+.c", "/a/(b)+.c", true]])("%s and %s", (pattern, file, matches) => {
    expect(new RegExp(patternSource(pattern)).test(file)).toBe(matches);
    if (!pattern.endsWith("/**")) expect(globMatch(pattern, file, { sep: "/" })).toBe(matches);
  });
});

describe("webfetch's addresses", () => {
  it.each(["127.0.0.1", "10.1.2.3", "172.17.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::", "x"])("keeps from %s", (address) => expect(isPublic(address)).toBe(false));
  it.each(["93.184.216.34", "1.1.1.1", "2606:4700::1111"])("lets %s through", (address) => expect(isPublic(address)).toBe(true));
  it.each(["file:///etc/passwd", "ftp://x.test", "http://localhost/", "http://LOCALHOST:9222/", "http://a.localhost/", "http://intranet/", "http://127.1/", "http://0x7f.1/", "http://2130706433/", "http://[::1]/", "http://[::ffff:7f00:1]/", "http://127.0.0.1./", "http://me:pw@example.com/", "http://host.docker.internal/", "nonsense"])("refuses %s", (url) => expect(() => checkUrl(url)).toThrow());
  it("turns a page into Markdown", () => {
    expect(toMarkdown('<head><title>x</title></head><h1>Hi &amp; bye</h1><script>bad()</script><p>A <a href="/b">link</a></p><ul><li>one</li><li>two</li></ul><pre><code>a  &lt;b\n  c</code></pre>', "https://x.test/a")).toBe("# Hi & bye\n\nA [link](https://x.test/b)\n\n- one\n- two\n\n```\na  <b\n  c\n```");
  });
});

describe("what a container says of its skills", () => {
  const answering = (items: object[]) => new ClotTools(() => [process.execPath, "-e", `require("readline").createInterface({input:process.stdin}).on("line",(l)=>console.log(JSON.stringify({id:JSON.parse(l).id,result:{items:${JSON.stringify(items)}}})))`]);
  const item = (more: object) => ({ kind: "skill", prefix: "", name: "ok", folder: "/f", text: "t", ...more });
  const collect = async (items: object[]) => {
    const tools = answering(items);
    try {
      return await tools.collect("x", [{ root: "/r", prefix: "" }]);
    } finally {
      tools.close();
    }
  };
  it("is held to names that lead nowhere, and to what was asked for", async () => {
    expect(await collect([item({}), item({ prefix: "../../" })])).toHaveLength(1);
    for (const name of ["../../x", "a/b", "a\\b", "..", ""]) await expect(collect([item({ name })])).rejects.toThrow();
  });
});

/** The helper as it runs: in a container of the Clot image, made for this test and removed. */
describe.skipIf(!process.env.CLOTS_ENGINE_TESTS)("the helper in a container", () => {
  const NAME = `clots-test-tools-${process.pid}`;
  const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" });
  const sh = (script: string) => docker("exec", NAME, "bash", "-c", script);
  const tools = new ClotTools(() => ["docker", "exec", "-i", "-u", "clot", NAME, "node", "/tmp/clot-tools.mjs"]);
  const run = (op: FileOp, input: unknown, hidden?: string[]) => tools.run("x", op, input, { cwd: "/workspace", hidden });
  const text = async (op: FileOp, input: unknown, hidden?: string[]) => {
    const answer = await run(op, input, hidden);
    return answer.error === undefined ? (answer.content as string) : `ERROR ${answer.error}`;
  };
  const hex = (file: string) => sh(`od -An -c ${file} | tr -s ' '`);

  beforeAll(() => {
    docker("run", "-d", "--rm", "--init", "--name", NAME, "clots-clot:dev", "sleep", "600");
    docker("cp", fileURLToPath(new URL("../../docker/clot-tools.mjs", import.meta.url)), `${NAME}:/tmp/clot-tools.mjs`);
  }, 60_000);
  afterAll(() => {
    tools.close();
    docker("rm", "-f", NAME);
  });

  it("reads pages, folders, the end of a file and what is not there", async () => {
    sh("cd /workspace && printf 'one\\r\\ntwo\\n\\n' > a.txt && mkdir -p dir/sub && touch dir/f && seq 1 5000 > long.txt && printf '\\0\\1' > bin");
    expect(await text("read", { path: "a.txt" })).toBe("Read file a.txt, lines 1-3\n1: one\n2: two\n3: ");
    expect(await text("read", { path: "dir" })).toBe("Read directory dir, entries 1-2\nsub/\nf");
    const long = await text("read", { path: "long.txt" });
    expect(long).toContain("Read file long.txt, lines 1-2000\n1: 1\n");
    expect(long).toMatch(/2000: 2000\n\[Output truncated. Continue reading with offset: 2001\]$/);
    expect(await text("read", { path: "long.txt", offset: 4999 })).toBe("Read file long.txt, lines 4999-5000\n4999: 4999\n5000: 5000");
    expect(await text("read", { path: "long.txt", offset: 10, limit: 2 })).toBe("Read file long.txt, lines 10-11\n10: 10\n11: 11\n[Output truncated. Continue reading with offset: 12]");
    expect(await text("read", { path: "long.txt", offset: -2 })).toBe("Read file long.txt, lines 4999-5000\n4999: 4999\n5000: 5000");
    expect(await text("read", { path: "a.txt", offset: 9 })).toContain("(offset 9 is past the end; the file has 3 lines)");
    expect(await text("read", { path: "bin" })).toBe("ERROR Cannot read binary file: bin");
    expect(await text("read", { path: "a.md" })).toBe("ERROR File not found: a.md\n\nDid you mean one of these?\na.txt");
    expect(await text("read", { path: "no/such/x" })).toContain("The folder /workspace/no does not exist. The nearest folder that does is /workspace.");
  });

  it("shows the beginning of a line too long for a page, and goes on after it", async () => {
    sh("cd /workspace && { echo first; head -c 300000 /dev/zero | tr '\\0' x; echo; echo last; } > wide.txt");
    expect(await text("read", { path: "wide.txt" })).toBe("Read file wide.txt, lines 1-1\n1: first\n[Output truncated. Continue reading with offset: 2]");
    expect(await text("read", { path: "wide.txt", offset: 2 })).toMatch(/^Read file wide.txt, line 2\n2: \[line 2 is 293 KB; only its first 2,000 characters are shown below\]\nx{2000}\n\[Output truncated. Continue reading with offset: 3\]$/);
    expect(await text("read", { path: "wide.txt", offset: 3 })).toContain("3: last");
  });

  it("returns a PNG as an image", async () => {
    sh("cd /workspace && printf '\\x89PNG\\r\\n\\x1a\\nrest' > p.png");
    expect((await run("read", { path: "p.png" })).content).toMatchObject([{ type: "text" }, { type: "file", mime: "image/png", uri: expect.stringMatching(/^data:image\/png;base64,iVBORw0KGgpyZXN0$/) }]);
  });

  it("changes only the edited lines of a CRLF file, and keeps its byte-order mark, mode and links", async () => {
    sh("cd /workspace && printf '\\xef\\xbb\\xbfa\\r\\nb\\r\\nc\\nd\\r\\n' > crlf.txt && chmod 755 crlf.txt && ln -sf crlf.txt link.txt");
    expect(await text("edit", { path: "link.txt", oldString: "a\nb\nc", newString: "a\nB\nnew\nc" })).toContain("Edited /workspace/link.txt (1 replacement)");
    expect(hex("/workspace/crlf.txt")).toBe(hexOf("357 273 277 a \\r \\n B \\r \\n n e w \\r \\n c \\n d \\r \\n"));
    expect(sh("cd /workspace && stat -c %a crlf.txt && readlink link.txt && ls -a | grep -c tmp || true")).toBe("755\ncrlf.txt\n0\n");
  });
  const hexOf = (line: string) => ` ${line}`.replace(/((?: \S+){16})/g, "$1\n").replace(/\n?$/, "\n");

  it("says of an edit with no match or two which it is, and changes nothing", async () => {
    sh("cd /workspace && printf 'const alpha = 1;\\nx\\nx\\n' > e.txt");
    expect(await text("edit", { path: "e.txt", oldString: "const alpha = 1;\nconst beta = 2;", newString: "y" })).toMatch(/^ERROR Could not find oldString in e.txt[\s\S]*The closest lines in the file:\n1: const alpha = 1;$/);
    expect(await text("edit", { path: "e.txt", oldString: "x", newString: "y" })).toContain("ERROR Found 2 matches for oldString");
    expect(sh("cat /workspace/e.txt")).toBe("const alpha = 1;\nx\nx\n");
    expect(await text("edit", { path: "e.txt", oldString: "x", newString: "y", replaceAll: true })).toContain("(2 replacements)");
  });

  it("lands ten edits of one file made at once, through a link too", async () => {
    sh("cd /workspace && seq -f 'line-%g.' 1 10 > ten.txt && ln -sf ten.txt ten-link.txt");
    await Promise.all(Array.from({ length: 10 }, (_, i) => run("edit", { path: i % 2 ? "ten.txt" : "ten-link.txt", oldString: `line-${i + 1}.`, newString: `done-${i + 1}.` })));
    expect(sh("cat /workspace/ten.txt")).toBe(Array.from({ length: 10 }, (_, i) => `done-${i + 1}.\n`).join(""));
  });

  it("applies a patch whole or not at all", async () => {
    sh("cd /workspace && rm -rf p && mkdir p && printf 'one\\ntwo\\nthree\\n' > p/a && printf 'old\\n' > p/b && printf 'x\\r\\ny\\r\\n' > p/c");
    const patch = (...lines: string[]) => ({ patchText: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") });
    expect(await text("patch", patch("*** Add File: p/new", "+n", "*** Update File: p/a", "@@", "-nothing", "+x"))).toContain("Failed to find expected lines");
    expect(sh("ls /workspace/p")).toBe("a\nb\nc\n");
    expect(await text("patch", patch("*** Add File: p/deep/new", "+n", "*** Update File: p/a", "@@ one", "-two", "+2", "*** Update File: p/c", "@@", " x", "+between", " y", "*** Update File: p/b", "*** Move to: p/moved", "@@", "-old", "+fresh"))).toBe(
      "Success. Updated the following files:\nA /workspace/p/deep/new\nM /workspace/p/a\nM /workspace/p/c\nM /workspace/p/moved",
    );
    expect(sh("cd /workspace/p && cat deep/new a moved && ls && od -An -c c | tr -s ' '")).toBe("n\none\n2\nthree\nfresh\na\nc\ndeep\nmoved\n x \\r \\n b e t w e e n \\r \\n y \\r \\n\n");
    expect(await text("patch", patch("*** Delete File: p/a", "*** Delete File: p/none"))).toContain("file does not exist");
    expect(await text("patch", patch("*** Delete File: p/a"))).toContain("D /workspace/p/a");
    sh("cd /workspace/p && printf 'one\\ntwo\\n' > both && ln -s both alias && printf 'run\\n' > run.sh && chmod 755 run.sh");
    expect(await text("patch", patch("*** Update File: p/both", "@@", "-one", "+1", "*** Update File: p/alias", "@@", "-two", "+2"))).toContain("are the same file");
    expect(sh("cat /workspace/p/both")).toBe("one\ntwo\n");
    expect(await text("patch", patch("*** Update File: p/run.sh", "*** Move to: p/ran.sh", "@@", "-run", "+ran"))).toContain("Success");
    expect(sh("stat -c %a /workspace/p/ran.sh")).toBe("755\n");
  });

  it("finds files and text as ripgrep does, and leaves out what a rule hides", async () => {
    sh("cd /workspace && rm -rf s && mkdir -p s/.hid s/sub && echo needle > s/a.ts && echo needle > s/sub/.env && echo Needle > s/sub/b.js && echo needle > s/.hid/c.ts");
    expect(await text("glob", { pattern: "**/*.ts", path: "s" })).toBe("/workspace/s/a.ts");
    expect((await text("glob", { pattern: "**/*.ts", path: "s", hidden: true })).split("\n").sort()).toEqual(["/workspace/s/.hid/c.ts", "/workspace/s/a.ts"]);
    expect(await text("glob", { pattern: "*.none", path: "s" })).toBe("No files found");
    expect(await text("glob", { pattern: "[", path: "s" })).toContain("ERROR Invalid glob");
    const all = await text("grep", { pattern: "needle", path: "s" });
    expect(all).toContain("Found 3 matches");
    expect(all).toContain("/workspace/s/a.ts:\n  Line 1: needle");
    expect(await text("grep", { pattern: "needle", path: "s" }, ["**/.env"])).not.toContain(".env");
    expect(await text("grep", { pattern: "needle", path: "s/sub/b.js", caseSensitive: false })).toContain("Found 1 matches");
    expect(await text("grep", { pattern: "(", path: "s" })).toContain("ERROR Invalid regex pattern");
    expect(await text("grep", { pattern: "needle", path: "s", limit: 1 })).toContain("(Results are truncated: showing first 1 results.");
  });

  it("leaves a hidden file out of a search that comes to it through a link", async () => {
    sh("cd /workspace && mkdir -p keys && echo needle > keys/k.txt && ln -sfn keys door && ln -sf keys/k.txt klink");
    const hidden = ["/workspace/keys/**"];
    expect(await text("grep", { pattern: "needle", path: "door" }, hidden)).toBe("No matches found");
    expect(await text("grep", { pattern: "needle", path: "klink" }, hidden)).toBe("No matches found");
    expect(await text("glob", { pattern: "*.txt", path: "door" }, hidden)).toBe("No files found");
    expect(await text("glob", { pattern: "*.txt", path: "door" })).toBe("/workspace/door/k.txt");
  });

  it("refuses a path that leads elsewhere than when it was judged", async () => {
    sh("cd /workspace && echo a > judged && echo b > swapped && ln -sf swapped moved");
    const real: [string, string][] = [["/workspace/moved", "/workspace/judged"]];
    const at = { cwd: "/workspace", real };
    for (const [op, input] of [["read", { path: "moved" }], ["write", { path: "moved", content: "x" }], ["edit", { path: "moved", oldString: "b", newString: "c" }], ["grep", { pattern: "b", path: "moved" }]] as const) expect((await tools.run("x", op, input, at)).error).toContain("leads somewhere else");
    expect(sh("cat /workspace/swapped")).toBe("b\n");
  });

  it("follows links for the lock, those of a file that is not there yet too", async () => {
    sh("cd /workspace && mkdir -p real && ln -sfn real via");
    expect(await tools.resolve("x", "/workspace/via/new.txt")).toBe("/workspace/real/new.txt");
  });

  it("finds the instructions nearer than the repository's root", async () => {
    sh("cd /workspace && mkdir -p r/x/y && echo root > r/CLAUDE.md && echo x > r/x/CLAUDE.md && echo no > r/x/AGENTS.md && echo y > r/x/y/AGENTS.md");
    expect(await tools.instructions("x", "/workspace/r/x/y/file.ts", "/workspace/r")).toEqual([{ path: "/workspace/r/x/CLAUDE.md", text: "x\n" }, { path: "/workspace/r/x/y/AGENTS.md", text: "y\n" }]);
  });

  it("refuses the browser's port and a redirect to the machine itself", async () => {
    expect(await text("webfetch", { url: "http://127.0.0.1:9222/json" })).toContain("local or private address");
    expect(await text("webfetch", { url: "http://localtest.me/" })).toMatch(/local or private address|Unable to fetch/);
  });

  it("fails the call a killed helper was at, and serves the next", async () => {
    sh("echo ok > /workspace/after.txt");
    await text("read", { path: "after.txt" });
    sh("pkill -STOP -f '[c]lot-tools.mjs'");
    const slow = text("read", { path: "after.txt" });
    sh("pkill -9 -f '[c]lot-tools.mjs' || true");
    expect(await slow).toContain("ERROR The helper in the Clot's container ended");
    expect(await text("read", { path: "after.txt" })).toContain("1: ok");
  });

  it("stops a call", async () => {
    const abort = new AbortController();
    const answer = tools.run("x", "grep", { pattern: "x", path: "/proc" }, { cwd: "/workspace" }, abort.signal);
    abort.abort();
    expect((await answer).error).toBe("The call was stopped.");
  });
});
