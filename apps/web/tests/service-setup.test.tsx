// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { api, Failure } = vi.hoisted(() => ({
  api: vi.fn(),
  Failure: class extends Error {
    constructor(readonly body: unknown) {
      super("refused");
    }
  },
}));
vi.mock("@/lib/api-client", () => ({ api, ApiFailure: Failure }));

import { useServiceSetup } from "@/components/clots/import/services-step";
import type { Manifest } from "@/lib/import/scan";

afterEach(cleanup);

const service = (name: string) => ({ plugin: name, pluginId: `${name}@m`, server: { name, url: `https://${name}.example.com/mcp`, args: [], headers: {}, env: {} }, secrets: {}, needs: [] });
const options = {
  manifest: { services: [service("first"), service("second")] } as unknown as Manifest,
  clots: [{ name: "home", repository: null }],
  current: { plugins: [], skills: [], tools: [], mcpServers: [], rules: [] },
  chosen: new Map([["first@m", null], ["second@m", null]]),
  onUnfinished: () => undefined,
  auto: true,
};

describe("setting services up without a public address", () => {
  it("asks for it only once the batch has ended, so what it starts never runs beside it", async () => {
    let finishSecond!: () => void;
    api.mockImplementation((path: string, o?: { body: { server?: { name: string } } }) => {
      if (path === "/import/services/match") return Promise.resolve({ composio: false, matches: {}, configured: [] });
      if (o!.body.server!.name === "first") return Promise.reject(new Failure({ details: { needsAddress: true } }));
      return new Promise((resolve) => (finishSecond = () => resolve({ status: "connected" })));
    });
    const { result } = renderHook(() => useServiceSetup(options));
    await waitFor(() => expect(result.current.outcomes["mcp-0"]?.state).toBe("address"));
    await waitFor(() => expect(finishSecond).toBeDefined());
    expect(result.current).toMatchObject({ running: true, needsAddress: false });
    await act(async () => finishSecond());
    await waitFor(() => expect(result.current).toMatchObject({ running: false, needsAddress: true }));
  });
});
