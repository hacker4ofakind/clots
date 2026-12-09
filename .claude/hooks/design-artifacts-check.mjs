// PreToolUse hook for Bash: blocks `git commit` when UI files changed and the Claude Design
// artifact was not updated after the last UI edit in this session. See CLAUDE.md ("MANDATORY").
// Escape hatch, when nothing a mockup shows changed: put `design-artifacts: none` in the commit message.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const input = JSON.parse(readFileSync(0, "utf8"));
const command = String(input.tool_input?.command ?? "");
if (!/\bgit\s+(?:-\S+\s+)*commit\b/.test(command)) process.exit(0);
if (/design-artifacts:\s*none/i.test(command)) process.exit(0);

const cwd = input.cwd || process.cwd();
const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).split("\n").filter(Boolean);
const UI = /^apps\/web\/(components|app)\/.*\.(tsx|css)$/;
const isUi = (p) => UI.test(p.replaceAll("\\", "/"));

const changed = new Set(git("diff", "--cached", "--name-only"));
if (/\bcommit\b[^|&;]*\s-\w*a/.test(command) || /--all\b/.test(command)) for (const f of git("diff", "--name-only")) changed.add(f);
if (![...changed].some(isUi)) process.exit(0);

// Walk the transcript: was a canvas write made after the last edit of a UI file?
let lastUiEdit = -1;
let lastArtifactWrite = -1;
let n = 0;
try {
  for (const line of readFileSync(input.transcript_path, "utf8").split("\n")) {
    n++;
    if (!line.includes("tool_use")) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const content = entry.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block.type !== "tool_use") continue;
      const name = String(block.name);
      const file = String(block.input?.file_path ?? "");
      if (/^(Edit|Write|MultiEdit)$/.test(name) && isUi(file.replaceAll("\\", "/").replace(/^.*?(apps\/web\/)/, "$1"))) lastUiEdit = n;
      if (/^mcp__claude-artifacts__(edit_version|publish_files|publish_version|copy_file)$/.test(name)) lastArtifactWrite = n;
    }
  }
} catch { process.exit(0); } // no transcript to check: do not block

if (lastArtifactWrite > lastUiEdit) process.exit(0);
process.stderr.write(
  "Blocked: this commit changes UI files (" + [...changed].filter(isUi).join(", ") + ") but the Claude Design canvas " +
  "was not updated after the last UI edit. CLAUDE.md makes that mandatory: update 'Clots Web UI' now (usually project/clots.css, " +
  "else the board's own file; shared_live \"public\", title \"Clots Web UI\"), then commit again. If no mockup shows what changed, " +
  "add 'design-artifacts: none' to the commit message and say so in your report.\n",
);
process.exit(2);
