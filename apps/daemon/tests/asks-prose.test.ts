import { describe, expect, it } from "vitest";
import { configKind } from "../src/asks/config.js";
import { mcpKind } from "../src/asks/mcp.js";
import { memoryKind } from "../src/asks/memory.js";
import { ruleKind } from "../src/asks/rule.js";
import { skillKind } from "../src/asks/skill.js";

// The email and intervention cards are checked in their own files. A view reads none of what a kind acts with.
const none = {} as never;
const open = { deadline: null };

describe("how an ask's body is set", () => {
  it("marks a body of words as prose, so it is not shown as code", () => {
    expect(memoryKind(none).view("graphite", { file: "tone.md", text: "Write plainly." }, open).bodyProse).toBe(true);
    expect(ruleKind(none).view("graphite", { scope: "global", edit: { op: "add_guidance", line: "x" }, file: "graphite", text: 'Add triage guidance: "x"' }, open).bodyProse).toBe(true);
    const skills = { list: () => [{ name: "post-reply", description: "Posts a reply." }] };
    expect(skillKind({ skills, scopeOf: () => "graphite" } as never).view("graphite", { clot: "graphite", name: "post-reply" }, open).bodyProse).toBe(true);
  });

  it("leaves a call's arguments and a setting's value as code", () => {
    expect(mcpKind(none).view("graphite", { server: "s", tool: "t", args: { text: "Hello" }, hash: "h", description: "", outsider: false }, open).bodyProse).toBeUndefined();
    expect(configKind(none).view("graphite", { key: "ui", value: { on: true } } as never, open).bodyProse).toBeUndefined();
  });
});
