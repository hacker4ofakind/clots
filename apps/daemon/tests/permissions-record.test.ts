import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { applyRules, callsOf } from "../src/permissions/gate.js";
import { filesToFollow } from "../src/permissions/match.js";
import { PermissionRules } from "../src/permissions/rules.js";

type Case = string | [tool: string, input: Record<string, unknown>];
/** What Claude Code itself refused under each rule, as `scripts/record-rules.ts` saw it. */
const record = JSON.parse(fs.readFileSync(new URL("./fixtures/permission-record.json", import.meta.url), "utf8")) as Record<string, Case[]>;
const CWD = "/workspace/repo";
const deny = (rule: string) => new PermissionRules(() => [{ rule, action: "deny" }]).forClot("x");
const real = (file: string) => file.replace(`${CWD}/link.txt`, "/workspace/other/secret.txt").replace(`${CWD}/linkdir`, "/workspace/other");
/** The daemon's own reading, with the links followed as the engine's judge has them. */
function refuses(rule: string, name: string, input: Record<string, unknown>): boolean {
  const rules = deny(rule);
  const links = new Map(filesToFollow(rules, name, input, CWD).flatMap((file) => (real(file) === file ? [] : [[file, real(file)] as const])));
  const also = typeof input.file_path === "string" ? [{ ...input, file_path: real(input.file_path) }] : [];
  return applyRules(rules, [input, ...also].flatMap((one) => callsOf(name, one, { cwd: CWD, alone: true, links }))) !== undefined;
}
const shell = (rule: string, command: string) => refuses(rule, "Bash", { command });

describe("the daemon alone", () => {
  it.each(Object.entries(record).filter(([, cases]) => cases.length > 0))("refuses under %s all that Claude Code refused", (rule, cases) => {
    const through = cases.filter((one) => !(typeof one === "string" ? shell(rule, one) : refuses(rule, one[0], one[1])));
    expect(through).toEqual([]);
  });

  it("writes out a line's variables, whichever value they have by then", () => {
    const rule = "Read(//workspace/other/**)";
    expect(shell(rule, 'D=/workspace/other; F="$D/secret.txt"; cat ${F}')).toBe(true);
    expect(shell(rule, "F=plain.txt; F='/workspace/other/a'; cat \"$F\"")).toBe(true);
    expect(shell(rule, "F=/workspace/other; cd $F && cat a")).toBe(true);
    expect(shell(rule, "F=plain.txt; cat $F; echo $HOME")).toBe(false);
    expect(shell(rule, 'F=/workspace/"other"/a; cat $F')).toBe(true);
    expect(shell(rule, 'export "F=/workspace/other/a"; echo "a b"; cat $F')).toBe(true);
    expect(shell(rule, "F=/workspace/\\\nother/a; cat $F")).toBe(true);
    // What it comes to is not worked out for these: the line is refused.
    for (const line of ["F=/workspace; F+=/other/a; cat $F", "F=/workspace/other/axx; cat ${F%xx}", "F=x; cat ${F:-/workspace/other/a}", "G=F; F=plain.txt; cat ${!G}", "cat ${X:-/workspace/other/a}", "cat ${@:-/workspace/other/a}", "eval \"true; F=/workspace/other/a; cat $F\"", "F=/workspace/$'other'/a; cat $F", "F=(/workspace/other/a); cat $F", "export \"F=/workspace/x y\"; cat $F"]) expect(shell(rule, line), line).toBe(true);
    expect(shell(rule, "F=; cat $F/plain.txt")).toBe(false);
    // A quote or a backslash ends a variable's name, in a word that is read and in another variable's value.
    for (const line of ['F=/workspace/oth; cat "$F"er/a', "F=/workspace/oth; cat $F'er'/a", "F=/workspace/oth; cat $F\\er/a", 'F=/workspace/oth; G="$F"er/a; cat $G', "sort --files0-from=/workspace/other/a"]) expect(shell(rule, line), line).toBe(true);
    expect(shell(rule, 'F=plain; cat "$F"_a.txt')).toBe(false);
    expect(shell(rule, "A=/workspace; B=other; C=a; D=b; cat $A/$B/$C/$D")).toBe(true);
    // One that names itself, or grows past what is followed, is not read for ever: the line is then refused.
    expect(shell(rule, "A=$A; cat $A")).toBe(true);
    expect(shell(rule, `${Array.from({ length: 9 }, (_, i) => `A=${i}; B=${i}`).join("; ")}; cat $A$B`)).toBe(true);
  });

  it("looks up links only for a shell line a file rule could be about", () => {
    expect(filesToFollow(deny("Read(.env)"), "Bash", { command: "cat a b" }, CWD)).toEqual([`${CWD}/a`, `${CWD}/b`]);
    expect(filesToFollow(deny("Bash(rm:*)"), "Bash", { command: "cat a" }, CWD)).toEqual([]);
    expect(filesToFollow(deny("Read(.env)"), "Read", { file_path: "a" }, CWD)).toEqual([]);
  });
});
