import { describe, expect, it, vi } from "vitest";
import { browserToolList } from "../src/agent/browser-tool-list.js";
import { McpStatusCache, mcpDecision } from "../src/agent/runner.js";
import { WORKER_TOOL_PREFIX, WORKER_TOOL_SERVER } from "../src/agent/tool-server.js";
import { type ActionContext, type BrowserToolsDeps, BrowserTools, DRY_RUN_NOTE, ASKED_NOTE, PASSWORD_REFUSAL, USER_HAS_CONTROL, isCheckedKey, isRefusedUploadPath, normalizeUrl } from "../src/browser/tools.js";
import { browserActivityLine, activityLine } from "../src/conversation/activity-lines.js";

/** A locator that answers like a page element: what `evaluate` returns picks the element's kind. */
function fakeLocator(o: { role?: string; name?: string; field?: { editable: boolean; secret: boolean }; form?: unknown } = {}) {
  const calls: string[] = [];
  const loc: Record<string, unknown> = {
    calls,
    locator: () => ({ count: async () => 0, first: () => loc }),
    first: () => loc,
    ariaSnapshot: async () => `- ${o.role ?? "button"} "${o.name ?? "Send"}" [ref=e5]`,
    evaluate: async (fn: (n: unknown) => unknown) => {
      const src = String(fn);
      if (src.includes("form.elements")) return o.form ?? null;
      if (src.includes("editable")) return o.field ?? { editable: true, secret: false };
      return { url: "https://shop.test/cart", tag: "button", role: o.role ?? "button", name: o.name ?? "Send" };
    },
    fill: async (t: string) => void calls.push(`fill:${t}`),
    click: async () => void calls.push("click"),
    press: async (k: string) => void calls.push(`press:${k}`),
    selectOption: async (values: string[]) => void calls.push(`select:${values.join(",")}`),
  };
  return loc as never as { calls: string[] } & import("playwright-core").Locator;
}

function fakePage(loc: ReturnType<typeof fakeLocator>) {
  return {
    getByRef: () => loc,
    url: () => "https://shop.test/cart",
    isClosed: () => false,
    getByRole: () => loc,
    title: async () => "Cart",
    waitForLoadState: async () => undefined,
    goto: vi.fn(async () => undefined),
    screenshot: async () => Buffer.from("png"),
    context: () => ({ newCDPSession: async () => ({ send: async () => ({ data: Buffer.from("jpg").toString("base64") }), detach: async () => undefined }) }),
    on: () => undefined,
  } as never as import("playwright-core").Page;
}

function setup(o: { loc?: ReturnType<typeof fakeLocator>; refuse?: string; decide?: BrowserToolsDeps["decide"]; askAction?: BrowserToolsDeps["askAction"]; tabBusy?: BrowserToolsDeps["tabBusy"]; userClosed?: { title: string; url: string }[] } = {}) {
  const loc = o.loc ?? fakeLocator();
  const page = fakePage(loc);
  const lines: { icon: string; text: string }[] = [];
  const execs: { args: string[]; input?: Buffer }[] = [];
  const owned = ["t1", "t2"];
  const manager = {
    on: () => () => undefined,
    use: async (_c: string, _caller: unknown, fn: (a: unknown) => Promise<unknown>) => fn({ page, tabId: "t1", lost: [], userClosed: o.userClosed ?? [] }),
    frameAvailable: vi.fn(),
    shownTab: () => "t1",
    pageOf: () => page,
    pages: () => [{ id: "t1", owner: "w1", ownerLabel: "Fix it", page }],
    switchTab: () => true,
    ownerTabs: () => [...owned],
    closeTab: vi.fn(async (_clot: string, id: string) => {
      const at = owned.indexOf(id);
      if (at < 0) return false;
      owned.splice(at, 1);
      return true;
    }),
  };
  const tools = new BrowserTools({
    manager: manager as never,
    exec: async (_clot, args, input) => {
      execs.push({ args, input });
      return "/home/clot/checks/w1/01-home.png\n";
    },
    say: (_c, line) => void lines.push(line),
    refuse: () => o.refuse,
    decide: o.decide,
    askAction: o.askAction,
    tabBusy: o.tabBusy,
  });
  const worker = tools.for("graphite", { kind: "worker", id: "w1", title: "Fix it" });
  return { tools, worker, lines, execs, loc, manager };
}

const names = (list: { name: string }[]) => list.map((t) => t.name).sort();

describe("which tools each caller gets", () => {
  const set = setup().worker;
  it("gives the main session exactly the read-only set, plus the intervention request and share_skill", () => {
    expect(names(browserToolList(set, { access: "main" }))).toEqual(
      ["ask_for_computer_intervention", "browser_back", "browser_forward", "browser_open", "browser_reload", "browser_resize", "browser_screenshot", "browser_scroll", "browser_snapshot", "share_skill"].sort(),
    );
  });

  it("gives a worker every browser tool but share_skill", () => {
    expect(names(browserToolList(set, { access: "worker" }))).toEqual(
      [
        "ask_for_computer_intervention", "browser_back", "browser_click", "browser_dialog", "browser_forward", "browser_open", "browser_press", "browser_reload", "browser_resize", "browser_screenshot",
        "browser_close_tab", "browser_scroll", "browser_select", "browser_snapshot", "browser_tab", "browser_tabs", "browser_type", "browser_upload",
      ].sort(),
    );
  });

  it("is admitted by the worker's MCP decision, which refuses other servers' tools", async () => {
    const o = { own: WORKER_TOOL_SERVER, status: new McpStatusCache(async () => [{ name: WORKER_TOOL_SERVER, scope: "dynamic", status: "connected" }] as never), granted: new Set<string>() };
    for (const t of browserToolList(set, { access: "worker" })) expect(await mcpDecision(`${WORKER_TOOL_PREFIX}${t.name}`, {}, o)).toEqual({ ok: true });
    expect((await mcpDecision("mcp__other__browser_click", {}, o))?.ok).toBe(false);
  });

  it("adds no tools when there is no browser", () => {
    expect(browserToolList(undefined, { access: "worker" })).toEqual([]);
  });
});

describe("browser_close_tab", () => {
  it("closes the given tab of the worker's own, and says how many are left", async () => {
    const { worker, manager, lines } = setup();
    expect(await worker.closeTab({ id: "t2" })).toBe("Closed tab t2. You have 1 tab left.");
    expect(manager.closeTab).toHaveBeenCalledWith("graphite", "t2", { kind: "worker", id: "w1", title: "Fix it" });
    expect(lines).toEqual([{ icon: "Tabs", text: "Closed a tab" }]);
  });

  it("closes the tab its tools act on when it gives no id, and says when none is left", async () => {
    const { worker } = setup();
    expect(await worker.closeTab({})).toBe("Closed tab t1. You have 1 tab left.");
    expect(await worker.closeTab({ id: "t2" })).toBe("Closed tab t2. You have no tabs now: the next browser tool opens a new one.");
  });

  it("refuses a tab that is not its own, and one an open ask holds", async () => {
    const { worker, manager } = setup({ tabBusy: (_c, id) => (id === "t2" ? "This tab is waiting for the user's answer." : undefined) });
    expect(await worker.closeTab({ id: "elsewhere" })).toBe("That is not one of your tabs.");
    expect(await worker.closeTab({ id: "t2" })).toMatch(/waiting for the user's answer/);
    expect(manager.closeTab).not.toHaveBeenCalled();
  });

  it("is refused while the user has control", async () => {
    const { worker, manager } = setup({ refuse: "the user has control of the browser" });
    expect(await worker.closeTab({ id: "t2" })).toBe("the user has control of the browser");
    expect(manager.closeTab).not.toHaveBeenCalled();
  });

  it("tells a worker whose tab the user closed, on its next tool call", async () => {
    const { worker } = setup({ userClosed: [{ title: "Docs", url: "https://example.com/docs" }] });
    expect(await worker.open({ url: "example.com" })).toContain("The user closed these tabs of yours: https://example.com/docs.");
  });
});

describe("browser_type", () => {
  it("refuses a password field with the fixed refusal and types nothing", async () => {
    const loc = fakeLocator({ field: { editable: true, secret: true } });
    const { worker } = setup({ loc });
    expect(await worker.type({ ref: "e1", text: "hunter2", target: "the password box" })).toBe(PASSWORD_REFUSAL);
    expect(loc.calls).toEqual([]);
  });

  it("refuses something that does not take text", async () => {
    const { worker } = setup({ loc: fakeLocator({ field: { editable: false, secret: false } }) });
    expect(await worker.type({ ref: "e1", text: "x", target: "the logo" })).toMatch(/does not take text/);
  });

  it("types into a field and does not press Enter without submit", async () => {
    const loc = fakeLocator();
    const { worker } = setup({ loc });
    expect(await worker.type({ ref: "e1", text: "hello", target: "the search box" })).toBe("Typed in the search box.");
    expect(loc.calls).toEqual(["fill:hello"]);
  });

  it("presses Enter for a newline or submit, and Enter goes through the checks", async () => {
    const loc = fakeLocator();
    const decide = vi.fn(async (_clot: string, i: { action: string }) => (i.action === "type" ? ({ go: true } as const) : ({ ask: "keyword" } as const)));
    const { worker } = setup({ loc, decide });
    const out = await worker.type({ ref: "e1", text: "hi", target: "the box", submit: true });
    expect(decide).toHaveBeenCalledWith("graphite", expect.objectContaining({ action: "enter" }));
    expect(out).toContain(ASKED_NOTE);
    expect(loc.calls).toEqual(["fill:hi"]);
  });
});

describe("checked actions", () => {
  it("performs a click that the checks let go, describing the element from the page, not from the model", async () => {
    const loc = fakeLocator({ role: "button", name: "Add to cart" });
    const decide = vi.fn(async () => ({ go: true as const }));
    const { worker } = setup({ loc, decide });
    expect(await worker.click({ ref: "e1", target: "the harmless link", intent: "browse" })).toMatch(/^Clicked the harmless link\./);
    expect(decide).toHaveBeenCalledWith("graphite", expect.objectContaining({ url: "https://shop.test/cart", element: { role: "button", name: "Add to cart", isLink: false }, dryRun: false }));
    expect(loc.calls).toEqual(["click"]);
  });

  it("gives the checks the form an Enter would submit, with its submit button and fields", async () => {
    const form = { submitName: "Post comment", fields: [{ name: "Comment", type: "textarea", value: "hi" }, { name: "Password", type: "password", value: "" }] };
    const decide = vi.fn(async () => ({ go: true as const }));
    const { worker } = setup({ loc: fakeLocator({ form }), decide });
    await worker.type({ ref: "e1", text: "hi", target: "the comment box", submit: true });
    expect(decide).toHaveBeenCalledWith("graphite", expect.objectContaining({ action: "enter", form }));
  });

  it("gives no form for a plain click", async () => {
    const decide = vi.fn(async () => ({ go: true as const }));
    const { worker } = setup({ loc: fakeLocator({ form: { submitName: "x", fields: [] } }), decide });
    await worker.click({ ref: "e1", target: "x", intent: "y" });
    expect((decide.mock.calls[0] as unknown[])[1]).not.toHaveProperty("form");
  });

  it("hands the ask component what it needs to look again, a picture, and the page it was asked about", async () => {
    const askAction = vi.fn(async (_a: ActionContext) => "Asked the user.");
    const { worker } = setup({ decide: async () => ({ ask: "keyword" }), askAction });
    await worker.click({ ref: "e1", target: "Send", intent: "send a message" });
    const a = askAction.mock.calls[0]![0];
    expect(a.pageKey).toBe("https://shop.test/cart");
    expect(typeof a.again).toBe("function");
    expect(typeof a.shot).toBe("function");
  });

  it("refuses every tool on a tab an ask holds, but not choosing another of its own tabs", async () => {
    const loc = fakeLocator();
    const { worker } = setup({ loc, tabBusy: () => "This tab is waiting for the user's answer." });
    expect(await worker.click({ ref: "e1", target: "x", intent: "y" })).toMatch(/waiting for the user's answer/);
    expect(await worker.open({ url: "example.com" })).toMatch(/waiting for the user's answer/);
    expect(await worker.snapshot({})).toMatch(/waiting for the user's answer/);
    expect(await worker.tab({ id: "t2" })).toBe("Switched to tab t2.");
    expect(loc.calls).toEqual([]);
  });

  it("does not click when the checks say ask, and tells the worker to end its turn", async () => {
    const loc = fakeLocator();
    const { worker } = setup({ loc, decide: async () => ({ ask: "reviewer", reason: "looks like a purchase" }) });
    expect(await worker.click({ ref: "e1", target: "Confirm order", intent: "buy" })).toBe(ASKED_NOTE);
    expect(loc.calls).toEqual([]);
  });

  it("hands an ask to the ask component with a way to perform the click later", async () => {
    const loc = fakeLocator();
    const askAction = vi.fn(async (_a: ActionContext) => "Asked the user.");
    const { worker } = setup({ loc, decide: async () => ({ ask: "keyword" }), askAction });
    await worker.click({ ref: "e1", target: "Send", intent: "send a message" });
    const a = askAction.mock.calls[0]![0];
    expect(a).toMatchObject({ clot: "graphite", ref: "e1", action: "click", target: "Send", tabId: "t1" });
    expect(loc.calls).toEqual([]);
    await a.perform();
    expect(loc.calls).toEqual(["click"]);
  });

  it("returns the dry-run text and clicks nothing", async () => {
    const loc = fakeLocator();
    const { tools } = setup({ loc, decide: async () => ({ dryRun: true }) });
    const worker = tools.for("graphite", { kind: "worker", id: "w1", title: "Fix it" }, { dryRun: true });
    expect(await worker.click({ ref: "e1", target: "Send", intent: "send" })).toBe(DRY_RUN_NOTE);
    expect(loc.calls).toEqual([]);
  });

  it("says to take a fresh snapshot when the ref no longer resolves", async () => {
    const loc = fakeLocator();
    (loc as never as { ariaSnapshot: unknown }).ariaSnapshot = async () => {
      throw new Error("ref e9 not found");
    };
    (loc as never as { click: unknown }).click = async () => {
      throw new Error("Error: ref e9 not found");
    };
    const { worker } = setup({ loc });
    expect(await worker.click({ ref: "e9", target: "Old button", intent: "x" })).toMatch(/take a fresh snapshot/i);
  });
});

describe("actions only the permission rules check", () => {
  const act = {
    type: (w: ReturnType<typeof setup>["worker"]) => w.type({ ref: "e1", text: "hello", target: "the box", submit: true }),
    select: (w: ReturnType<typeof setup>["worker"]) => w.select({ ref: "e1", values: ["a"], target: "the list" }),
    upload: (w: ReturnType<typeof setup>["worker"]) => w.upload({ ref: "e1", paths: ["/home/clot/a.png"], target: "the picker" }),
  };

  it.each(["type", "select", "upload"] as const)("does nothing for %s when a rule refuses the page", async (name) => {
    const loc = fakeLocator();
    const decide = vi.fn(async () => ({ deny: "Refused by the permission rule Browser(shop.test)." }));
    const { worker } = setup({ loc, decide });
    expect(await act[name](worker)).toBe("Refused by the permission rule Browser(shop.test).");
    expect(decide).toHaveBeenCalledWith("graphite", expect.objectContaining({ action: name, pageUrl: "https://shop.test/cart" }));
    expect(loc.calls).toEqual([]);
  });

  it("holds typing, with what would be typed, until the user allows it, then types and submits", async () => {
    const loc = fakeLocator();
    const askAction = vi.fn(async (_a: ActionContext) => "Asked the user.");
    const { worker } = setup({ loc, decide: async () => ({ ask: "rule", reason: "Permission rule Browser(shop.test)" }), askAction });
    expect(await act.type(worker)).toBe("Permission rule Browser(shop.test) asks before this. Asked the user.");
    const a = askAction.mock.calls[0]![0];
    expect(a).toMatchObject({ action: "type", intent: 'type "hello" in the box and press Enter' });
    expect(loc.calls).toEqual([]);
    await a.perform();
    expect(loc.calls).toEqual(["fill:hello", "press:Enter"]);
  });

  it("holds a choice until the user allows it", async () => {
    const loc = fakeLocator();
    const askAction = vi.fn(async (_a: ActionContext) => "Asked the user.");
    const { worker } = setup({ loc, decide: async () => ({ ask: "rule" }), askAction });
    await act.select(worker);
    expect(loc.calls).toEqual([]);
    await askAction.mock.calls[0]![0].perform();
    expect(loc.calls).toEqual(["select:a"]);
  });
});

describe("control", () => {
  it("answers every tool with the fixed string and acts on nothing while the user has control", async () => {
    const loc = fakeLocator();
    const { worker, manager } = setup({ loc, refuse: USER_HAS_CONTROL });
    expect(USER_HAS_CONTROL).toBe("the user has control of the browser");
    for (const out of [await worker.click({ ref: "e1", target: "x", intent: "y" }), await worker.open({ url: "example.com" }), await worker.snapshot({}), await worker.press({ key: "Enter", target: "x" })]) {
      expect(out).toBe(USER_HAS_CONTROL);
    }
    expect(loc.calls).toEqual([]);
    expect(manager.frameAvailable).not.toHaveBeenCalled();
  });
});

describe("screenshots", () => {
  it("saves for a worker through the container with its id and a slugged label, and returns the path", async () => {
    const { worker, execs } = setup();
    const out = await worker.screenshot({ save: true, label: "Home Page!" });
    expect(typeof out === "object" && out.text).toContain("Saved to ~/checks/w1/01-home.png");
    expect(typeof out === "object" && out.image?.mimeType).toBeTruthy();
    expect(execs[0]!.args.slice(-2)).toEqual(["w1", "home-page"]);
    expect(execs[0]!.input?.length).toBeGreaterThan(0);
  });

  it("gives the main session no save", async () => {
    const { tools } = setup();
    const main = tools.for("graphite", { kind: "main" });
    expect(await main.screenshot({ save: true })).toMatch(/for workers/);
  });
});

describe("browser_resize", () => {
  const cdp = () => {
    const sent: { method: string; params: Record<string, unknown> }[] = [];
    const session = { send: async (method: string, params: Record<string, unknown>) => void sent.push({ method, params }), detach: vi.fn(async () => undefined) };
    return { sent, session };
  };
  const withCdp = () => {
    const s = setup();
    const page = s.manager.pageOf() as unknown as Record<string, unknown>;
    const c = cdp();
    page.evaluate = async () => "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
    page.once = () => undefined;
    page.context = () => ({ newCDPSession: async () => c.session });
    return { ...s, ...c };
  };

  it("makes a phone: mobile viewport, touch, no mouse hover, a phone user agent; resetting detaches the session", async () => {
    const { worker, sent, session } = withCdp();
    expect(await worker.resize({ width: 390, height: 844, mobile: true })).toMatch(/390×844 as a phone.*no hover/);
    const by = (m: string) => sent.find((c) => c.method === m)!.params;
    expect(by("Emulation.setDeviceMetricsOverride")).toMatchObject({ width: 390, height: 844, mobile: true, deviceScaleFactor: 2 });
    expect(by("Emulation.setTouchEmulationEnabled")).toMatchObject({ enabled: true });
    expect(String(by("Emulation.setUserAgentOverride").userAgent)).toBe("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36");
    expect(await worker.resize({})).toContain("full screen");
    expect(sent.some((c) => c.method === "Emulation.clearDeviceMetricsOverride")).toBe(true);
    expect(session.detach).toHaveBeenCalled();
  });

  it("a narrow desktop stays a desktop unless mobile is set", async () => {
    const { worker, sent } = withCdp();
    expect(await worker.resize({ width: 800, height: 600 })).toContain("still as a desktop");
    expect(sent.find((c) => c.method === "Emulation.setTouchEmulationEnabled")!.params).toMatchObject({ enabled: false });
    expect(sent.find((c) => c.method === "Emulation.setDeviceMetricsOverride")!.params).toMatchObject({ mobile: false, deviceScaleFactor: 1 });
  });

  it("refuses half a size and names the change in the chat", async () => {
    const { worker, lines, sent } = withCdp();
    expect(await worker.resize({ width: 390 })).toMatch(/both a width and a height/);
    expect(sent).toEqual([]);
    await worker.resize({ width: 390, height: 844, mobile: true });
    expect(lines.at(-1)!.text).toBe("Resized the browser to 390×844 as a phone");
  });
});

describe("activity rows", () => {
  it("name the host, the target and never the typed text", async () => {
    const { worker, lines } = setup();
    await worker.open({ url: "https://github.com/login?next=/secret" });
    await worker.click({ ref: "e1", target: "the Sign in button", intent: "log in" });
    await worker.type({ ref: "e2", text: "my-secret-query", target: "the search box" });
    expect(lines.map((l) => l.text)).toEqual(["Opened github.com", "Clicked the Sign in button", "Typed in the search box"]);
    expect(JSON.stringify(lines)).not.toContain("my-secret-query");
    expect(JSON.stringify(lines)).not.toContain("secret");
  });

  it("gives the main session's rows through its own tool calls", () => {
    expect(activityLine({ name: "mcp__clots__browser_open", input: { url: "example.com/a/b" } }).text).toBe("Opened example.com");
    expect(browserActivityLine("press", { key: "p" }).text).toBe("Pressed a key");
    expect(browserActivityLine("press", { key: "Enter" }).text).toBe("Pressed Enter");
  });
});

describe("helpers", () => {
  it("adds https to a bare host and allows only http, https and about:blank", () => {
    expect(normalizeUrl("example.com")).toBe("https://example.com/");
    expect(normalizeUrl("localhost:3000/x")).toBe("https://localhost:3000/x");
    expect(normalizeUrl("http://localhost:3000")).toBe("http://localhost:3000/");
    expect(normalizeUrl("about:blank")).toBe("about:blank");
    for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "chrome://settings", "data:text/html,x"]) expect(() => normalizeUrl(bad)).toThrow(/only http/);
  });

  it("checks Enter in an editable or on a button, Space on a button, not other keys", () => {
    const field = { editable: true, buttonOrLink: false };
    const button = { editable: false, buttonOrLink: true };
    const plain = { editable: false, buttonOrLink: false };
    expect(isCheckedKey("Enter", field)).toBe(true);
    expect(isCheckedKey("Control+Enter", field)).toBe(true);
    expect(isCheckedKey("NumpadEnter", button)).toBe(true);
    expect(isCheckedKey("Space", button)).toBe(true);
    expect(isCheckedKey(" ", field)).toBe(false);
    expect(isCheckedKey("Enter", plain)).toBe(false);
    expect(isCheckedKey("Tab", field)).toBe(false);
  });

  it("refuses to upload from the profile, secrets and system folders, and from relative paths", () => {
    for (const p of ["/home/clot/.config/clot-chromium/Default/Cookies", "/home/clot/.ssh/id_ed25519", "/etc/passwd", "../x", "relative.txt", "/home/clot/a/../.ssh/id"]) expect(isRefusedUploadPath(p)).toBe(true);
    expect(isRefusedUploadPath("/home/clot/exports/report.csv")).toBe(false);
    expect(isRefusedUploadPath("/workspace/repo/fixture.txt")).toBe(false);
  });
});

describe("an allowed action is looked at again", () => {
  const held = async (loc: ReturnType<typeof fakeLocator>, act: "click" | "type") => {
    const askAction = vi.fn(async (_a: ActionContext) => "Asked the user.");
    const { worker } = setup({ loc, decide: async () => ({ ask: "rule" }), askAction });
    if (act === "click") await worker.click({ ref: "e5", target: "Send", intent: "x" });
    else await worker.type({ ref: "e5", text: "hello", target: "Box" });
    return askAction.mock.calls[0]![0];
  };
  const answering = (loc: ReturnType<typeof fakeLocator>, url: string, field = { editable: true, secret: false }) => {
    (loc as never as { evaluate: unknown }).evaluate = async (fn: unknown) => (String(fn).includes("editable") ? field : { url, tag: "button", role: "button", name: "Send" });
    Object.assign(loc, { count: async () => 1, elementHandle: async () => ({}), evaluateAll: async () => 0 });
  };

  it("is withdrawn when the element's frame changed", async () => {
    const loc = fakeLocator();
    const a = await held(loc, "click");
    answering(loc, "https://elsewhere.test/pay");
    expect(await a.again()).toEqual({ ok: false, reason: "the frame it is in changed" });
  });

  it("is withdrawn when the field now takes a secret", async () => {
    const loc = fakeLocator();
    const a = await held(loc, "type");
    answering(loc, "https://shop.test/cart", { editable: true, secret: true });
    expect(await a.again()).toEqual({ ok: false, reason: "the field no longer takes this text" });
  });
});
