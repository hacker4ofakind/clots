// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { uiPrefsSchema, type ClotSummary } from "@clots/ui-api-schemas";

const stream: { onEvent?: (event: { type: string; data: unknown; id: string }) => void; onOpen?: () => void } = {};
vi.mock("@/lib/stream", () => ({ useStream: (handlers: typeof stream) => (Object.assign(stream, handlers), "up") }));
vi.mock("next-themes", () => ({ useTheme: () => ({ setTheme: () => undefined }) }));
vi.mock("sonner", () => ({ toast: () => undefined }));
/** The answers to GET /clots still on their way, oldest first. */
let lists: ((clots: ClotSummary[]) => void)[] = [];
vi.mock("@/lib/api-client", () => ({
  ApiFailure: class extends Error {},
  api: async (path: string) => (path === "/clots" ? new Promise((resolve) => lists.push(resolve)) : path === "/asks" ? [] : path === "/settings/ui" ? uiPrefsSchema.parse({}) : Promise.reject(new Error("not here"))),
}));

import { AppStateProvider, useAppState } from "@/components/clots/app-state";

const clot = (state: ClotSummary["state"]) => ({ name: "home", state, unread: 0, waiting: 0 }) as unknown as ClotSummary;
const State = () => <p data-testid="state">{useAppState().clots[0]?.state}</p>;
const shown = () => screen.getByTestId("state").textContent;
const say = (state: string) => act(() => stream.onEvent!({ type: "clot.state", data: { clot: "home", state }, id: "1" }));
const open = () => act(async () => stream.onOpen!());
const answer = (nth: number, state: ClotSummary["state"]) => act(async () => lists[nth]!([clot(state)]));

beforeEach(() => {
  lists = [];
  render(<AppStateProvider initial={{ clots: [clot("idle")], asks: [], prefs: undefined }}><State /></AppStateProvider>);
});
afterEach(cleanup);

it("keeps what the stream said of a Clot while the list was on its way, whatever that older list says", async () => {
  await open();
  say("working");
  await answer(0, "idle");
  expect(shown()).toBe("working");
});

it("takes the list's word for what the stream said before the list was asked for", async () => {
  say("working");
  await open();
  await answer(0, "idle");
  expect(shown()).toBe("idle");
});

it("does not let an older list that arrives last undo what was said after it was asked for", async () => {
  await open();
  say("working");
  await open();
  await answer(1, "working");
  await answer(0, "idle");
  expect(shown()).toBe("working");
});
