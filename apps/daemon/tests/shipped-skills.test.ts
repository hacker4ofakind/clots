import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { lint } from "@clots/claritee";

const DIR = "plugin/skills";

describe("the shipped skills", () => {
  it.each(fs.readdirSync(DIR))("%s has its folder's name and a description on one line", (name) => {
    const front = /^---\r?\nname: (.+)\r?\ndescription: (.+)\r?\n---\r?\n/.exec(fs.readFileSync(`${DIR}/${name}/SKILL.md`, "utf8"));
    expect(front?.[1]).toBe(name);
    expect(front![2]!.length).toBeLessThanOrEqual(1024);
  });

  it("dataviz shows a chart a reply can hold", () => {
    const blocks = [...fs.readFileSync(`${DIR}/dataviz/SKILL.md`, "utf8").matchAll(/```claritee\n([\s\S]*?)\n```/g)].map((m) => m[1]!);
    expect(blocks).toHaveLength(1);
    expect(lint(blocks[0]!, "inline")).toEqual([]);
  });
});
