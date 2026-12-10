import { COMMAND_LIST, parseCommand } from "@clots/daemon/commands.js";
import { describe, expect, it } from "vitest";
import { commandLength } from "@/lib/commands";

/** The part of a message the composer sets in mono. */
const mono = (text: string) => text.slice(0, commandLength(text));

describe("the part of a message that is a command", () => {
  it.each([
    ["/close", "/close"],
    ["/close nosummary", "/close nosummary"],
    ["/close without summary", "/close without summary"],
    ["/CLOSE Without   Summary", "/CLOSE Without   Summary"],
    ["/effort low", "/effort low"],
    ["/effort medium", "/effort medium"],
    ["/rules undo", "/rules undo"],
    ["/permissions undo", "/permissions undo"],
    ["/memory undo", "/memory undo"],
    ["/spend", "/spend"],
    ["/calendar undo", "/calendar undo"],
    ["/composio undo", "/composio undo"],
    ["/composio reconnect gmail:work", "/composio reconnect gmail:work"],
  ])("is all of %j, which the daemon runs", (text, expected) => {
    expect(mono(text)).toBe(expected);
    expect(["none", "invalid"]).not.toContain(parseCommand(text).kind);
  });

  it.each([
    ["/effort low fix the footer", "/effort low"],
    ["/effort low\nfix the footer", "/effort low"],
    ["/effort medium low", "/effort medium"],
    ["/effort high please", "/effort"],
    ["/close this issue", "/close"],
    ["/close without a doubt", "/close without"],
    ["/rules are strict", "/rules"],
    ["/spend less", "/spend"],
    ["/composio reconnect gmail:work now", "/composio reconnect gmail:work"],
    ["/close ", "/close"],
    ["/close\nnosummary", "/close"],
  ])("stops in %j where the command does", (text, expected) => {
    expect(mono(text)).toBe(expected);
  });

  it.each(["/", "/c", "/clo", "/close no", "/close without sum", "/effort me", "/composio re"])("takes %j, still being typed, whole", (text) => {
    expect(mono(text)).toBe(text === "/" ? "" : text);
  });

  it.each(["", "hello", " /close", "a /close", "/ close", "/clo ", "/closed", "/home/me/notes is gone"])("is none of %j", (text) => {
    expect(commandLength(text)).toBe(0);
  });

  it("knows every command the menu lists", () => {
    for (const { name } of COMMAND_LIST) expect(mono(`/${name} `)).toBe(`/${name}`);
  });
});
