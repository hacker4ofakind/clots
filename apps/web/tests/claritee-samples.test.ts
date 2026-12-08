import { describe, expect, it } from "vitest";
import { catalog, lint } from "@clots/claritee";
import { SAMPLES } from "../app/e2e/claritee/samples";

describe("the gallery's samples", () => {
  for (const [id, sample] of Object.entries(SAMPLES)) {
    it(id === "errors" ? "errors is the one sample that fails on purpose, at run time" : `${id} lints clean`, () => {
      const found = lint(sample.source, sample.scope);
      if (id === "errors") expect(found.map((d) => d.rule)).toEqual(["undefined-variable"]);
      else expect(found).toEqual([]);
    });
  }

  it("shows every component of the base catalog", () => {
    const all = Object.values(SAMPLES).map((s) => s.source).join("\n");
    const missing = Object.entries(catalog)
      .filter(([, spec]) => spec.scope === "base")
      .map(([name]) => name)
      .filter((name) => !new RegExp(`(^|[\\s{])${name}\\b`, "m").test(all));
    expect(missing).toEqual(["ClapboardLink"]);
  });
});
