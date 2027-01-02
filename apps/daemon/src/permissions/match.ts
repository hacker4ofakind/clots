import path from "node:path";
import { expandHome, globMatch, isConnectorTool, matchesRule, type ParsedRule } from "@clots/ui-api-schemas";
import { parseDeletes, type DeleteTarget } from "./deletes.js";
import type { ResolvedRules, ValidRule } from "./rules.js";
import { filesIn, namesIn, UNREADABLE } from "./shell-reading.js";

/** A call as the rules see it. */
export type DaemonCall =
  | { kind: "clots"; tool: string }
  | { kind: "composio"; slug: string }
  | { kind: "mcp"; server: string; tool: string }
  | { kind: "connector"; name: string }
  | { kind: "browser"; host: string }
  /** A shell line, for what it deletes. `worktree` is the place of a worker, where deleting is its own business. */
  | { kind: "bash"; command: string; cwd: string; worktree?: string }
  /**
   * A built-in tool's call, for the rules written as Claude Code's. `alone` is a session's call: then all that such a rule covers is
   * looked for, in a shell line too. `root` is the session's own
   * folder, where a relative rule begins, when the call is made in another. `links` is where files a shell line names really are, for
   * those that are links or reached through one.
   */
  | { kind: "tool"; tool: string; input: Record<string, unknown>; cwd: string; root?: string; alone?: boolean; links?: ReadonlyMap<string, string> };

/** The first rule that covers the call: the deny rules are looked at first. */
export function matchCall(rules: ResolvedRules, call: DaemonCall): ValidRule | undefined {
  const matches = matcher(call);
  return rules.deny.find((r) => matches(r.parsed)) ?? rules.ask.find((r) => matches(r.parsed));
}

function matcher(call: DaemonCall): (rule: ParsedRule) => boolean {
  const on = (form: ParsedRule["form"], value: string) => (rule: ParsedRule) => rule.form === form && matchesRule(rule, value);
  switch (call.kind) {
    case "clots":
      return on("clots", call.tool);
    case "composio":
      return on("composio", call.slug);
    case "mcp":
      return on("mcp", `${call.server}:${call.tool}`);
    case "connector":
      // No session has a claude.ai connector any more: a rule about one is kept and covers nothing.
      return isConnectorTool(call.name) ? () => false : on("connector", call.name);
    case "browser":
      return on("browser", call.host);
    case "bash": {
      const targets = parseDeletes(call.command, call.cwd);
      return (rule) => rule.form === "delete" && targets.some((target) => covers(rule, target, call.worktree));
    }
    case "tool":
      return (rule) => rule.form === "native" && (matchesNative(rule, call.tool, call.input, call.cwd, call.root) || (call.alone === true && matchesBeyond(rule, call.tool, call.input, call.cwd, call.root, call.links)));
  }
}

const within = (path_: string, folder: string): boolean => path_ === folder || path_.startsWith(folder.endsWith("/") ? folder : `${folder}/`);

/** Deleting in a worker's own place is undone with git, and /tmp is scratch: neither is ever matched. */
const exempt = (target: string, worktree: string | undefined): boolean => within(target, "/tmp") || (worktree !== undefined && within(target, worktree));

/** The folder every path a pattern matches is in, as far as the pattern spells it out. */
function literalFolder(pattern: string): string {
  const star = pattern.indexOf("*");
  return star === -1 ? pattern : pattern.slice(0, pattern.lastIndexOf("/", star) + 1);
}

function covers(rule: ParsedRule, target: DeleteTarget, worktree: string | undefined): boolean {
  // What could not be read counts as a match.
  if (target.kind === "unknown") return true;
  if (exempt(target.path, worktree)) return false;
  const pattern = literalFolder(expandHome(rule.spec!));
  // Everything under a folder above what the rule names goes with it.
  const above = pattern.startsWith("/") && within(pattern.replace(/\/$/, ""), target.path);
  if (target.kind === "path") return matchesRule(rule, target.path) || above;
  // A shell glob: which files it names is not known, so the rule matches when it could cover something in that folder.
  return matchesRule(rule, target.path) || matchesRule(rule, path.posix.join(target.path, "x")) || above;
}

// ---- Claude Code's own rules, read as it reads them.

const SHELL_TOOLS = new Set(["Bash", "Monitor"]);
/** The tools each file rule covers. */
const FILE_TOOLS: Record<string, string[]> = { Read: ["Read", "Grep", "Glob"], Edit: ["Edit", "Write", "NotebookEdit"], Write: ["Write"] };

/** Claude Code's names for the agents the engine brings. */
const BUILT_IN_AGENTS: Record<string, string> = { general: "general-purpose", explore: "Explore", plan: "Plan" };

/**
 * All that a rule may call a skill or an agent, whose name is written with dots here: the engine writes a plugin's agent so. Where the
 * plugin's name ends cannot be told from that, so what follows each dot counts.
 */
function namesOf(name: string, agent: boolean): string[] {
  const parts = name.split(".");
  const names = parts.map((_, i) => parts.slice(i).join("."));
  return agent && BUILT_IN_AGENTS[name] !== undefined ? [...names, BUILT_IN_AGENTS[name]!] : names;
}

export function matchesNative(rule: ParsedRule, tool: string, input: Record<string, unknown>, cwd: string, root = cwd): boolean {
  const { spec } = rule;
  if (rule.tool === "Bash") {
    if (!SHELL_TOOLS.has(tool)) return false;
    if (spec === undefined || spec === "*") return true;
    return typeof input.command === "string" && matchesCommand(spec, input.command);
  }
  const files = FILE_TOOLS[rule.tool];
  if (files) {
    if (!files.includes(tool)) return false;
    if (spec === undefined) return true;
    const file = input.file_path ?? input.notebook_path ?? input.path;
    return matchesFile(spec, path.posix.resolve(cwd, typeof file === "string" ? file : "."), root);
  }
  // Task is what Claude Code called the tool before.
  if ((rule.tool === "Task" ? "Agent" : rule.tool) !== tool) return false;
  if (spec === undefined) return true;
  const named = tool === "Skill" ? input.skill : tool === "Agent" ? input.subagent_type : undefined;
  if (typeof named === "string") {
    // A rule can name what may follow (`deploy *`, `deploy:*`), or all of a plugin (`tools:*`).
    const dotted = (name: string) => name.replaceAll(":", ".");
    const patterns = [spec.replace(/(?: |:)\*$/, ""), ...(spec.endsWith(":*") ? [spec] : [])].map(dotted);
    return namesOf(dotted(named), tool === "Agent").some((name) => patterns.some((pattern) => globMatch(pattern, name, { sep: "" })));
  }
  if (tool === "WebFetch" && spec.startsWith("domain:") && typeof input.url === "string") {
    try {
      return matchesRule({ tool: "Browser", form: "browser", spec: spec.slice("domain:".length) }, new URL(input.url).hostname);
    } catch {
      return false;
    }
  }
  // One that cannot be read counts as a match.
  return true;
}

/**
 * What Claude Code stops besides, once it has a rule: a file rule on the files a shell line names, a `Read` rule on what would write
 * the file, and a `Bash` rule on the commands inside substitutions, subshells and loops.
 */
function matchesBeyond(rule: ParsedRule, tool: string, input: Record<string, unknown>, cwd: string, root = cwd, links?: ReadonlyMap<string, string>): boolean {
  const { spec } = rule;
  if (SHELL_TOOLS.has(tool) && typeof input.command === "string") {
    const { command } = input;
    if (rule.tool !== "Bash" && (spec === undefined || FILE_TOOLS[rule.tool] === undefined)) return false;
    const names = namesIn(command);
    if (names.includes(UNREADABLE)) return true;
    if (rule.tool === "Bash") return spec !== undefined && matchesCommand(spec, command, names);
    const files = filesIn(command, cwd);
    if (files === null) return true;
    return (rule.tool === "Read" ? [...files.read, ...files.write] : files.write).some((file) => matchesFile(spec!, file, root) || (links?.has(file) === true && matchesFile(spec!, links.get(file)!, root)));
  }
  if (rule.tool !== "Read" || !FILE_TOOLS.Edit!.includes(tool)) return false;
  const file = input.file_path ?? input.notebook_path;
  return spec === undefined || (typeof file === "string" && matchesFile(spec, path.posix.resolve(cwd, file), root));
}

/** The files a shell line names, where a rule could be about one of them: its links are then to be followed. Empty when none could. */
export function filesToFollow(rules: ResolvedRules, tool: string, input: Record<string, unknown>, cwd: string): string[] {
  if (!SHELL_TOOLS.has(tool) || typeof input.command !== "string") return [];
  if (![...rules.deny, ...rules.ask].some(({ parsed }) => parsed.form === "native" && parsed.spec !== undefined && FILE_TOOLS[parsed.tool] !== undefined)) return [];
  const files = filesIn(input.command, cwd);
  return files === null ? [] : [...new Set([...files.read, ...files.write])];
}

/** The files a search must leave out: those a `Read` rule covers, each as the pattern of absolute paths it is. */
export function hiddenFrom(rules: ResolvedRules, cwd: string): string[] {
  return [...rules.deny, ...rules.ask].flatMap(({ parsed }) => (parsed.form === "native" && parsed.tool === "Read" && parsed.spec !== undefined ? [filePattern(parsed.spec, cwd)] : []));
}

function matchesCommand(spec: string, line: string, commands = commandsOf(line)): boolean {
  const prefix = spec.endsWith(":*") ? spec.slice(0, -2) : undefined;
  return commands.some((command) => {
    if (prefix !== undefined) return command === prefix || command.startsWith(`${prefix} `) || (prefix.includes("*") && globMatch(`${prefix} **`, command, { sep: "" }));
    // A trailing " *" also stands for no arguments.
    return globMatch(spec, command, { sep: "" }) || (spec.endsWith(" *") && globMatch(spec.slice(0, -2), command, { sep: "" }));
  });
}

/** Each command of a line as written, without leading assignments and the wrappers Claude Code looks past. Quoted separators stay. */
function commandsOf(line: string): string[] {
  const commands: string[] = [];
  let current = "";
  let quote: string | null = null;
  const end = () => {
    let command = current.trim();
    for (;;) {
      const next = command.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+|(?:nohup|nice|time|command)\s+|timeout\s+\S+\s+)/, "");
      if (next === command) break;
      command = next;
    }
    if (command !== "") commands.push(command);
    current = "";
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote !== null) {
      current += c;
      if (c === "\\" && quote === '"') current += line[++i] ?? "";
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      current += c;
    } else if (c === "\\") {
      current += c + (line[++i] ?? "");
    } else if (c === ";" || c === "\n" || c === "|" || (c === "&" && line[i - 1] !== ">" && line[i + 1] !== ">")) {
      end();
    } else {
      current += c;
    }
  }
  end();
  return commands;
}

/** A file rule's path: `//x` is absolute, `~/x` is in the home folder, anything else starts at the project; a bare name matches anywhere. */
const filePattern = (spec: string, cwd: string): string =>
  spec.startsWith("//") ? spec.slice(1) : spec.startsWith("~") ? expandHome(spec) : spec.includes("/") ? path.posix.join(cwd, spec.replace(/^\.?\//, "")) : `**/${spec}`;

function matchesFile(spec: string, file: string, cwd: string): boolean {
  const pattern = filePattern(spec, cwd);
  const folder = pattern.endsWith("/**") ? pattern.slice(0, -3) : undefined;
  return globMatch(pattern, file, { sep: "/" }) || globMatch(`${pattern.replace(/\/$/, "")}/**`, file, { sep: "/" }) || (folder !== undefined && globMatch(folder, file, { sep: "/" }));
}
