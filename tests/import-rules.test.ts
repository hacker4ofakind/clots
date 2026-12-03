import { describe, expect, it } from "vitest";
import { rulesPrompt } from "../src/import/rules.js";

describe("rulesPrompt", () => {
  it("is empty with no rules", () => {
    expect(rulesPrompt([])).toBe("");
  });

  it("heads each rule with its path, CLAUDE.md first, then by path, with its frontmatter removed", () => {
    const block = rulesPrompt([
      { path: "rules/b/style.md", text: "Write short sentences.\n" },
      { path: "rules/a/style.md", text: "---\npaths:\n  - src/**\n  - \"*.ts\"\n---\nUse tabs.\n" },
      { path: "CLAUDE.md", text: "﻿---\r\ndescription: mine\r\n---\r\nBe kind.\r\n" },
      { path: "rules/c.md", text: "---\npaths: docs/**\n---\nKeep docs current." },
    ]);
    expect(block).toBe(
      [
        "## The user's rules",
        "These come from the user's Claude Code setup and apply to all work.",
        "",
        "### CLAUDE.md",
        "Be kind.",
        "",
        "### rules/a/style.md",
        "Only for files matching: src/**, *.ts",
        "Use tabs.",
        "",
        "### rules/b/style.md",
        "Write short sentences.",
        "",
        "### rules/c.md",
        "Only for files matching: docs/**",
        "Keep docs current.",
      ].join("\n"),
    );
  });
});
