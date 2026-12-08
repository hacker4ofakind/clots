import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER } from "next/constants";
import { afterEach, describe, expect, it, vi } from "vitest";
import config from "../next.config";

describe("the build folder", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("takes NEXT_DIST_DIR in the dev server, for the e2e run", () => {
    vi.stubEnv("NEXT_DIST_DIR", ".next-e2e");
    expect(config(PHASE_DEVELOPMENT_SERVER).distDir).toBe(".next-e2e");
  });

  it("is .next for a build and its server whatever NEXT_DIST_DIR and NODE_ENV say, as Turborepo saves only that", () => {
    vi.stubEnv("NEXT_DIST_DIR", ".next-e2e");
    vi.stubEnv("NODE_ENV", "development");
    expect(config(PHASE_PRODUCTION_BUILD).distDir).toBe(".next");
    expect(config(PHASE_PRODUCTION_SERVER).distDir).toBe(".next");
  });
});
