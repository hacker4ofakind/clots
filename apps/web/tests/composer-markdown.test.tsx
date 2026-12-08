// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/clots/app-state", () => ({ useAppState: () => ({ connection: "up" }) }));
vi.mock("@/lib/viewport", () => ({ useViewport: () => ({ keyboard: false }) }));
vi.mock("@/lib/api-client", () => ({ api: vi.fn(async () => []) }));
vi.mock("sonner", () => ({ toast: vi.fn() }));

import { Composer, type ComposerHandle } from "@/components/clots/composer";
import { Markdown } from "@/components/clots/markdown";
import { SidePaneProvider } from "@/components/clots/side-pane";
import { editor, keys, press, textbox, value } from "./composer-box";

beforeEach(() => {
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) });
  window.requestAnimationFrame = ((fn: FrameRequestCallback) => (fn(0), 0)) as typeof window.requestAnimationFrame;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const onSend = vi.fn();
const ref = createRef<ComposerHandle>();
const show = async () => {
  onSend.mockClear();
  render(<Composer clot="Home" label="Home" onSend={onSend} ref={ref} />);
  await act(async () => void (await Promise.resolve()));
};
const has = (selector: string) => textbox().querySelector(selector)?.textContent;

describe("formatting as it is typed", () => {
  it("shows bold, italic, struck and code text, and sends the Markdown", async () => {
    await show();
    keys("**bold** *italic* ~~gone~~ `code` end");
    expect([has("strong"), has("em"), has("s"), has("code")]).toEqual(["bold", "italic", "gone", "code"]);
    press("Enter");
    expect(onSend).toHaveBeenCalledWith({ text: "**bold** *italic* ~~gone~~ `code` end", images: [] });
  });

  it("makes lists with Shift+Enter for the next item and Tab to indent", async () => {
    await show();
    keys("- one");
    press("Enter", { shiftKey: true });
    keys("two");
    press("Tab");
    expect(textbox().querySelector("ul ul li")?.textContent).toBe("two");
    press("Enter", { shiftKey: true });
    keys("three");
    press("Tab", { shiftKey: true });
    expect(value()).toBe("- one\n    - two\n- three");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("numbers a list", async () => {
    await show();
    keys("1. first");
    press("Enter", { shiftKey: true });
    keys("second");
    expect(textbox().querySelectorAll("ol li")).toHaveLength(2);
    expect(value()).toBe("1. first\n2. second");
  });

  it("turns an indented number into a bullet, and back", async () => {
    await show();
    keys("1. one");
    press("Enter", { shiftKey: true });
    press("Tab");
    keys("- two");
    expect(textbox().querySelector("ol ul li")?.textContent).toBe("two");
    press("Enter", { shiftKey: true });
    press("Tab");
    keys("1. three");
    expect(textbox().querySelector("ol ul ol li")?.textContent).toBe("three");
  });

  it("opens a code block from three backticks and Enter, without sending", async () => {
    await show();
    keys("```");
    press("Enter");
    keys("a <b> & c");
    press("Enter", { shiftKey: true });
    keys("**d**");
    expect(onSend).not.toHaveBeenCalled();
    expect(value()).toBe("```\na <b> & c\n**d**\n```");
  });

  it("keeps lines one break apart, as a plain box would", async () => {
    await show();
    keys("one");
    press("Enter", { shiftKey: true });
    keys("two");
    press("Enter", { shiftKey: true });
    press("Enter", { shiftKey: true });
    keys("three");
    expect(value()).toBe("one\ntwo\n\nthree");
  });
});

describe("pasting", () => {
  const paste = (text: string, html = "") => act(() => void fireEvent.paste(textbox(), { clipboardData: { files: [], getData: (type: string) => (type === "text/plain" ? text : html) } }));

  it("takes the text as it is, blank lines and all, not the other program's formatting", async () => {
    await show();
    paste("# a\r\n\r\n    __init__ **b**", "<h1>a</h1>");
    expect(value()).toBe("# a\n\n    __init__ **b**");
    expect(textbox().querySelector("h1, strong")).toBeNull();
  });

  it("goes into a code block as lines of it", async () => {
    await show();
    keys("```");
    press("Enter");
    paste("a\n\nb");
    expect(value()).toBe("```\na\n\nb\n```");
  });
});

describe("what the box does not format", () => {
  const restore = async (text: string) => {
    await show();
    act(() => ref.current!.restore(text, []));
    // Typing and deleting makes the box write its content out again, rather than give back the string it was given.
    act(() => void editor().commands.focus("end"));
    return value();
  };

  it.each([
    "use <Button> & a_b *.ts, 2 * 3 [x] ~/.claude",
    "[docs](https://a.com) https://b.com/a_b_c a_b@x.com <c@x.com>",
    "<div>hi</div>",
    "| a | b |\n|---|---|\n| 1 | 2 |",
    "![chart](http://x/y.png)",
    "a \\* not italic",
    "one\ntwo\n\nthree",
    "**bold**\n\n- a\n    - b\n\n3. c\n4. d\n\n> quoted\n\n## Heading\n\n```js\nconst x = '<y>';\n```",
    "- [ ] open\n- [x] done",
  ])("keeps %j as it was", async (text) => {
    expect(await restore(text)).toBe(text);
  });
});

describe("a user's message", () => {
  const html = (text: string) => renderToStaticMarkup(<SidePaneProvider><Markdown typed text={text} /></SidePaneProvider>);

  it("is formatted, with its line breaks kept", () => {
    const out = html("**bold** and\nnext line\n\n- a\n    - b\n\n3. c");
    expect(out).toContain("<strong>bold</strong>");
    expect(out).toContain("<br/>");
    expect(out).toMatch(/<ul[^>]*>\s*<li[^>]*>a\s*<ul/);
    expect(out).toContain('<ol start="3"');
  });

  it("shows HTML as the text it is", () => {
    expect(html("use <Button> here")).toContain("&lt;Button&gt;");
    expect(html("<div>hi</div>")).toContain("&lt;div&gt;hi&lt;/div&gt;");
  });
});
