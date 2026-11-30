// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StreamEvent } from "@/lib/stream";

const listeners = new Set<(e: StreamEvent) => void>();
vi.mock("@/components/clots/app-state", () => ({
  useAppState: () => ({
    subscribe: (fn: (e: StreamEvent) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  }),
}));
vi.mock("@/lib/api-client", () => ({ api: vi.fn(async () => ({ status: "stopped", tabs: [] })) }));

import { isBrowserActivity, LaptopNote, PhoneThumbnail, useLatestFrame } from "@/components/browser/phone-thumbnail";

function Thumb({ clot }: { clot: string }) {
  return <PhoneThumbnail clot={clot} frame={useLatestFrame(clot)} />;
}

const frame = (clot: string, tabId: string, at: number) => act(() => listeners.forEach((fn) => fn({ type: "browser.frame", data: { clot, tabId, at }, id: String(at) })));

afterEach(() => {
  cleanup();
  listeners.clear();
});

describe("PhoneThumbnail", () => {
  it("shows nothing until a frame arrives, then the latest frame of the tab with cache busting", async () => {
    render(<Thumb clot="Truecast" />);
    expect(screen.queryByRole("img")).toBeNull();
    frame("Truecast", "t1", 100);
    expect((await screen.findByAltText("The browser's latest picture")).getAttribute("src")).toMatch(/\/api\/d\/clots\/Truecast\/browser\/frame\/t1\?at=100$/);
    frame("Truecast", "t2", 200);
    expect(screen.getByAltText("The browser's latest picture").getAttribute("src")).toMatch(/\/api\/d\/clots\/Truecast\/browser\/frame\/t2\?at=200$/);
  });

  it("ignores another Clot's frames and is a button that opens the picture", async () => {
    render(<Thumb clot="Truecast" />);
    frame("Home", "t9", 5);
    expect(screen.queryByRole("img")).toBeNull();
    frame("Truecast", "t1", 1);
    expect(await screen.findByRole("button", { name: "Show the browser full screen" })).toBeTruthy();
  });
});

describe("browser activity rows and the laptop note", () => {
  it("knows the browser's rows by their icon", () => {
    expect(isBrowserActivity({ icon: "CursorClick" })).toBe(true);
    expect(isBrowserActivity({ icon: "GearSix" })).toBe(false);
    expect(isBrowserActivity(null)).toBe(false);
  });

  it("says an intervention needs the browser on a laptop", () => {
    render(<LaptopNote />);
    expect(screen.getByText("This needs the browser on a laptop.")).toBeTruthy();
  });
});
