// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/clots/app-state", () => ({ useAppState: () => ({ connection: "up" }) }));
vi.mock("@/lib/viewport", () => ({ useViewport: () => ({ keyboard: false }) }));
vi.mock("@/lib/api-client", () => ({ api: vi.fn(async () => []) }));
vi.mock("@/lib/images", () => ({ prepareImage: vi.fn(async (file: File) => `data:image/png;base64,${file.name}`) }));
vi.mock("sonner", () => ({ toast: vi.fn() }));

import { Composer, type ComposerHandle } from "@/components/clots/composer";
import { readDraft } from "@/lib/draft";

const textbox = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const flush = () => act(async () => void (await Promise.resolve()));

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

const show = (props: { working?: boolean; onStop?: () => void } = {}, ref?: React.Ref<ComposerHandle>) => render(<Composer clot="Home" label="Home" onSend={() => undefined} ref={ref} {...props} />);

describe("the Stop button", () => {
  it("replaces the arrow while the Clot works and the box is empty, and calls onStop once", () => {
    const onStop = vi.fn();
    show({ working: true, onStop });
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("is an outline button, not the primary one", () => {
    show({ working: true, onStop: () => undefined });
    expect(screen.getByRole("button", { name: "Stop" }).getAttribute("data-variant")).toBe("outline");
  });

  it("gives the arrow back as soon as something is typed, and Stop again when it is deleted", () => {
    show({ working: true, onStop: () => undefined });
    fireEvent.change(textbox(), { target: { value: "x" } });
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    fireEvent.change(textbox(), { target: { value: "" } });
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
  });

  it("gives the arrow back for a box with only a picture", async () => {
    show({ working: true, onStop: () => undefined });
    const input = document.querySelector("input[type=file]") as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(["x"], "pic.png", { type: "image/png" })] } });
    await flush();
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("shows the arrow when the Clot is idle", () => {
    show({ working: false, onStop: () => undefined });
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });
});

describe("restoring a rewound message", () => {
  it("puts the text in the box with the caret at its end, attaches the pictures, and keeps the draft in storage", async () => {
    const ref = createRef<ComposerHandle>();
    show({}, ref);
    act(() => ref.current!.restore("Whats the capitl", ["data:image/png;base64,AAA"]));
    await flush();
    expect(textbox().value).toBe("Whats the capitl");
    expect(textbox().selectionStart).toBe("Whats the capitl".length);
    expect(readDraft("Home")).toBe("Whats the capitl");
    expect(screen.getAllByRole("button", { name: "Remove image" })).toHaveLength(1);
  });

  it("replaces text that was already typed, in the box and in storage", async () => {
    const ref = createRef<ComposerHandle>();
    show({}, ref);
    fireEvent.change(textbox(), { target: { value: "draft text" } });
    act(() => ref.current!.restore("describe this", []));
    await flush();
    expect(textbox().value).toBe("describe this");
    expect(textbox().selectionStart).toBe("describe this".length);
    expect(readDraft("Home")).toBe("describe this");
  });

  it("replaces the attached pictures with the message's pictures", async () => {
    const ref = createRef<ComposerHandle>();
    show({}, ref);
    const input = document.querySelector("input[type=file]") as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(["x"], "a.png", { type: "image/png" }), new File(["x"], "b.png", { type: "image/png" })] } });
    await flush();
    expect(screen.getAllByRole("button", { name: "Remove image" })).toHaveLength(2);
    act(() => ref.current!.restore("again", ["data:image/png;base64,RESTORED"]));
    await flush();
    expect(screen.getAllByRole("button", { name: "Remove image" })).toHaveLength(1);
    expect(document.querySelector("img[src*='RESTORED'], [src*='RESTORED']")).not.toBeNull();
  });

  it("clears the attached pictures when the message had none", async () => {
    const ref = createRef<ComposerHandle>();
    show({}, ref);
    const input = document.querySelector("input[type=file]") as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(["x"], "a.png", { type: "image/png" })] } });
    await flush();
    expect(screen.getAllByRole("button", { name: "Remove image" })).toHaveLength(1);
    act(() => ref.current!.restore("just text", []));
    await flush();
    expect(screen.queryByRole("button", { name: "Remove image" })).toBeNull();
    expect(textbox().value).toBe("just text");
  });

  it("keeps every restored picture and holds the send back until there are six or fewer", async () => {
    const ref = createRef<ComposerHandle>();
    show({}, ref);
    act(() => ref.current!.restore("x", Array.from({ length: 9 }, (_, i) => `data:image/png;base64,${i}`)));
    await flush();
    expect(screen.getAllByRole("button", { name: "Remove image" })).toHaveLength(9);
    expect(screen.queryByRole("button", { name: "Send" })?.hasAttribute("disabled") ?? true).toBe(true);
  });
});
