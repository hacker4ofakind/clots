// @vitest-environment jsdom
import { act, cleanup, render, screen, waitForElementToBeRemoved } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/clots/app-state", () => ({ useAppState: () => ({ connection: "up" }) }));
vi.mock("@/lib/viewport", () => ({ useViewport: () => ({ keyboard: false }) }));
vi.mock("@/lib/api-client", async () => {
  const { COMMAND_LIST } = await import("@clots/daemon/commands.js");
  return { api: vi.fn(async () => COMMAND_LIST) };
});
vi.mock("sonner", () => ({ toast: vi.fn() }));

import { Composer } from "@/components/clots/composer";
import { editor, keys, press, textbox, type, value } from "./composer-box";

const mono = () => document.querySelector("[data-command]")?.textContent;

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
  it("is set apart from what follows it, which stays as typed", async () => {
    await show();
    type("/composio undo fix the footer");
    expect(mono()).toBe("/composio undo");
    expect(value()).toBe("/composio undo fix the footer");
  });

  it("is a first word the menu still finds, and nothing once it finds none", async () => {
    await show();
    type("/cmp");
    expect(mono()).toBe("/cmp");
    type("/zzz");
    expect(mono()).toBeUndefined();
  });

  it("leaves an ordinary message alone", async () => {
    await show();
    type("close the issue");
    expect(mono()).toBeUndefined();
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
    press("Enter");
    expect(onSend).toHaveBeenCalledWith({ text: "/close without summary", images: [] });
  });
});

describe("a command typed in front of a message", () => {
  const front = async (onSend?: (draft: { text: string }) => void) => {
    await show(onSend);
    keys("**Hello**");
    act(() => void editor().commands.setTextSelection(1));
  };

  it("is not formatted like the text after it, and the menu completes it without losing that text", async () => {
    await front();
    keys("/rul");
    expect(screen.getByRole("listbox", { name: "Commands" })).toBeTruthy();
    expect(mono()).toBe("/rul");
    press("Enter");
    expect(value()).toBe("/rules **Hello**");
    keys("undo ");
    expect(value()).toBe("/rules undo **Hello**");
  });

  it("is completed rather than sent when it needs nothing more, so the message stays", async () => {
    const onSend = vi.fn();
    await front(onSend);
    keys("/spe");
    press("Enter");
    expect(onSend).not.toHaveBeenCalled();
    expect(value()).toBe("/spend **Hello**");
  });

  it("does not open the menu for a caret moved into a command that is there", async () => {
    await show();
    type("/rules undo fix");
    act(() => void editor().commands.setTextSelection(4));
    expect(screen.queryByRole("option")).toBeNull();
  });
});
