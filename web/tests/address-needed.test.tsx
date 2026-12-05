// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/lib/api-client", () => ({ api, ApiFailure: class extends Error {} }));

import { AddressNeeded } from "@/components/clots/address-form";

afterEach(cleanup);

/** Each call of the daemon, answered when the test says. */
function answers() {
  const open: ((value: unknown) => void)[] = [];
  api.mockImplementation(() => new Promise((resolve) => open.push(resolve)));
  return (i: number, value: unknown) => act(async () => open[i]!(value));
}

describe("asking for the public address where something needs it", () => {
  it("keeps what the user sent since the first look, and goes on once when two answers bring an address", async () => {
    const answer = answers();
    const found = vi.fn();
    render(<AddressNeeded lead="Needed." onFound={found} />);
    fireEvent.change(screen.getByLabelText("Public address"), { target: { value: "https://mine.example.org" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    // The first look comes back late: the save is still on its way.
    await answer(0, { problem: "signed-out", port: 8787 });
    expect(screen.getByRole("button", { name: "Check again" })).toHaveProperty("disabled", true);
    expect(screen.getByText(/Sign Tailscale in/)).toBeTruthy();
    await answer(1, { url: "https://mine.example.org", port: 8787 });
    expect(found).toHaveBeenCalledTimes(1);
  });

  it("goes on once when the first look and a check both find one", async () => {
    const answer = answers();
    const found = vi.fn();
    render(<AddressNeeded lead="Needed." onFound={found} />);
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await answer(0, { url: "https://box.tail.ts.net", port: 8787 });
    await answer(1, { url: "https://box.tail.ts.net", port: 8787 });
    expect(found).toHaveBeenCalledTimes(1);
  });
});
