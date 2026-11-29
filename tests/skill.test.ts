import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { catalog, lint } from "@clots/claritee";
import { DESIGN_RULES } from "../src/claritee/prompt-section.js";
import { componentsMarkdown, exampleOf } from "../scripts/gen-clapboard-components.mjs";

const DIR = "plugin/skills/clapboards";
const read = (file: string) => fs.readFileSync(`${DIR}/${file}`, "utf8");
const components = read("components.md");

/** The ```claritee blocks of a Markdown file. */
const examples = (text: string): string[] => [...text.matchAll(/```claritee\n([\s\S]*?)\n```/g)].map((m) => m[1]!);
/** A Clapboard needs a Title; an example that is not about Title gets one. */
const asClapboard = (source: string): string => (/^Title\b/m.test(source) ? source : `Title { Example }\n${source}`);

describe("the Clapboards skill", () => {
  it("says when to use it in its description, and names its two other files", () => {
    const skill = read("SKILL.md");
    const front = /^---\nname: clapboards\ndescription: (.+)\n---/.exec(skill);
    expect(front).not.toBeNull();
    expect(front![1]).toMatch(/interactive/);
    expect(front![1]).toMatch(/too big for a reply/);
    expect(front![1]).toMatch(/more than once/);
    expect(skill).toContain("components.md");
    expect(skill).toMatch(/landing-pages\.md[^\n]*\n?/);
    expect(skill).toMatch(/only when designing a landing or marketing page/);
  });

  it("holds every design rule word for word, and the landing-page rules are in their own file", () => {
    const skill = read("SKILL.md");
    for (const rule of DESIGN_RULES) expect(skill, rule).toContain(`- ${rule}`);
    const landing = read("landing-pages.md");
    for (const rule of [
      "No stats or metrics after the hero that mean nothing.",
      "No made-up testimonials.",
      "No italicised random words in headlines.",
      "Not every section fades in.",
      "No numbered sections for everything.",
      "No three identical cards in a row.",
      "One or two calls to action on the page, never the same one repeated in a section.",
    ]) expect(landing, rule).toContain(`- ${rule}`);
  });

  it("names the daemon tools and each Clapboard-only component", () => {
    const skill = read("SKILL.md");
    for (const tool of ["clapboard_publish", "clapboard_list", "clapboard_unpublish", "clapboard_state", "clapboard_versions"]) expect(skill).toContain(tool);
    for (const [name, spec] of Object.entries(catalog)) if (spec.scope === "clapboard") expect(skill, name).toContain(`\`${name}\``);
  });

  it("lists every catalog component in components.md", () => {
    for (const name of Object.keys(catalog)) expect(components, name).toContain(`### \`${name}\``);
  });

  it("has examples that all pass the checker in a Clapboard, one for each component", () => {
    const found = examples(components);
    expect(found.length).toBe(Object.keys(catalog).length);
    for (const source of found) {
      const errors = lint(asClapboard(source), "clapboard").filter((d) => d.severity === "error");
      expect(errors, source).toEqual([]);
    }
  });

  it("is the file the catalog generates (run npm run gen:components when this fails)", () => {
    expect(components.replace(/\r\n/g, "\n")).toBe(componentsMarkdown());
    for (const name of Object.keys(catalog)) expect(exampleOf(name)).not.toBe("");
  });
});
