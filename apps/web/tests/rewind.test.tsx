// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessagePage, MessageView } from "@clots/ui-api-schemas";

type Handler = (event: { type: string; data: Record<string, unknown>; id: string }) => void;
const listeners = new Set<Handler>();
vi.mock("@/components/clots/app-state", () => ({
  useAppState: () => ({
    subscribe: (fn: Handler) => (listeners.add(fn), () => void listeners.delete(fn)),
    onResync: () => () => undefined,
  }),
}));
const toast = vi.fn();
vi.mock("sonner", () => ({ toast: (...args: unknown[]) => toast(...args) }));
const api = vi.fn();
vi.mock("@/lib/api-client", () => ({ api: (...args: unknown[]) => api(...args) }));
vi.mock("@/components/browser/phone-thumbnail", () => ({ isBrowserActivity: () => false, PhoneThumbnail: () => null, useLatestFrame: () => undefined }));
vi.mock("@/components/browser/teach-card", () => ({ TeachCard: () => null }));

import { MessageList } from "@/components/clots/message-list";
import { useChatStream } from "@/components/clots/use-chat-stream";
import { useRewind } from "@/components/clots/use-rewind";
import type { Item } from "@/components/clots/chat-items";

const message = (id: string, kind: MessageView["kind"], text: string, createdAt: number, sessionId: string | null = "s1"): MessageView => ({ id, clot: "Home", sessionId, kind, text, ref: null, data: null, createdAt, images: 0 });
const flush = () => act(async () => void (await Promise.resolve()));

beforeEach(() => {
  api.mockReset();
  toast.mockReset();
});
afterEach(() => {
  cleanup();
  listeners.clear();
});

describe("useRewind", () => {
  it("goes straight ahead when nothing would stay done, and hands back the text and pictures", async () => {
    api.mockImplementation(async (_path: string, init?: { method?: string }) => (init?.method === "POST" ? { text: "Whats the capitl", images: ["data:image/png;base64,AA"] } : { irreversible: [] }));
    const restore = vi.fn();
    const { result } = renderHook(() => useRewind("Home", restore));

    await act(async () => void (await result.current.rewind("m1")));

    expect(api).toHaveBeenNthCalledWith(1, "/clots/Home/messages/m1/rewind");
    expect(api).toHaveBeenNthCalledWith(2, "/clots/Home/messages/m1/rewind", { method: "POST", body: {} });
    expect(restore).toHaveBeenCalledWith("Whats the capitl", ["data:image/png;base64,AA"]);
    expect(result.current.confirming).toBeUndefined();
    expect(result.current.busy).toBe(false);
  });

  it("holds the list for the dialog when something would stay done, posts only on confirm, and posts nothing on cancel", async () => {
    api.mockImplementation(async (_path: string, init?: { method?: string }) => (init?.method === "POST" ? { text: "open a PR", images: [] } : { irreversible: [{ kind: "pull-request", text: "Fix footer: https://github.com/o/r/pull/5" }] }));
    const restore = vi.fn();
    const { result } = renderHook(() => useRewind("Home", restore));

    await act(async () => void (await result.current.rewind("m1")));
    expect(result.current.confirming).toEqual([{ kind: "pull-request", text: "Fix footer: https://github.com/o/r/pull/5" }]);
    expect(api).toHaveBeenCalledTimes(1);

    act(() => result.current.cancel());
    expect(result.current.confirming).toBeUndefined();
    expect(api).toHaveBeenCalledTimes(1);
    expect(restore).not.toHaveBeenCalled();

    await act(async () => void (await result.current.rewind("m1")));
    await act(async () => result.current.confirm());
    await flush();
    expect(api).toHaveBeenLastCalledWith("/clots/Home/messages/m1/rewind", { method: "POST", body: {} });
    expect(restore).toHaveBeenCalledWith("open a PR", []);
  });

  it("shows the toast and restores nothing when the dry run or the rewind fails", async () => {
    const restore = vi.fn();
    api.mockRejectedValueOnce(new Error("down"));
    const { result } = renderHook(() => useRewind("Home", restore));
    await act(async () => void (await result.current.rewind("m1")));
    expect(toast).toHaveBeenCalledWith("Could not rewind. Nothing was removed.");

    toast.mockReset();
    api.mockImplementation(async (_path: string, init?: { method?: string }) => {
      if (init?.method === "POST") throw new Error("down");
      return { irreversible: [] };
    });
    await act(async () => void (await result.current.rewind("m1")));
    expect(toast).toHaveBeenCalledWith("Could not rewind. Nothing was removed.");
    expect(restore).not.toHaveBeenCalled();
    expect(result.current.busy).toBe(false);
  });

  it("ignores a second click while a rewind is in flight", async () => {
    let finish!: (v: unknown) => void;
    api.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const { result } = renderHook(() => useRewind("Home", vi.fn()));
    act(() => void result.current.rewind("m1"));
    await flush();
    expect(result.current.busy).toBe(true);
    await act(async () => void (await result.current.rewind("m1")));
    expect(api).toHaveBeenCalledTimes(1);
    await act(async () => finish({ irreversible: [] }));
  });
});

describe("the chat stream on a rewind", () => {
  const page = (): MessagePage => ({ hasMore: false, messages: [message("m3", "clot", "third", 3), message("m2", "user", "two", 2), message("m1", "user", "one", 1)] });
  const emit = (type: string, data: unknown) => act(() => listeners.forEach((fn) => fn({ type, data: data as Record<string, unknown>, id: "1" })));

  it("drops the message and everything after it, and keeps what came before; every window the same", () => {
    const first = renderHook(() => useChatStream("Home", page()));
    const second = renderHook(() => useChatStream("Home", page()));
    expect(first.result.current.items.map((i) => i.message.id)).toEqual(["m1", "m2", "m3"]);

    emit("message.removed", { clot: "Home", from: "m2" });

    expect(first.result.current.items.map((i) => i.message.id)).toEqual(["m1"]);
    expect(second.result.current.items.map((i) => i.message.id)).toEqual(["m1"]);
  });

  it("ignores a removal in another Clot's chat", () => {
    const { result } = renderHook(() => useChatStream("Home", page()));
    emit("message.removed", { clot: "Other", from: "m2" });
    expect(result.current.items).toHaveLength(3);
  });

  it("looks at the server when it was not showing the message, and drops what the server no longer has", async () => {
    api.mockResolvedValue({ hasMore: false, messages: [message("m1", "user", "one", 1)] });
    const { result } = renderHook(() => useChatStream("Home", page()));
    emit("message.removed", { clot: "Home", from: "gone" });
    await flush();
    await flush();
    expect(api).toHaveBeenCalledWith("/clots/Home/messages");
    expect(result.current.items.map((i) => i.message.id)).toEqual(["m1"]);
  });
});

describe("the chat stream on a refetch", () => {
  it("keeps a message the stream brought while the page was on its way", async () => {
    let answer!: (page: MessagePage) => void;
    api.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const { result } = renderHook(() => useChatStream("Home", { hasMore: false, messages: [message("m1", "user", "one", 1)] }));
    act(() => listeners.forEach((fn) => fn({ type: "ask.opened", data: { clot: "Home" }, id: "1" })));
    act(() => listeners.forEach((fn) => fn({ type: "message.created", data: { clot: "Home", message: message("new", "clot", "just now", 5) }, id: "2" })));
    await act(async () => answer({ hasMore: false, messages: [message("m1", "user", "one", 1)] }));
    expect(result.current.items.map((i) => i.message.id)).toEqual(["m1", "new"]);
  });

  it("keeps an update of a message that came while an older page was on its way, had the chat the message yet or not", async () => {
    let answer!: (page: MessagePage) => void;
    api.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const { result } = renderHook(() => useChatStream("Home", { hasMore: false, messages: [message("m1", "user", "one", 1)] }));
    const emit = (type: string, data: Record<string, unknown>) => act(() => listeners.forEach((fn) => fn({ type, data: { clot: "Home", ...data }, id: "1" })));
    emit("ask.opened", {});
    emit("message.updated", { message: { ...message("m1", "user", "one", 1), data: { step: 2 } } });
    emit("message.updated", { message: { ...message("m2", "clot", "two", 2), data: { step: 2 } } });
    await act(async () => answer({ hasMore: false, messages: [message("m2", "clot", "two", 2), message("m1", "user", "one", 1)] }));
    expect(result.current.items.map((i) => i.message.data)).toEqual([{ step: 2 }, { step: 2 }]);
  });
});

describe("the rewind button on bubbles", () => {
  const list = (items: Item[], extra: { onRewind?: (id: string) => void } = { onRewind: () => undefined }) => render(<MessageList items={items} openAsks={[]} outcomes={{}} focusAsk={undefined} onRetry={() => undefined} {...extra} />);

  it("is on the user's bubbles of the current session, and calls back with the message id", () => {
    const onRewind = vi.fn();
    list([{ message: message("m1", "user", "one", 1) }, { message: message("r1", "clot", "reply", 2) }, { message: message("m2", "user", "two", 3) }], { onRewind });
    const buttons = screen.getAllByRole("button", { name: "Rewind to here" });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1]!);
    expect(onRewind).toHaveBeenCalledWith("m2");
  });

  it("is not on a bubble of an earlier session, or one that is sending or failed", () => {
    list([
      { message: message("old", "user", "old", 1, "s0") },
      { message: message("now", "user", "now", 2, "s1") },
      { message: message("sending", "user", "sending", 3, null), status: "sending" },
      { message: message("failed", "user", "failed", 4, null), status: "failed" },
    ]);
    const buttons = screen.getAllByRole("button", { name: "Rewind to here" });
    expect(buttons).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("is quiet until hover or focus on a pointer device and always there on touch", () => {
    list([{ message: message("m1", "user", "one", 1) }]);
    const cls = screen.getByRole("button", { name: "Rewind to here" }).className;
    expect(cls).toContain("opacity-0");
    expect(cls).toContain("group-hover/bubble:opacity-100");
    expect(cls).toContain("focus-visible:opacity-100");
    expect(cls).toContain("pointer-coarse:opacity-100");
  });

  it("is not on an answer given to the setup chat", () => {
    list([{ message: { ...message("s1", "user", "That's right", 1), data: { setup: true } } }, { message: message("m1", "user", "one", 2) }]);
    expect(screen.getAllByRole("button", { name: "Rewind to here" })).toHaveLength(1);
  });

  it("has no button when no handler is given", () => {
    list([{ message: message("m1", "user", "one", 1) }], {});
    expect(screen.queryByRole("button", { name: "Rewind to here" })).toBeNull();
  });
});
