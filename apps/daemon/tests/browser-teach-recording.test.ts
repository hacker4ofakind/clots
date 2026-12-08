import { describe, expect, it } from "vitest";
import { type RawEvent, SECRET, mergeEvents, parseEvent } from "../src/browser/teach/recording.js";

const URL1 = "https://shop.test/cart";
let at = 1000;
const click = (o: Partial<Extract<RawEvent, { t: "click" }>> = {}): RawEvent => ({
  t: "click", role: "button", name: "Add", text: "Add", url: URL1, title: "Cart", pageX: 10, pageY: 20, editable: false, at: (at += 100), ...o,
});
const input = (value: string, o: Partial<Extract<RawEvent, { t: "input" }>> = {}): RawEvent => ({
  t: "input", field: "f1", role: "textbox", name: "Search", value, url: URL1, secret: false, at: (at += 50), ...o,
});
const navigate = (url: string, o: Partial<Extract<RawEvent, { t: "navigate" }>> = {}): RawEvent => ({ t: "navigate", url, title: "T", at: (at += 100), ...o });

describe("merging the recorder's events", () => {
  it("keystrokes into one field become one type step with the final value", () => {
    const steps = mergeEvents([input("c"), input("ca"), input("cat")]);
    expect(steps).toEqual([{ kind: "type", role: "textbox", name: "Search", value: "cat", url: URL1 }]);
  });

  it("a field that was ever a password records <secret>, however the events came", () => {
    const steps = mergeEvents([input("hunter", { field: "p", name: "Password", secret: true }), input("hunter2", { field: "p", name: "Password", secret: true })]);
    expect(steps).toEqual([{ kind: "type", role: "textbox", name: "Password", value: SECRET, url: URL1 }]);
  });

  it("a click that only focuses the field before typing is dropped", () => {
    const steps = mergeEvents([click({ role: "textbox", name: "Search", editable: true, field: "f1" }), input("a"), input("ab")]);
    expect(steps.map((s) => s.kind)).toEqual(["type"]);
  });

  it("a click on a field that is not followed by typing there is kept", () => {
    const steps = mergeEvents([click({ role: "textbox", name: "Search", editable: true, field: "f1" }), click({ name: "Go" })]);
    expect(steps.map((s) => s.kind)).toEqual(["click", "click"]);
  });

  it("a navigation right after a click is part of that click, not a step", () => {
    const first = click({ role: "link", name: "Checkout" });
    const steps = mergeEvents([first, navigate("https://shop.test/pay", { at: first.at + 300 })]);
    expect(steps).toEqual([{ kind: "click", role: "link", name: "Checkout", text: "Add", url: URL1, title: "Cart", navigatedTo: { url: "https://shop.test/pay", title: "T" } }]);
  });

  it("a navigation long after the last event stands as its own step", () => {
    const first = click({ role: "link", name: "Checkout" });
    const steps = mergeEvents([first, navigate("https://shop.test/pay", { at: first.at + 20_000 })]);
    expect(steps.map((s) => s.kind)).toEqual(["click", "navigate"]);
  });

  it("an Enter that submits a form carries its navigation too", () => {
    const e: RawEvent = { t: "press", key: "Enter", name: "Search", url: URL1, at: (at += 100) };
    const steps = mergeEvents([input("cat"), e, navigate("https://shop.test/s?q=cat", { at: e.at + 200 })]);
    expect(steps.map((s) => s.kind)).toEqual(["type", "press"]);
    expect(steps[1]).toMatchObject({ navigatedTo: { url: "https://shop.test/s?q=cat" } });
  });

  it("selects, checkboxes and uploads keep names only", () => {
    const steps = mergeEvents([
      { t: "select", field: "s", name: "Country", value: "Norway", url: URL1, at: 1 },
      { t: "check", field: "c", name: "Gift", checked: true, url: URL1, at: 2 },
      { t: "upload", field: "u", name: "Attachment", files: ["a.pdf"], url: URL1, at: 3 },
    ]);
    expect(steps).toEqual([
      { kind: "select", name: "Country", value: "Norway", url: URL1 },
      { kind: "check", name: "Gift", checked: true, url: URL1 },
      { kind: "upload", name: "Attachment", files: ["a.pdf"], url: URL1 },
    ]);
  });

  it("two typings in different fields stay two steps, and typing after another step starts a new one", () => {
    const steps = mergeEvents([input("a"), input("b", { field: "f2", name: "Other" }), click({ name: "Go" }), input("c")]);
    expect(steps.map((s) => s.kind)).toEqual(["type", "type", "click", "type"]);
  });

  it("a repeated navigation to the same address is one step", () => {
    const steps = mergeEvents([navigate("https://a.test/", { at: 1 }), navigate("https://a.test/", { at: 99_000 })]);
    expect(steps).toHaveLength(1);
  });
});

describe("what the page may send", () => {
  it("accepts a well-formed event and cuts long strings", () => {
    const e = parseEvent(JSON.stringify({ t: "click", role: "button", name: "x".repeat(900), text: "t", url: URL1, title: "T", pageX: 1, pageY: 2, editable: false }), 5);
    expect(e).toMatchObject({ t: "click", at: 5 });
    expect((e as { name: string }).name.length).toBeLessThanOrEqual(200);
  });

  it("refuses anything else, and never lets a typed value through for a secret field", () => {
    expect(parseEvent("not json", 1)).toBeUndefined();
    expect(parseEvent(JSON.stringify({ t: "wat" }), 1)).toBeUndefined();
    const e = parseEvent(JSON.stringify({ t: "input", field: "p", role: "textbox", name: "Pw", value: "hunter2", url: URL1, secret: true }), 1);
    expect(e).toMatchObject({ value: SECRET });
  });
});
