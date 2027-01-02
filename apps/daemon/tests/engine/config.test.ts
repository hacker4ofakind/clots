import { describe, expect, it } from "vitest";
import { engineConfig } from "../../src/engine/container.js";

describe("the engine's configuration", () => {
  // OpenCode's own default unloads a folder after an hour, and the plugin with it: the watch then restarted a healthy engine every hour.
  it("never has a folder unloaded", () => {
    expect(engineConfig()).toMatchObject({ experimental: { location_idle_timeout: false } });
  });
});
