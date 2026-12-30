import path from "node:path";
import { isClapboardFile } from "../clapboards/hook.js";

/**
 * Decides what a locked turn may do. A locked turn (every main session turn)
 * can read and look things up, and can change nothing but its memory folder.
 */
export type Verdict = { ok: true } | { ok: false; reason: string };

const OK: Verdict = { ok: true };
const no = (reason: string): Verdict => ({ ok: false, reason });

/**
 * Splits a command line into its commands and their words. Returns the name
 * of the shell feature instead when the line uses one the checker refuses.
 * It understands quotes and backslashes, and nothing cleverer: anything it is
 * not sure about is refused.
 */
export function splitCommandLine(line: string): string[][] | string {
  const parsed = parseCommandLine(line);
  return typeof parsed === "string" ? parsed : parsed.map((command) => command.map((word) => word.text));
}

/**
 * A word, and what an unquoted `*`, `?` or `[` in it may make of it: the shell puts the names of
 * matching files in its place. "files" are names that start as the word does; "options" means a
 * name may also start with `-`, and the command would take it for an option.
 */
export interface Word {
  text: string;
  glob?: "files" | "options";
}

export function parseCommandLine(line: string): Word[][] | string {
  const commands: Word[][] = [];
  let words: Word[] = [];
  let word = "";
  let glob: Word["glob"];
  let inWord = false;
  let quote: "'" | '"' | null = null;

  const endWord = () => {
    if (inWord) words.push({ text: word, glob: glob !== undefined && word.startsWith("-") ? "options" : glob });
    word = "";
    glob = undefined;
    inWord = false;
  };
  // bash removes a backslash-newline before it reads anything else, outside single quotes.
  const skipContinuations = (i: number): number => {
    while (line[i] === "\\" && line[i + 1] === "\n") i += 2;
    return i;
  };
  const endCommand = (): boolean => {
    endWord();
    if (words.length === 0) return false;
    commands.push(words);
    words = [];
    return true;
  };

  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
      continue;
    }
    if (c === "\\" && line[i + 1] === "\n") {
      i += 1;
      continue;
    }
    // For `$`, `&` and `|`: what comes next once continuations are gone. A backslash escapes what stands right after it.
    const at = skipContinuations(i + 1);
    const next = line[at];
    const escaped = line[i + 1];
    if (c === "`" || (c === "$" && next === "(")) return "command substitution";
    // The shell would put something else in the word's place, and may split it into several:
    // `a$IFS-delete` reaches `find` as two arguments, and `"-ex${x}ec"` as `-exec`.
    if (c === "$" && next !== undefined && /[A-Za-z0-9_{[@*#?!$-]/.test(next)) return "variable expansion";
    // Outside quotes, $'...' is a string with escapes of its own: $'-exec' is `-exec`.
    if (c === "$" && quote === null && (next === "'" || next === '"')) return "a $'...' or $\"...\" string";
    if (quote === '"') {
      if (c === '"') quote = null;
      // Inside double quotes a backslash escapes only these; before anything else it stays.
      else if (c === "\\" && escaped !== undefined && '$`"\\'.includes(escaped)) word += line[(i += 1)];
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
    } else if (c === "\\") {
      // bash keeps or drops one that ends the text, depending on the lines before it.
      if (escaped === undefined) return "an unfinished escape";
      word += line[(i += 1)];
      inWord = true;
    } else if (c === "\n" || c === "\r") {
      return "more than one line";
    } else if (c === " " || c === "\t") {
      endWord();
    } else if (c === "#" && !inWord) {
      // What follows is not read by the shell, quotes included, up to the end of its line.
      return "a comment";
    } else if (c === ">" || c === "<") {
      return "redirection";
    } else if (c === "(" || c === ")" || c === "{" || c === "}") {
      return "a subshell or group";
    } else if (c === "&" && next !== "&") {
      return "background execution";
    } else if (c === "&" || c === "|" || c === ";") {
      if (c !== ";" && next === c) i = at;
      if (!endCommand()) return "an empty command";
    } else {
      if (c === "*" || c === "?" || c === "[") glob = word === "" ? "options" : (glob ?? "files");
      word += c;
      inWord = true;
    }
  }
  if (quote !== null) return "an unclosed quote";
  if (!endCommand()) return "an empty command";
  return commands;
}

/** Commands that only read, whatever their arguments. */
const READERS = new Set(["cat", "head", "tail", "ls", "wc", "cut", "stat", "ps", "grep", "pwd", "echo", "cd", "which", "date"]);

/**
 * For commands that read unless given certain flags: which arguments make them write or run something.
 * GNU tools accept a long option cut short (`sort --o=FILE` is `--output`), so those are matched by
 * their first letters: `--o` can only be `--output`, and `--co` only `--compress-program`.
 */
const WRITING_FLAG: Record<string, (arg: string) => boolean> = {
  find: (a) => ["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fls"].includes(a) || a.startsWith("-fprint"),
  rg: (a) => a.startsWith("--pre") || a.startsWith("--hostname-bin"),
  sort: (a) => a.startsWith("--o") || a.startsWith("--co") || /^-[a-zA-Z]*o/.test(a),
  // Short options run together (`-ao FILE`). -R writes a 00Tree.html in the folders it goes down into.
  tree: (a) => a.startsWith("--output") || /^-[^-]*[oR]/.test(a),
  // -C (--compile, which `--co` is enough to mean) writes a compiled magic file. It can sit
  // anywhere in a run of short options, after a digit too: `-0C` is `-0 -C`.
  file: (a) => a.startsWith("--co") || /^-[^-]*C/.test(a),
};

const GIT_SUBCOMMANDS = new Set(["log", "diff", "show", "status", "blame", "ls-files", "grep", "branch"]);
const GIT_BRANCH_LISTING = new Set(["-a", "-r", "-v", "-vv", "--list", "--all", "--remotes", "--show-current"]);
const GH_SUBCOMMANDS = new Set(["issue view", "issue list", "pr view", "pr list", "pr diff", "pr checks", "run view", "run list", "repo view", "repo list"]);

/** A refused subcommand names those that run: told only of the refusal, a session takes it that the whole command is refused. */
const notApproved = (command: string, sub: string, approved: ReadonlySet<string>): Verdict => no(`\`${command} ${sub}\` is not on the approved list; the approved \`${command}\` commands are ${[...approved].join(", ")}`);

function checkGit(args: string[]): Verdict {
  const sub = args[0];
  if (sub === undefined || sub.startsWith("-")) return no("git options before the subcommand are not allowed");
  if (!GIT_SUBCOMMANDS.has(sub)) return notApproved("git", sub, GIT_SUBCOMMANDS);
  const rest = args.slice(1);
  // `git grep` accepts a long option cut short, so `--op` is `--open-files-in-pager`, which runs a program.
  const writing = rest.find((a) => a.startsWith("--output") || a === "--ext-diff" || (sub === "grep" && (a.startsWith("--op") || /^-[^-]*O/.test(a))));
  if (writing !== undefined) return no(`\`git ${sub} ${writing}\` can write a file or run a program`);
  if (sub === "branch" && rest.some((a) => !GIT_BRANCH_LISTING.has(a))) return no("`git branch` may only list branches");
  return OK;
}

function checkGh(args: string[]): Verdict {
  const sub = `${args[0] ?? ""} ${args[1] ?? ""}`.trim();
  if (!GH_SUBCOMMANDS.has(sub)) return notApproved("gh", sub, GH_SUBCOMMANDS);
  // `gh` takes a value after `=` (`--web=true`, `-w=true`) and short options run together (`-cw`).
  if (args.some((a) => a === "--web" || a.startsWith("--web=") || /^-[a-zA-Z]*w/.test(a))) return no("`gh --web` opens a browser");
  return OK;
}

function checkPing(args: string[]): Verdict {
  let count: number | undefined;
  args.forEach((arg, i) => {
    if (!/^-[^-]*c/.test(arg)) return;
    // Only after options that take no value is a `c` surely the count. A later count replaces an earlier one.
    const value = /^-[46aAbBdDfLnOqrRUvV]*c(.*)$/.exec(arg)?.[1];
    count = value === undefined ? Number.NaN : Number(value === "" ? args[i + 1] : value);
  });
  if (count === undefined || !Number.isInteger(count) || count < 1 || count > 10) {
    return no("`ping` needs a count of at most ten, for example `ping -c 3 example.com`");
  }
  return OK;
}

/**
 * `uniq INPUT OUTPUT` writes to its second file, so at most one argument that is not an option
 * is allowed. An option's value given separately (`-f 1`) counts as one: it must be attached (`-f1`).
 */
function checkUniq(args: string[]): Verdict {
  const dashes = args.indexOf("--");
  const files = args.filter((a, i) => (dashes !== -1 && i > dashes) || a === "-" || !a.startsWith("-"));
  return files.length > 1 ? no("`uniq` writes to a second file; give it one file at most, and attach option values, as in `-f1`") : OK;
}

function checkWords(words: Word[]): Verdict {
  const [name, ...args] = words.map((word) => word.text);
  if (READERS.has(name)) return OK;
  // What a pattern expands to is not seen here. `uniq` writes to a second file, so it gets none at all.
  const pattern = words.slice(1).find((word) => word.glob === "options" || (name === "uniq" && word.glob !== undefined));
  if (pattern !== undefined) {
    return no(`\`${name} ${pattern.text}\` has a file name pattern that could put an option or another file in the command; quote it, or begin it with \`./\``);
  }
  if (name === "uniq") return checkUniq(args);
  const writes = WRITING_FLAG[name];
  if (writes) {
    const flag = args.find(writes);
    return flag === undefined ? OK : no(`\`${name} ${flag}\` can write a file or run a program`);
  }
  if (name === "git") return checkGit(args);
  if (name === "gh") return checkGh(args);
  if (name === "ping") return checkPing(args);
  if (name === "docker") return args[0] === "ps" ? OK : no("only `docker ps` is on the approved list");
  if (name === "pm2") return args[0] === "ps" || args[0] === "list" ? OK : no("only `pm2 ps` and `pm2 list` are on the approved list");
  return no(`\`${name}\` is not on the approved list`);
}

/**
 * Whether a shell command line only reads. Every command in it must be on the
 * approved list. The project's test command, given exactly, is approved too.
 */
export function checkCommand(line: string, testCommand?: string): Verdict {
  // Only what bash takes as blank: a no-break space, say, is part of a word.
  const trimmed = line.replace(/^[ \t\n]+|[ \t\n]+$/g, "");
  if (trimmed === "") return no("the command is empty");
  if (testCommand !== undefined && testCommand.trim() !== "" && trimmed === testCommand.trim()) return OK;
  // Merging or discarding error output changes nothing, and is too common to refuse.
  const cleaned = trimmed.replace(/(^|\s)2>&1(?=\s|$)/g, "$1").replace(/(^|\s)2>\s?\/dev\/null(?=\s|$)/g, "$1");
  const commands = parseCommandLine(cleaned);
  if (typeof commands === "string") return no(`it uses ${commands}`);
  // Refused even inside quotes, where bash keeps it: a lock needs no command of several lines.
  if (/[\r\n]/.test(cleaned)) return no("it uses more than one line");
  for (const words of commands) {
    const verdict = checkWords(words);
    if (!verdict.ok) return verdict;
  }
  return OK;
}

/**
 * The places a Clot's Claude sign-in lives: the live credentials file and the folders an attempt signs in to
 * (`~/.claude-login-<id>`). No session's tools may name them. This is defence in depth, not a sandbox: it reads
 * the names a command or a tool call spells out, and a shell can build a name another way. The keys are the
 * ones that carry a command or a path, so text a session writes into a file is not looked at.
 */
const CREDENTIAL_FILES = /\.credentials\.json|\.claude-login-/;
const PATH_KEYS = ["command", "file_path", "path", "pattern", "glob", "notebook_path"];

export function mentionsCredentials(input: unknown): boolean {
  if (typeof input !== "object" || input === null) return false;
  const record = input as Record<string, unknown>;
  return PATH_KEYS.some((key) => typeof record[key] === "string" && CREDENTIAL_FILES.test(record[key] as string));
}

export const CREDENTIALS_REFUSAL = "Refused: the Claude sign-in files are not available to a session.";

/** Tools a locked turn may use without a further check: they read, search or look things up. */
const LOCKED_TOOLS = new Set([
  ...["Read", "Glob", "Grep", "LS", "WebSearch", "WebFetch", "Task", "Agent", "Skill", "ToolSearch"],
  // The resources of the MCP servers the session has (the daemon's and the claude.ai connectors; a project's own are never loaded): they only read.
  ...["ListMcpResourcesTool", "ReadMcpResourceTool", "ReadMcpResourceDirTool"],
  // Claude Code's own bookkeeping: its to-do list, and watching or stopping what it started itself.
  ...["TodoWrite", "TaskCreate", "TaskGet", "TaskList", "TaskUpdate", "TaskOutput", "TaskStop", "BashOutput", "KillShell"],
]);

/**
 * Tools no Clot session has, main or worker. AskUserQuestion cannot reach the chat. The clock is the daemon's: a schedule or wake-up
 * made in a session dies with its process at the end of the turn. The rest reach past the container (cloud routines on the user's
 * account, other sessions, Claude Design, a host's review pane), run a fleet of agents, or wait for a person who is not there to approve a plan.
 */
export const REMOVED_TOOLS = [
  "AskUserQuestion",
  ...["CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "RemoteTrigger"],
  ...["SendMessage", "ListAgents", "DesignSync", "ReportFindings", "Workflow"],
  ...["EnterWorktree", "ExitWorktree", "EnterPlanMode", "ExitPlanMode"],
];

/** Tools removed from a locked turn on top of those, so the model does not reach for them: they write or run commands. */
export const LOCK_REMOVED_TOOLS = ["NotebookEdit", "Monitor"];

/** Where memory is, and where it was before the daemon owned it (a resumed session may still name that). */
const MEMORY_PATH = /^\/(var\/lib\/clots\/memory|home\/clot\/\.claude\/projects\/[^/]+\/memory)(\/|$)/;

/** Whether a tool call names a file in a memory folder. */
export function isMemoryPath(filePath: unknown): boolean {
  return typeof filePath === "string" && filePath.startsWith("/") && MEMORY_PATH.test(path.posix.normalize(filePath));
}

/** The calls that show a session what a file holds. */
const READS = new Set(["Read", "Grep", "Bash"]);

/** The memory entries a tool call names, when it is one that reads: what the weekly review takes as encountered. */
export function memoryReads(toolName: string, input: unknown): string[] {
  // A skill loaded is one the session has met, named as the weekly review names it.
  if (toolName === "Skill" && typeof input === "object" && input !== null) {
    const skill = (input as { skill?: unknown }).skill;
    const found = typeof skill === "string" ? /^(?:clots:([a-z0-9-]+)|taught-all-([a-z0-9-]+)|taught-([a-z0-9-]+))$/.exec(skill) : null;
    // Any other name can be a skill of the project's own; the review drops one that is not there.
    if (!found) return typeof skill === "string" && /^[a-z0-9][a-z0-9-]*$/.test(skill) ? [`project:.claude/skills/${skill}/SKILL.md`] : [];
    return [found[1] !== undefined ? `extension:${found[1]}` : found[2] !== undefined ? `skill:shared:${found[2]}` : `skill:own:${found[3]}`];
  }
  if (!READS.has(toolName) || typeof input !== "object" || input === null) return [];
  const record = input as Record<string, unknown>;
  const named = [record.file_path, record.path, record.command].filter((value) => typeof value === "string").join(" ");
  const found = [...named.matchAll(/\/var\/lib\/clots\/memory\/([A-Za-z0-9_-][A-Za-z0-9._-]{0,127}\.md)/g)].map((match) => match[1]!);
  const project = [...named.matchAll(/\/workspace\/repo\/((?:[A-Za-z0-9._+@-]+\/)*(?:CLAUDE|AGENTS)\.md|(?:docs|\.claude\/skills)\/(?:[A-Za-z0-9._+@-]+\/)*[A-Za-z0-9._+@-]+\.md)/g)].map((match) => `project:${match[1]!}`);
  return [...new Set([...found, ...project])].filter((file) => file.toLowerCase() !== "memory.md");
}

export const MEMORY_REFUSAL = "Refused: memory is read-only. A lasting change is a proposal the user reviews: the main session makes it with memory_propose.";

/** The name under which the daemon's own tools are given to a turn. */
export const DAEMON_TOOL_SERVER = "clots";

/** The server of a confined turn's tools: a name of its own, so that nothing of the daemon's ordinary ones answers to it. */
export const AUDIT_TOOL_SERVER = "clots_audit";

/**
 * How the daemon's tools are named in a turn. They run in the daemon, not in the container,
 * and each enforces its own limits: an edit made in a locked turn is only ever proposed, and a
 * send happens only under a standing rule the user approved, or on the user's yes in a review channel.
 */
export const DAEMON_TOOL_PREFIX = `mcp__${DAEMON_TOOL_SERVER}__`;

/** The tools of one session's connectors that only read, by the name a hook sees: mcp__<server>__<tool>. */
export type ConnectorTools = ReadonlySet<string>;

/** Claude Code names a tool mcp__<server>__<tool>, with every character outside letters, digits, _ and - in either name replaced by _. */
export function mcpToolName(server: string, tool: string): string {
  const clean = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `mcp__${clean(server)}__${clean(tool)}`;
}

/** The daemon's answer to a tool request made during a locked turn. A connector tool the session's MCP status listed as read-only is approved too. */
export function lockDecision(toolName: string, input: Record<string, unknown>, testCommand?: string, connectorTools?: ConnectorTools): Verdict {
  if (connectorTools?.has(toolName)) return OK;
  if (mentionsCredentials(input)) return no(CREDENTIALS_REFUSAL);
  if (toolName === "Bash") {
    if (typeof input.command !== "string") return no("Refused: the command could not be read.");
    const verdict = checkCommand(input.command, testCommand);
    return verdict.ok ? OK : no(`Refused: ${verdict.reason}. While locked, only read-only commands run; nothing can be changed or sent.`);
  }
  if (LOCKED_TOOLS.has(toolName) || toolName.startsWith(DAEMON_TOOL_PREFIX)) return OK;
  if (toolName === "Edit" || toolName === "Write") {
    if (isMemoryPath(input.file_path)) return no(MEMORY_REFUSAL);
    return isClapboardFile(input.file_path) ? OK : no("Refused: while locked, only files in ~/clapboards/ (a <name>.clap or a picture in assets/) can be written.");
  }
  return no(`Refused: ${toolName} is not available while locked. Nothing can be changed or sent until the lock is off.`);
}

/** The tool Claude Code gives a session to hand in its structured answer. A one-off session needs it to answer at all. */
const ANSWER_TOOL = "StructuredOutput";

/** The sweep may call a connector tool that reads, and nothing else: no shell, no files, no web, no subagents, no skills, no memory. */
export function sweepDecision(toolName: string, connectorTools: ConnectorTools): Verdict {
  return toolName === ANSWER_TOOL || connectorTools.has(toolName) ? OK : no(`Refused: ${toolName} is not available. Only read-only connector tools may be called.`);
}

/**
 * The answer of the hook that runs before every tool call of a locked turn. A hook is asked
 * before Claude Code looks at its permission rules, so nothing a settings file allows, and
 * nothing Claude Code would approve by itself, gets past the lock. An empty answer lets the
 * call go on to the usual permission check.
 */
export function lockHookAnswer(toolName: string, input: unknown, testCommand?: string, connectorTools?: ConnectorTools): HookDeny {
  return hookAnswer(lockDecision(toolName, asRecord(input), testCommand, connectorTools));
}

type HookDeny = { hookSpecificOutput?: { hookEventName: "PreToolUse"; permissionDecision: "deny"; permissionDecisionReason: string } };
const asRecord = (input: unknown): Record<string, unknown> => (typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {});

/** A verdict as a hook's answer: empty to let the call go on, a denial otherwise. */
export function hookAnswer(verdict: Verdict): HookDeny {
  return verdict.ok ? {} : { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: verdict.reason } };
}
