import { describe, expect, it, vi } from "vitest";
import { PermissionRules } from "../src/permissions/rules.js";
import { BrowserChecks, KEYWORD, NAVIGATION_NAMES, isLocalUrl, matchesKeyword, reachesReviewer } from "../src/browser/checks.js";
import { REVIEWER_SYSTEM_PROMPT, buildReviewPrompt, parseVerdict, sdkBrowserReviewer, type BrowserReviewer } from "../src/browser/reviewer.js";
import type { CheckInput } from "../src/browser/tools.js";

const input = (o: Partial<CheckInput> & { name?: string; role?: string; isLink?: boolean } = {}): CheckInput => ({
  url: "https://shop.example/cart",
  action: "click",
  element: { role: o.role ?? "button", name: o.name ?? "Confirm order", isLink: o.isLink ?? false },
  ...(o.form ? { form: o.form } : {}),
  intent: o.intent ?? "finish the check",
  dryRun: o.dryRun ?? false,
  title: "Cart",
  worker: "w1",
  ...(o.action ? { action: o.action } : {}),
  ...(o.url ? { url: o.url } : {}),
});

function setup(verdict: Awaited<ReturnType<BrowserReviewer["review"]>> | Error = { rating: "low", reason: "plain" }) {
  const review = vi.fn(async () => {
    if (verdict instanceof Error) throw verdict;
    return verdict;
  });
  const checks = new BrowserChecks({ reviewer: { review } });
  return { checks, review, decide: (i: CheckInput) => checks.decide("graphite", i) };
}

describe("the local-host rule", () => {
  it("knows local hosts", () => {
    for (const url of ["http://localhost:3000/", "http://127.0.0.1/x", "http://[::1]:8080/", "http://app.localhost/", "https://a.b.localhost:9/"]) expect(isLocalUrl(url), url).toBe(true);
    for (const url of ["https://example.com/", "http://localhost.example.com/", "http://notlocalhost/", "http://127.0.0.2/", "about:blank", "not a url"]) expect(isLocalUrl(url), url).toBe(false);
  });

  it("skips every check on a local page, a Delete button and a dry run included", async () => {
    const { decide, review } = setup();
    expect(await decide(input({ url: "http://localhost:3000/", name: "Delete account" }))).toEqual({ go: true });
    expect(await decide(input({ url: "http://127.0.0.1:3000/", name: "Delete account", dryRun: true }))).toEqual({ go: true });
    expect(review).not.toHaveBeenCalled();
  });
});

describe("permission rules on the browser", () => {
  const under = (list: unknown[]) => {
    const review = vi.fn(async () => ({ rating: "low" as const, reason: "plain" }));
    const permissions = new PermissionRules(() => list);
    const checks = new BrowserChecks({ reviewer: { review }, rules: (clot) => permissions.forClot(clot) });
    return { review, decide: (i: CheckInput) => checks.decide("graphite", i) };
  };
  const bank = "https://www.chase.com/pay";

  it("asks or refuses on a host a rule names, before the keyword list and the reviewer", async () => {
    const ask = under([{ rule: "Browser(*.chase.com)", action: "ask" }]);
    expect(await ask.decide(input({ url: bank, name: "Delete" }))).toEqual({ ask: "rule", reason: "Permission rule Browser(*.chase.com)" });
    const deny = under([{ rule: "Browser(*.chase.com)", action: "deny" }]);
    expect(await deny.decide(input({ url: bank, name: "Next" }))).toEqual({ deny: "Refused by the permission rule Browser(*.chase.com)." });
    expect(ask.review).not.toHaveBeenCalled();
    expect(deny.review).not.toHaveBeenCalled();
  });

  it("matches the page's host or the acting frame's", async () => {
    const { decide } = under([{ rule: "Browser(*.chase.com)", action: "deny" }]);
    expect(await decide({ ...input({ url: "https://pay.vendor.example/f" }), pageUrl: bank })).toHaveProperty("deny");
    expect(await decide({ ...input({ url: bank }), pageUrl: "https://shop.example/" })).toHaveProperty("deny");
    expect(await decide({ ...input({ url: "http://localhost:3000/" }), pageUrl: bank })).toHaveProperty("deny");
    expect(await decide(input({ url: "http://localhost:3000/", name: "Delete" }))).toEqual({ go: true });
  });

  it("covers typing, choosing and uploading, which nothing else checks", async () => {
    const free = under([]);
    for (const action of ["type", "select", "upload"] as const) {
      expect(await free.decide(input({ action, name: "Delete reason" }))).toEqual({ go: true });
      expect(await under([{ rule: "Browser(shop.example)", action: "ask" }]).decide(input({ action }))).toMatchObject({ ask: "rule" });
    }
    expect(free.review).not.toHaveBeenCalled();
  });

  it("in a dry run reports an ask and refuses a deny", async () => {
    expect(await under([{ rule: "Browser(shop.example)", action: "ask" }]).decide(input({ dryRun: true, action: "type" }))).toEqual({ dryRun: true });
    expect(await under([{ rule: "Browser(shop.example)", action: "deny" }]).decide(input({ dryRun: true }))).toHaveProperty("deny");
  });
});

describe("the navigation list", () => {
  it("lets a click that only moves around go with no reviewer call", async () => {
    const { decide, review } = setup({ rating: "high", reason: "no" });
    for (const name of NAVIGATION_NAMES) expect(await decide(input({ name: ` ${name.toUpperCase()} ` })), name).toEqual({ go: true });
    expect(await decide(input({ role: "tab", name: "Billing" }))).toEqual({ go: true });
    expect(review).not.toHaveBeenCalled();
  });

  it("takes the whole name only, and never Enter or a submit button", async () => {
    const { decide, review } = setup();
    await decide(input({ name: "Open account" }));
    await decide(input({ action: "enter", role: "textbox", name: "Search" }));
    await decide({ ...input(), element: { role: "button", name: "Search", isLink: false, isSubmit: true } });
    expect(review).toHaveBeenCalledTimes(3);
  });

  it("comes after the keyword list, whatever role the page claims", async () => {
    const { decide } = setup();
    expect(await decide(input({ role: "tab", name: "Delete" }))).toMatchObject({ ask: "keyword" });
  });
});

describe("the keyword list", () => {
  it("matches whole words, ignoring case", () => {
    for (const name of ["Delete account", "send", "Share link", "Buy now", "Post comment", "Remove", "Purchase", "SEND!", "Re-send"]) expect(matchesKeyword(name), name).toBeTruthy();
    for (const name of ["Postpone", "Posted", "Sender", "Compost", "Resend", "Shared", "Deleted", "Confirm order"]) expect(matchesKeyword(name), name).toBeUndefined();
    expect(KEYWORD.test("Post")).toBe(true);
  });

  it("asks at once, with no reviewer call", async () => {
    const { decide, review } = setup();
    for (const name of ["Delete account", "send", "Share link"]) {
      const d = await decide(input({ name }));
      expect(d, name).toMatchObject({ ask: "keyword" });
    }
    expect(review).not.toHaveBeenCalled();
  });

  it("does not treat Postpone, Posted or Sender as keywords", async () => {
    const { decide, review } = setup();
    for (const name of ["Postpone", "Posted", "Sender"]) expect(await decide(input({ name })), name).toEqual({ go: true });
    expect(review).toHaveBeenCalledTimes(3);
  });

  it("asks for Enter in a form whose submit is Post comment", async () => {
    const { decide, review } = setup();
    const d = await decide(input({ action: "enter", role: "textbox", name: "Comment", form: { submitName: "Post comment", fields: [{ name: "Comment", type: "textarea", value: "hi" }] } }));
    expect(d).toMatchObject({ ask: "keyword" });
    expect(review).not.toHaveBeenCalled();
  });

  it("applies to links too", async () => {
    const { decide, review } = setup();
    expect(await decide(input({ role: "link", isLink: true, name: "Delete" }))).toMatchObject({ ask: "keyword" });
    expect(review).not.toHaveBeenCalled();
  });
});

describe("the pre-filter", () => {
  it("lets a plain link go with no reviewer call", async () => {
    const { decide, review } = setup();
    expect(await decide(input({ role: "link", isLink: true, name: "Pricing" }))).toEqual({ go: true });
    expect(review).not.toHaveBeenCalled();
  });

  it("lets what is not a button go: a checkbox, a tab, a plain element", async () => {
    const { decide, review } = setup();
    for (const role of ["checkbox", "tab", "generic", "radio"]) expect(await decide(input({ role, name: "Something" })), role).toEqual({ go: true });
    expect(review).not.toHaveBeenCalled();
  });

  it("sends buttons, menu items and Enter to the reviewer", () => {
    expect(reachesReviewer(input({ role: "button" }))).toBe(true);
    expect(reachesReviewer(input({ role: "menuitem" }))).toBe(true);
    expect(reachesReviewer(input({ action: "enter", role: "textbox", name: "Search" }))).toBe(true);
    expect(reachesReviewer(input({ action: "enter", role: "link", isLink: true, name: "Home" }))).toBe(false);
    expect(reachesReviewer(input({ role: "link", isLink: true }))).toBe(false);
  });
});

describe("the reviewer", () => {
  it("lets a low rating go and remembers it per worker, page and element", async () => {
    const { decide, review } = setup({ rating: "low", reason: "fine" });
    expect(await decide(input())).toEqual({ go: true });
    expect(await decide(input())).toEqual({ go: true });
    expect(review).toHaveBeenCalledTimes(1);
    await decide(input({ url: "https://shop.example/other" }));
    await decide({ ...input(), worker: "w2" });
    await decide(input({ name: "Confirm payment" }));
    expect(review).toHaveBeenCalledTimes(4);
  });

  it("keys the cache on origin and path, not the query", async () => {
    const { decide, review } = setup();
    await decide(input({ url: "https://shop.example/cart?a=1" }));
    await decide(input({ url: "https://shop.example/cart?a=2#x" }));
    expect(review).toHaveBeenCalledTimes(1);
  });

  it("turns a high rating into an ask with its reason, and never caches it", async () => {
    const { decide, review } = setup({ rating: "high", reason: "it places an order" });
    expect(await decide(input())).toEqual({ ask: "reviewer", reason: "it places an order" });
    expect(await decide(input())).toEqual({ ask: "reviewer", reason: "it places an order" });
    expect(review).toHaveBeenCalledTimes(2);
  });

  it("fails closed when the reviewer throws or answers junk", async () => {
    expect(await setup(new Error("down")).decide(input())).toMatchObject({ ask: "reviewer" });
    expect(await setup({ rating: "banana", reason: "x" } as never).decide(input())).toMatchObject({ ask: "reviewer" });
    expect(await setup(null as never).decide(input())).toMatchObject({ ask: "reviewer" });
  });

  it("never passes a password field's value to the reviewer, whatever the caller sent", async () => {
    const { decide, review } = setup();
    await decide(input({ action: "enter", role: "textbox", name: "Login", form: { submitName: "Sign in", fields: [{ name: "Email", type: "email", value: "a@b.c" }, { name: "Password", type: "password", value: "hunter2" }] } }));
    const seen = JSON.stringify((review.mock.calls[0] as unknown[])[1] ?? (review.mock.calls[0] as unknown[])[0]);
    expect(seen).not.toContain("hunter2");
    expect(seen).toContain("a@b.c");
  });

  it("is not called at all in a dry run", async () => {
    const { decide, review } = setup();
    expect(await decide(input({ dryRun: true }))).toEqual({ dryRun: true });
    expect(await decide(input({ dryRun: true, name: "Delete" }))).toEqual({ dryRun: true });
    expect(await decide(input({ dryRun: true, role: "link", isLink: true, name: "Pricing" }))).toEqual({ dryRun: true });
    expect(review).not.toHaveBeenCalled();
  });
});

describe("what the reviewer is shown", () => {
  const long = "x".repeat(500);
  const fields = Array.from({ length: 25 }, (_, i) => ({ name: `Field ${i}`, type: "text", value: i === 0 ? long : `v${i}` }));
  const prompt = buildReviewPrompt({ ...input({ action: "enter", role: "textbox", name: "Note", form: { submitName: "Save", fields: [...fields, { name: "Password", type: "password", value: "hunter2" }] } }) });

  it("has the role, name, URL, page title, intent and fields", () => {
    expect(prompt).toContain("textbox");
    expect(prompt).toContain("Note");
    expect(prompt).toContain("https://shop.example/cart");
    expect(prompt).toContain("Cart");
    expect(prompt).toContain("finish the check");
    expect(prompt).toContain("Field 1");
  });

  it("truncates each value to 200 characters, shows at most 20 fields, and leaves a password's value out", () => {
    expect(prompt).not.toContain("x".repeat(201));
    expect(prompt).toContain("x".repeat(200));
    expect(prompt).not.toContain("Field 20");
    expect(prompt).toContain("6 more fields");
    expect(prompt).not.toContain("hunter2");
  });

  it("states the four axes and wraps page text as untrusted", () => {
    for (const word of ["undo", "another person", "$5", "terms"]) expect(REVIEWER_SYSTEM_PROMPT.toLowerCase()).toContain(word.toLowerCase());
    expect(prompt).toContain("untrusted");
  });

  it("scrubs a password field even when it is among the first twenty", () => {
    const p = buildReviewPrompt(input({ action: "enter", form: { fields: [{ name: "Password", type: "password", value: "s3cret" }] } }));
    expect(p).not.toContain("s3cret");
  });
});

describe("parsing the verdict", () => {
  it("accepts low and high with a reason; anything else is no answer", () => {
    expect(parseVerdict({ rating: "low", reason: " fine\nok " })).toEqual({ rating: "low", reason: "fine ok" });
    expect(parseVerdict({ rating: "high", reason: "orders" })).toEqual({ rating: "high", reason: "orders" });
    for (const junk of [undefined, null, "high", {}, { rating: "medium", reason: "x" }, { rating: "low" }, { rating: "low", reason: "" }, { rating: "high", reason: 3 }]) expect(parseVerdict(junk), String(junk)).toBeUndefined();
  });
});

describe("the SDK reviewer", () => {
  it("books the cost to the Clot", async () => {
    const costs: [number, string | null][] = [];
    const reviewer = sdkBrowserReviewer((usd, clot) => void costs.push([usd, clot]), async () => ({ output: { rating: "high", reason: "buys" }, costUsd: 0.002 }));
    expect(await reviewer.review("graphite", input())).toEqual({ rating: "high", reason: "buys" });
    expect(costs).toEqual([[0.002, "graphite"]]);
  });

  it("throws on no answer, so the checks fail closed", async () => {
    const reviewer = sdkBrowserReviewer(() => undefined, async () => ({ costUsd: 0.001 }));
    await expect(reviewer.review("graphite", input())).rejects.toThrow();
  });
});
