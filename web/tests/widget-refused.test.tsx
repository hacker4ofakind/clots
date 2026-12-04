// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.fn();
vi.mock("@/lib/api-client", async (original) => ({ ...(await original<typeof import("@/lib/api-client")>()), api: (...args: unknown[]) => api(...args) }));
vi.mock("@/components/clots/clapboard-link", () => ({ useOpenClapboard: () => () => undefined }));
vi.mock("@/components/clots/app-state", () => ({ useAppState: () => ({}) }));

import { ApiFailure } from "@/lib/api-client";
import { ChatRefetch } from "@/components/clots/chat-refetch";
import { WidgetBlockView } from "@/components/clots/widget-block";

const SOURCE = "Options check name=use {\n  Item value=personal { Organize my personal life }\n}\nButton submit { Next }";
const refetch = vi.fn(async () => undefined);
const show = (withdrawn?: boolean) =>
  render(
    <ChatRefetch value={refetch}>
      <WidgetBlockView clot="home" messageId="m1" block={{ index: 0, status: "ok" }} source={SOURCE} withdrawn={withdrawn} />
    </ChatRefetch>,
  );
const next = () => screen.getByRole("button", { name: "Next" }) as HTMLButtonElement;
const press = () => act(async () => void fireEvent.click(next()));

beforeEach(() => {
  api.mockReset();
  refetch.mockClear();
});
afterEach(cleanup);

describe("a refused widget submit", () => {
  it("says why under the widget, which unlocks, and clears it at the next change", async () => {
    api.mockRejectedValue(new ApiFailure(400, { error: "Pick one or both." }));
    show();
    await press();
    expect(screen.getByRole("alert").textContent).toBe("Pick one or both.");
    expect(next().disabled).toBe(false);
    expect(refetch).not.toHaveBeenCalled();
    await act(async () => void fireEvent.click(screen.getByText("Organize my personal life")));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("fetches the chat again when the step is done, so the widget shows as it now is", async () => {
    api.mockRejectedValue(new ApiFailure(409, { error: "That step is done." }));
    show();
    await press();
    expect(screen.getByRole("alert").textContent).toBe("That step is done.");
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("sends the same message ID when it is pressed again", async () => {
    api.mockRejectedValueOnce(new ApiFailure(0, { error: "network", code: "network" })).mockResolvedValue({});
    show();
    await press();
    await press();
    const ids = api.mock.calls.map((call) => (call[1] as { body: { id: string } }).body.id);
    expect(ids[0]).toBe(ids[1]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(next().disabled).toBe(true);
  });

  it("cannot be used once the widget was replaced", async () => {
    show(true);
    expect(next().disabled).toBe(true);
    const choice = screen.getByRole("button", { name: "Organize my personal life" }) as HTMLButtonElement;
    expect(choice.disabled).toBe(true);
    expect(choice.getAttribute("aria-pressed")).toBe("false");
  });
});
