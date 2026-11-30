// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserState } from "@clots/ui-api-schemas";

const listeners = new Set<(event: { type: string; data: unknown; id: string }) => void>();
const resyncs = new Set<() => void>();
vi.mock("@/components/clots/app-state", () => ({
  useAppState: () => ({
    subscribe: (fn: (event: { type: string; data: unknown; id: string }) => void) => (listeners.add(fn), () => void listeners.delete(fn)),
    onResync: (fn: () => void) => (resyncs.add(fn), () => void resyncs.delete(fn)),
  }),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

const api = vi.fn();
vi.mock("@/lib/api-client", async (original) => ({ ...(await original<typeof import("@/lib/api-client")>()), api: (...args: unknown[]) => api(...args) }));

import { useBrowser, useInputReport } from "@/components/browser/use-browser";

const state = (extra: Partial<BrowserState> = {}): BrowserState => ({ clot: "Truecast", status: "running", tabs: [], control: { mode: "clot" }, ...extra });
const flush = () => act(async () => void (await Promise.resolve()));

beforeEach(() => {
  api.mockReset();
  api.mockImplementation(async (path: string) => (path.endsWith("/browser/state") ? state({ status: "stopped" }) : state({ status: "starting" })));
});
afterEach(() => {
  cleanup();
  listeners.clear();
  resyncs.clear();
  vi.useRealTimers();
});

describe("useBrowser", () => {
  it("loads the state and starts the browser with a JSON body", async () => {
    const { result } = renderHook(() => useBrowser("Truecast"));
    await flush();
    expect(api).toHaveBeenCalledWith("/clots/Truecast/browser/state");
    expect(api).toHaveBeenCalledWith("/clots/Truecast/browser/start", { method: "POST", body: {} });
    expect(result.current.state?.status).toBe("starting");
  });

  it("follows browser.state events for its own Clot only", async () => {
    const { result } = renderHook(() => useBrowser("Truecast"));
    await flush();
    act(() => listeners.forEach((fn) => fn({ type: "browser.state", id: "1", data: state({ shownTabId: "t9" }) })));
    expect(result.current.state?.shownTabId).toBe("t9");
    act(() => listeners.forEach((fn) => fn({ type: "browser.state", id: "2", data: state({ clot: "Other", shownTabId: "x" }) })));
    expect(result.current.state?.shownTabId).toBe("t9");
  });

  it("asks for the state again when the event stream resyncs", async () => {
    renderHook(() => useBrowser("Truecast"));
    await flush();
    api.mockClear();
    act(() => resyncs.forEach((fn) => fn()));
    await flush();
    expect(api).toHaveBeenCalledWith("/clots/Truecast/browser/state");
  });

  it("takes the daemon's answer to an action as the state, and reports a refusal", async () => {
    const { result } = renderHook(() => useBrowser("Truecast"));
    await flush();
    api.mockResolvedValueOnce(state({ control: { mode: "user", via: "takeover" } }));
    let ok = false;
    await act(async () => void (ok = await result.current.run("takeover")));
    expect(ok).toBe(true);
    expect(result.current.state?.control).toEqual({ mode: "user", via: "takeover" });
    expect(api).toHaveBeenCalledWith("/clots/Truecast/browser/takeover", { method: "POST", body: {} });

    api.mockRejectedValueOnce(new Error("no"));
    await act(async () => void (ok = await result.current.run("show", { tabId: "t2" })));
    expect(ok).toBe(false);
  });
});

describe("useInputReport", () => {
  it("reports real keys and presses at most every 10 seconds, and only while active", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-29T10:00:00Z"));
    const el = document.createElement("div");
    document.body.append(el);
    const { rerender } = renderHook(({ active }) => useInputReport("Truecast", { current: el }, active), { initialProps: { active: false } });
    el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true }));
    expect(api).not.toHaveBeenCalled();

    rerender({ active: true });
    el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true }));
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(api.mock.calls.filter(([p]) => String(p).endsWith("/browser/input"))).toHaveLength(1);
    expect(api).toHaveBeenCalledWith("/clots/Truecast/browser/input", { method: "POST", body: {} });

    vi.setSystemTime(new Date("2026-11-29T10:00:11Z"));
    el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true }));
    expect(api.mock.calls.filter(([p]) => String(p).endsWith("/browser/input"))).toHaveLength(2);
    el.remove();
  });
});
