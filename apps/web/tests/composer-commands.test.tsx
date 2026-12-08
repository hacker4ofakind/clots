// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitForElementToBeRemoved } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/clots/app-state", () => ({ useAppState: () => ({ connection: "up" }) }));
vi.mock("@/lib/viewport", () => ({ useViewport: () => ({ keyboard: false }) }));
vi.mock("@/lib/api-client", async () => {
  const { COMMAND_LIST } = await import("@clots/daemon/commands.js");
  return { api: vi.fn(async () => COMMAND_LIST) };
});
vi.mock("sonner", () => ({ toast: vi.fn() }));

import { Composer } from "@/components/clots/composer";

const textbox = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const type = (value: string) => fireEvent.change(textbox(), { target: { value } });
const mirror = () => document.querySelector('[data-slot="command-mirror"]');
const mono = () => mirror()?.querySelector("span")?.textContent;
const caretAt = (start: number, end = start) => {
  textbox().focus();
  textbox().setSelectionRange(start, end);
  fireEvent.select(textbox());
};

beforeEach(async () => {
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
  Element.prototype.scrollIntoView = () => undefined;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const show = async (onSend: (draft: { text: string }) => void = () => undefined) => {
  render(<Composer clot="Home" label="Home" onSend={onSend} />);
  await act(async () => void (await Promise.resolve()));
};

describe("a command in the box", () => {
  it("is set apart from what follows it, which the mirror draws as typed", async () => {
    await show();
    type("/effort low fix the footer");
    expect(mono()).toBe("/effort low");
    expect(mirror()!.textContent).toBe("/effort low fix the footer");
    expect(textbox().value).toBe("/effort low fix the footer");
  });

  it("is a first word the menu still finds, and nothing once it finds none", async () => {
    await show();
    type("/cmp");
    expect(mono()).toBe("/cmp");
    type("/zzz");
    expect(mirror()).toBeNull();
    expect(textbox().className).not.toContain("font-mono");
  });

  it("leaves an ordinary message to the textarea", async () => {
    await show();
    type("close the issue");
    expect(mirror()).toBeNull();
    expect(textbox().className).not.toContain("text-transparent");
  });

  it("gives the textarea the command's face only while the caret is inside the command", async () => {
    await show();
    type("/effort low fix");
    expect(textbox().className).not.toContain("font-mono");
    caretAt(3);
    expect(textbox().className).toContain("font-mono");
    caretAt("/effort low".length);
    expect(textbox().className).not.toContain("font-mono");
  });

  it("marks the selection in the mirror, across both faces", async () => {
    await show();
    type("/spend now");
    caretAt(2, 9);
    expect([...mirror()!.querySelectorAll('[class*="Highlight"]')].map((el) => el.textContent)).toEqual(["pend", " no"]);
  });
});

describe("the slash menu", () => {
  it("is part of the composer's own box", async () => {
    await show();
    type("/");
    const box = textbox().closest(".rounded-composer")!;
    expect(box.contains(screen.getByRole("listbox", { name: "Commands" }))).toBe(true);
    expect(box.className).toContain("bg-popover");
  });

  it("goes once nothing matches, and Enter then sends the command as typed", async () => {
    const onSend = vi.fn();
    await show(onSend);
    type("/close ");
    type("/");
    type("/close without summary");
    await waitForElementToBeRemoved(() => screen.queryByRole("listbox", { name: "Commands" }));
    fireEvent.keyDown(textbox(), { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith({ text: "/close without summary", images: [] });
  });
});
