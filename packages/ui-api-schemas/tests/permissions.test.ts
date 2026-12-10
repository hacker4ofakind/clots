import { describe, expect, it } from "vitest";
import { globMatch, matchesRule, normaliseRule, parseRule, PermissionsSchema, type ParsedRule } from "../src/permissions";

const parsed = (text: string): ParsedRule => {
  const result = parseRule(text);
  if ("error" in result) throw new Error(`${text}: ${result.error}`);
  return result;
};
const matches = (rule: string, value: string) => matchesRule(parsed(rule), value);

describe("parseRule", () => {
  it.each([
    ["Bash(npm publish:*)", "native", "Bash", "npm publish:*"],
    ["Read(~/secrets/**)", "native", "Read", "~/secrets/**"],
    ["WebFetch(domain:example.com)", "native", "WebFetch", "domain:example.com"],
    ["WebSearch", "native", "WebSearch", undefined],
    ["Bash(echo $(date))", "native", "Bash", "echo $(date)"],
    ["Clots(email_send)", "clots", "Clots", "email_send"],
    ["Clots(*)", "clots", "Clots", "*"],
    ["Composio(LINEAR_DELETE_*)", "composio", "Composio", "LINEAR_DELETE_*"],
    ["Mcp(elevenlabs:*)", "mcp", "Mcp", "elevenlabs:*"],
    ["mcp__claude_ai_Slack__*", "connector", "mcp__claude_ai_Slack__*", undefined],
    ["Browser(*.chase.com)", "browser", "Browser", "*.chase.com"],
    ["Delete(**)", "delete", "Delete", "**"],
    ["Delete(~/exports/*)", "delete", "Delete", "~/exports/*"],
    ["Delete(/workspace/data/**)", "delete", "Delete", "/workspace/data/**"],
  ])("reads %s", (text, form, tool, spec) => {
    expect(parseRule(text)).toEqual({ form, tool, ...(spec === undefined ? {} : { spec }) });
  });

  it.each(["", "  ", "(x)", "Bash(", "Bash()", "Bash(a) b", "1Bash(x)", "Mcp(x)", "Mcp(:tool)", "Mcp(server:)", "Mcp", "Delete(rel/path)", "Delete", "Clots", "Composio(a b)", "Browser(https://chase.com)", "mcp__slack", "mcp__claude_ai_Slack__send(x)", "bash(rm:*)", "delete(**)"])("refuses %j with a reason", (text) => {
    const result = parseRule(text);
    expect(result).toHaveProperty("error");
    expect((result as { error: string }).error).not.toBe("");
  });

  it("normalises spacing, and keeps the tool name as written", () => {
    expect(normaliseRule("  Bash(npm   publish:*)  ")).toBe("Bash(npm publish:*)");
    expect(parsed("  Composio( x ) ".replace(" x ", "SLACK_*")).spec).toBe("SLACK_*");
  });
});

describe("globMatch", () => {
  it("keeps * in a segment and lets ** cross", () => {
    expect(globMatch("/a/*", "/a/b", { sep: "/" })).toBe(true);
    expect(globMatch("/a/*", "/a/b/c", { sep: "/" })).toBe(false);
    expect(globMatch("/a/**", "/a/b/c", { sep: "/" })).toBe(true);
    expect(globMatch("**", "", { sep: "/" })).toBe(true);
    expect(globMatch("**/x/**", "/a/b/x/c/d", { sep: "/" })).toBe(true);
    expect(globMatch("/a//*", "/a//b", { sep: "/" })).toBe(true);
    expect(globMatch("/a/*", "/a//b", { sep: "/" })).toBe(false);
  });

  it("reads other regex characters as themselves", () => {
    expect(globMatch("a.b(c)+?", "a.b(c)+?", { sep: "" })).toBe(true);
    expect(globMatch("a.b", "axb", { sep: "" })).toBe(false);
  });

  it("does not run away on many stars", () => {
    const started = Date.now();
    expect(globMatch("*a*a*a*a*a*a*a*a*a*a*a*b", "a".repeat(5000), { sep: "" })).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("matchesRule", () => {
  it("matches slugs and tool names whatever their case, across underscores", () => {
    expect(matches("Composio(SLACK_*)", "SLACK_SEND_MESSAGE")).toBe(true);
    expect(matches("Composio(slack_send_*)", "SLACK_SEND_MESSAGE")).toBe(true);
    expect(matches("Composio(SLACK_*)", "LINEAR_SLACK_X")).toBe(false);
    expect(matches("Clots(email_send)", "email_send")).toBe(true);
    expect(matches("Clots(email_*)", "email_draft")).toBe(true);
    expect(matches("mcp__claude_ai_Slack__*", "mcp__claude_ai_slack__send")).toBe(true);
    expect(matches("mcp__claude_ai_Slack__*", "mcp__claude_ai_Notion__send")).toBe(false);
  });

  it("matches an MCP server and tool each on its own", () => {
    expect(matches("Mcp(elevenlabs:*)", "elevenlabs:text_to_speech")).toBe(true);
    expect(matches("Mcp(ElevenLabs:text_*)", "elevenlabs:TEXT_to_speech")).toBe(true);
    expect(matches("Mcp(eleven:*)", "elevenlabs:x")).toBe(false);
    expect(matches("Mcp(*:delete_*)", "files:delete_file")).toBe(true);
  });

  it("matches hosts by label", () => {
    expect(matches("Browser(*.chase.com)", "www.chase.com")).toBe(true);
    expect(matches("Browser(*.chase.com)", "chase.com")).toBe(true);
    expect(matches("Browser(*.chase.com)", "WWW.Chase.com.")).toBe(true);
    expect(matches("Browser(*.chase.com)", "a.b.chase.com")).toBe(false);
    expect(matches("Browser(**.chase.com)", "a.b.chase.com")).toBe(true);
    expect(matches("Browser(*.x.com)", "x.com.evil.net")).toBe(false);
    expect(matches("Browser(*.x.com)", "evilx.com")).toBe(false);
    expect(matches("Browser(chase.com)", "www.chase.com")).toBe(false);
  });

  it("compares hosts in punycode, so a lookalike is not the real name", () => {
    expect(matches("Browser(münchen.de)", "xn--mnchen-3ya.de")).toBe(true);
    expect(matches("Browser(*.münchen.de)", "www.MÜNCHEN.de")).toBe(true);
    // A Cyrillic "а" in place of the Latin one.
    expect(matches("Browser(chase.com)", "chаse.com")).toBe(false);
  });

  it("matches paths, with ~ for the home folder", () => {
    expect(matches("Delete(~/exports/*)", "/home/clot/exports/a.txt")).toBe(true);
    expect(matches("Delete(~/exports/*)", "/home/clot/exports/a/b.txt")).toBe(false);
    expect(matches("Delete(~/exports/**)", "/home/clot/exports")).toBe(true);
    expect(matches("Delete(**)", "/etc/passwd")).toBe(true);
    expect(matches("Delete(**/node_modules)", "/a/b/node_modules")).toBe(true);
    expect(matches("Delete(/home/**)", "/Home/x")).toBe(false);
  });
});

describe("PermissionsSchema", () => {
  const entry = { rule: "Bash(npm publish:*)", action: "ask" as const };

  it("refuses the same rule twice in one scope, whatever its spacing", () => {
    expect(PermissionsSchema.safeParse([entry, { ...entry, action: "deny", rule: "Bash(npm   publish:*)" }]).success).toBe(false);
  });

  it("takes the same rule in two scopes", () => {
    expect(PermissionsSchema.safeParse([entry, { ...entry, clot: "graphite" }]).success).toBe(true);
  });

  it("refuses a rule that does not parse, an unknown action and a long note", () => {
    expect(PermissionsSchema.safeParse([{ rule: "Bash(", action: "ask" }]).success).toBe(false);
    expect(PermissionsSchema.safeParse([{ ...entry, action: "allow" }]).success).toBe(false);
    expect(PermissionsSchema.safeParse([{ ...entry, note: "x".repeat(201) }]).success).toBe(false);
    expect(PermissionsSchema.safeParse([{ ...entry, extra: 1 }]).success).toBe(false);
  });

  it("keeps the normalised rule", () => {
    expect(PermissionsSchema.parse([{ rule: " Bash(ls  -a) ", action: "deny" }])[0]!.rule).toBe("Bash(ls -a)");
  });
});

describe("a tool named like a property every object has", () => {
  it.each(["constructor", "toString(x)", "__proto__", "hasOwnProperty"])("parses %s without throwing", (text) => {
    expect(() => parseRule(text)).not.toThrow();
  });
});
