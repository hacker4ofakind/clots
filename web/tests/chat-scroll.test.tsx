// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api-client", () => ({ api: vi.fn() }));

import { useChatScroll } from "@/components/clots/use-chat-scroll";

/** What the hook watches the content's height with: jsdom has none, so the test fires it. */
let resized: () => void;
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A scroller 500 px high whose content's height a test sets: jsdom has no layout of its own. */
function setup() {
  let height = 1000;
  let hook!: ReturnType<typeof useChatScroll>;
  const items: never[] = [];
  function Chat() {
    hook = useChatScroll({ clot: "Home", items, setItems: () => undefined, hasMore: false, setHasMore: () => undefined, focusAsk: undefined });
    return (
      <div ref={hook.scroller}>
        <div ref={hook.content} />
      </div>
    );
  }
  const view = render(<Chat />);
  const el = view.container.firstElementChild as HTMLDivElement;
  Object.defineProperty(el, "clientHeight", { value: 500 });
  Object.defineProperty(el, "scrollHeight", { get: () => height });
  // As a browser keeps it: never past the end.
  let top = 0;
  Object.defineProperty(el, "scrollTop", { get: () => top, set: (value: number) => void (top = Math.min(value, height - 500)) });
  return {
    el,
    followEnd: () => act(() => hook.jumpToEnd()),
    /** The user's view is at `top`, and the scroll event of it is handled now. */
    scrolled: (top: number) => {
      el.scrollTop = top;
      act(() => hook.onScroll());
    },
    grow: (by: number) => (height += by),
  };
}

describe("following the end of a chat", () => {
  it("is not left when the content below grew before the scroll event was handled", () => {
    const chat = setup();
    chat.scrolled(500);
    // A card drew its controls: the view did not move, but the end is now further down.
    chat.grow(200);
    chat.scrolled(500);
    act(() => resized());
    expect(chat.el.scrollTop).toBe(700);
  });

  it("is left by a scroll up that comes before the chat's own scroll was handled", () => {
    const chat = setup();
    chat.followEnd();
    // The user's wheel moves the view up before any event of the jump to the end has run.
    chat.scrolled(300);
    chat.grow(200);
    act(() => resized());
    expect(chat.el.scrollTop).toBe(300);
  });

  it("stays at the end over a line that went and came back within one frame, which changes no height", async () => {
    const chat = setup();
    chat.scrolled(500);
    // A card's error was cleared: the content shrank and the browser moved the view up with it, then the error came back.
    chat.scrolled(474);
    const line = document.createElement("p");
    await act(async () => void chat.el.firstElementChild!.append(line));
    expect(chat.el.scrollTop).toBe(500);
  });

  it("is left by a scroll up whose event has not come yet, whatever is drawn or resized in between", async () => {
    const chat = setup();
    chat.followEnd();
    // The user's view moved up; no scroll event has been handled.
    chat.el.scrollTop = 100;
    chat.grow(200);
    act(() => resized());
    await act(async () => void chat.el.firstElementChild!.append(document.createElement("p")));
    expect(chat.el.scrollTop).toBe(100);
  });

  it("is left when the user scrolls up", () => {
    const chat = setup();
    chat.scrolled(500);
    chat.scrolled(200);
    chat.grow(200);
    act(() => resized());
    expect(chat.el.scrollTop).toBe(200);
  });
});
