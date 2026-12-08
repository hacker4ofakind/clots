import { afterEach, describe, expect, it, vi } from "vitest";

async function distDir(nodeEnv: string): Promise<string | undefined> {
  vi.resetModules();
  vi.stubEnv("NODE_ENV", nodeEnv);
  vi.stubEnv("NEXT_DIST_DIR", ".next-e2e");
  return (await import("../next.config")).default.distDir;
}

describe("the build folder", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("takes NEXT_DIST_DIR in development, for the e2e dev server", async () => {
    expect(await distDir("development")).toBe(".next-e2e");
  });

  it("is .next in production whatever NEXT_DIST_DIR says, as Turborepo saves only that", async () => {
    expect(await distDir("production")).toBe(".next");
  });
});
