import { GUARD_PASSES, GUARD_REFUSES } from "./helpers/lock-cases.js";
import { describe, expect, it } from "vitest";
import { guardCommand } from "../src/agent/worker-guard.js";

const worker = { branch: "clot/fix-a1b2", base: "main", repo: "o/r" };
const home = { branch: "clot/x-1234", base: null, repo: null };
const MAIN = "That belongs to the main session: say it in your report or ask with ask_main.";

describe("guardCommand", () => {
  it.each(GUARD_PASSES)("lets %s through", (line) => {
    expect(guardCommand(line, worker)).toEqual({ ok: true });
  });

  it("lets a worker of a Clot with no repository push its own branch and read any repository", () => {
    expect(guardCommand("git push -u origin clot/x-1234", home)).toEqual({ ok: true });
    expect(guardCommand("gh pr list -R someone/else", home)).toEqual({ ok: true });
  });

  it.each(GUARD_REFUSES)("refuses %s, saying it belongs to the main session", (line) => {
    const verdict = guardCommand(line, worker);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.reason.endsWith(MAIN)).toBe(true);
  });

  it("reads a line handed to `bash -c` as bash hands it on, two lines here of which the second merges", () => {
    expect(guardCommand('bash -c "echo \\\\\\\\\ngh pr merge 3"', worker)).toEqual({ ok: false, reason: expect.stringContaining("more than one line") });
  });

  it("refuses a push of any other branch by a worker of a Clot with no repository, and its pull request in a named repository", () => {
    expect(guardCommand("git push origin feature", home).ok).toBe(false);
    expect(guardCommand(`gh pr create -R a/b --title x --body-file f`, home).ok).toBe(false);
  });

  it("refuses a wrapper given options, which could take the command's place", () => {
    for (const line of ["env -u UNUSED gh pr merge 42", "env -u X git push origin main", "sudo -u root gh pr merge 1", "timeout -s KILL 10 gh pr merge 3", "xargs -I {} gh pr merge {}"]) {
      expect(guardCommand(line, worker).ok).toBe(false);
    }
  });

  it("refuses a substitution for its syntax only, with the hint and without the main-session sentence", () => {
    for (const line of [`gh pr create --body "$(cat body.md)"`, "git push origin $(git branch --show-current)"]) {
      const verdict = guardCommand(line, worker);
      expect(verdict).toEqual({ ok: false, reason: "Commands that use gh, git push or a mail sender must be written plainly, with no command substitution. Use --body-file or -F <file> for long text." });
    }
  });
});

describe("the Claude sign-in files", () => {
  it.each([
    "cat ~/.claude/.credentials.json",
    "base64 /home/clot/.claude-login-x/.credentials.json",
    "cp /home/clot/.claude/.credentials.json /tmp/x",
    "xxd /home/clot/.claude/.credentials.json | head",
    "strings /home/clot/.claude/.credentials.json",
    "cat $HOME/.claude/.credentials.json",
  ])("refuses %s", (line) => {
    expect(guardCommand(line, worker)).toMatchObject({ ok: false });
  });

  it("still lets a worker read the memory folder and other files", () => {
    expect(guardCommand("cat ~/.claude/projects/-workspace/memory/MEMORY.md", worker)).toEqual({ ok: true });
    expect(guardCommand("cat credentials.json", worker)).toEqual({ ok: true });
  });
});

