// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { KeyRow } from "@clots/ui-api-schemas";

const api = vi.fn();
vi.mock("@/lib/api-client", async (original) => ({ ...(await original<typeof import("@/lib/api-client")>()), api: (...args: unknown[]) => api(...args) }));
vi.mock("@/components/clots/app-state", () => ({ useAppState: () => ({ subscribe: () => () => undefined, onResync: () => () => undefined }) }));

import { ApiFailure } from "@/lib/api-client";
import { mcpOutcome } from "@/components/clots/import/services-step";
import { Keys } from "@/components/clots/settings/keys";

afterEach(cleanup);

describe("Settings' keys", () => {
  it("shows that they are on their way, never that there are none, until the daemon has said", async () => {
    let answer!: (rows: KeyRow[]) => void;
    api.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    render(<Keys />);
    expect(screen.getByRole("status", { name: "Loading Keys" })).toBeTruthy();
    expect(screen.queryByText("No key is stored.")).toBeNull();
    await act(async () => answer([]));
    expect(screen.queryByRole("status", { name: "Loading Keys" })).toBeNull();
    expect(screen.getByText("No key is stored.")).toBeTruthy();
  });

  it("says the list could not be loaded, with a Retry, when the daemon does not answer, and never that there are none", async () => {
    api.mockImplementation(() => Promise.reject(new ApiFailure(500, null)));
    render(<Keys />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText("Couldn't load this page.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByText("No key is stored.")).toBeNull();
    api.mockImplementation(async () => []);
    await act(async () => screen.getByRole("button", { name: "Retry" }).click());
    expect(screen.getByText("No key is stored.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps Add key off while the list is unavailable, and on once it is there", async () => {
    api.mockImplementation(() => Promise.reject(new ApiFailure(500, null)));
    render(<Keys />);
    await screen.findByRole("alert");
    expect((screen.getByRole("button", { name: /Add key/ }) as HTMLButtonElement).disabled).toBe(true);
    api.mockImplementation(async () => []);
    await act(async () => screen.getByRole("button", { name: "Retry" }).click());
    expect((screen.getByRole("button", { name: /Add key/ }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("a service that did not start", () => {
  const said = (reason: string | undefined) => mcpOutcome({ ok: true, name: "docs", oauth: false, status: "failing", ...(reason === undefined ? {} : { reason }) }, "home").text;

  it("says why in words for people, never a library's own", () => {
    expect(said("fetch failed")).toBe("Added, but it didn't start. The connection failed. Check the internet connection and try again.");
    expect(said("spawn xyz EACCES")).toBe("Added, but it didn't start. Its state is under Settings, Integrations.");
    expect(said(undefined)).toBe("Added, but it didn't start. Its state is under Settings, Integrations.");
  });
});
