import path from "node:path";
import { CLOT_HOME } from "@clots/ui-api-schemas";

/**
 * What a shell line would delete, for the `Delete` rules. It reads far more than the lock does, because refusing what it cannot read
 * would ask the user about half of a worker's day: pipes, redirections, here-documents, subshells and substitutions are followed. What
 * it still cannot pin down, in a line that names a deleting command, is "unknown", which every `Delete` rule matches.
 */
export type DeleteTarget =
  /** A file or folder, as an absolute path. */
  | { kind: "path"; path: string }
  /** A shell pattern: the folder it is looked for in. */
  | { kind: "glob"; path: string }
  | { kind: "unknown" };

const UNKNOWN: DeleteTarget = { kind: "unknown" };
/** Where an expansion stood in a word. */
const HOLE = "\u0000";

interface Word {
  text: string;
  /** What stood at each hole: a variable's name, or the line a substitution runs. */
  holes: ({ variable: string } | { command: string })[];
  glob: boolean;
  /** It starts with an unquoted ~. */
  tilde: boolean;
}

interface Command {
  words: Word[];
  /** The bodies of its here-documents. */
  input: string[];
}

/** A command, or the start or end of a subshell: a `cd` inside one does not outlast it. */
type Piece = Command | "(" | ")";

const DELETERS = new Set(["rm", "rmdir", "unlink", "shred"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const NAMES_A_DELETE = /(^|[^A-Za-z0-9_.-])(rm|rmdir|unlink|shred)($|[^A-Za-z0-9_.-])|-delete\b|\bgit\b[^;&|\n]*\bclean\b/;

class Unreadable extends Error {}

/** Where a `(...)` opened before `from` closes, past any quoted brackets. */
function closing(text: string, from: number): number {
  let depth = 1;
  let quote: string | null = null;
  for (let i = from; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\\" && quote !== "'") i++;
    else if (quote !== null) {
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  throw new Unreadable();
}

/** The expansion that starts at `$` or a backquote: what it holds and where it ends. Undefined for a plain `$`. */
function expansion(text: string, at: number): { hole: Word["holes"][number]; end: number } | undefined {
  if (text[at] === "`") {
    const end = text.indexOf("`", at + 1);
    if (end === -1) throw new Unreadable();
    return { hole: { command: text.slice(at + 1, end) }, end };
  }
  if (text[at] !== "$") return undefined;
  if (text[at + 1] === "(") {
    const end = closing(text, at + 2);
    return { hole: { command: text.slice(at + 2, end) }, end };
  }
  if (text[at + 1] === "{") {
    const end = text.indexOf("}", at + 2);
    if (end === -1) throw new Unreadable();
    return { hole: { variable: text.slice(at + 2, end) }, end };
  }
  const name = /^([A-Za-z_][A-Za-z0-9_]*|[0-9@*#?!$-])/.exec(text.slice(at + 1))?.[1];
  return name === undefined ? undefined : { hole: { variable: name }, end: at + name.length };
}

function split(line: string): Piece[] {
  const pieces: Piece[] = [];
  let command: Command = { words: [], input: [] };
  let word: Word | undefined;
  /** The next word is a redirection's file, or a here-document's end. */
  let next: "file" | "heredoc" | "heredoc-tabs" | undefined;
  let heredocs: { end: string; quoted: boolean; tabs: boolean; command: Command }[] = [];
  let quoted = false;

  const open = (): Word => (word ??= { text: "", holes: [], glob: false, tilde: false });
  const endWord = () => {
    if (!word) return;
    if (next === "heredoc" || next === "heredoc-tabs") heredocs.push({ end: word.text, quoted, tabs: next === "heredoc-tabs", command });
    else if (next !== "file") command.words.push(word);
    next = undefined;
    word = undefined;
    quoted = false;
  };
  const endCommand = () => {
    endWord();
    if (command.words.length > 0 || command.input.length > 0 || heredocs.some((h) => h.command === command)) pieces.push(command);
    command = { words: [], input: [] };
  };
  const add = (hole: Word["holes"][number]) => {
    open().holes.push(hole);
    open().text += HOLE;
  };

  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end === -1) throw new Unreadable();
      open().text += line.slice(i + 1, end);
      quoted = true;
      i = end;
    } else if (c === '"') {
      open();
      quoted = true;
      for (i++; line[i] !== '"'; i++) {
        if (i >= line.length) throw new Unreadable();
        if (line[i] === "\\" && '"\\$`\n'.includes(line[i + 1] ?? "")) {
          i++;
          if (line[i] !== "\n") open().text += line[i];
          continue;
        }
        const found = expansion(line, i);
        if (found) {
          add(found.hole);
          i = found.end;
        } else open().text += line[i];
      }
    } else if (c === "\\") {
      i++;
      if (line[i] !== "\n") {
        open().text += line[i] ?? "";
        quoted = true;
      }
    } else if (c === "$" && (line[i + 1] === "'" || line[i + 1] === '"')) {
      add({ variable: "$'" });
    } else if (c === "$" || c === "`") {
      const found = expansion(line, i);
      if (found) {
        add(found.hole);
        i = found.end;
      } else open().text += c;
    } else if (c === "#" && !word) {
      while (i + 1 < line.length && line[i + 1] !== "\n") i++;
    } else if (c === " " || c === "\t" || c === "\r") {
      endWord();
    } else if (c === "\n") {
      endCommand();
      for (const doc of heredocs) {
        const body: string[] = [];
        let found = false;
        while (i + 1 < line.length) {
          const end = line.indexOf("\n", i + 1);
          const text = line.slice(i + 1, end === -1 ? line.length : end);
          i = end === -1 ? line.length : end;
          if ((doc.tabs ? text.replace(/^\t+/, "") : text) === doc.end) {
            found = true;
            break;
          }
          body.push(text);
        }
        if (!found) i = line.length;
        doc.command.input.push(body.join("\n"));
        // Substitutions in a body whose end is not quoted run as the line is read.
        if (!doc.quoted) {
          const text = body.join("\n");
          for (let at = 0; at < text.length; at++) {
            if (text[at] !== "`" && !(text[at] === "$" && text[at + 1] === "(")) continue;
            const run = expansion(text, at)!;
            if ("command" in run.hole) pieces.push("(", ...split(run.hole.command), ")");
            at = run.end;
          }
        }
      }
      heredocs = [];
    } else if (c === ">" || c === "<") {
      // A number right before is the descriptor, not a word.
      if (word && /^[0-9]+$/.test(word.text) && word.holes.length === 0) word = undefined;
      endWord();
      if (c === "<" && line[i + 1] === "<" && line[i + 2] !== "<") {
        i++;
        const tabs = line[i + 1] === "-";
        if (tabs) i++;
        while (line[i + 1] === " ") i++;
        next = tabs ? "heredoc-tabs" : "heredoc";
      } else if (c === "<" && line[i + 1] === "(") {
        // Process substitution: what is inside runs.
        const end = closing(line, i + 2);
        pieces.push("(", ...split(line.slice(i + 2, end)), ")");
        i = end;
      } else {
        while (">&|<".includes(line[i + 1] ?? " ")) i++;
        next = "file";
      }
    } else if (c === "&" && line[i + 1] === ">") {
      endWord();
    } else if (c === ";" || c === "|" || c === "&") {
      endCommand();
      if (line[i + 1] === c || (c === "|" && line[i + 1] === "&")) i++;
    } else if (c === "(" || c === ")") {
      endCommand();
      pieces.push(c);
    } else {
      const first = !word;
      const into = open();
      if (c === "~" && first) into.tilde = true;
      if (c === "*" || c === "?" || c === "[" || (c === "{" && /^\{[^\s{}]*(,|\.\.)[^\s{}]*\}/.test(line.slice(i)))) into.glob = true;
      into.text += c;
    }
  }
  endCommand();
  return pieces;
}

/** The words that only introduce a command. */
const KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "!", "{", "}", "coproc"]);
/** Programs that run the command after them, with the options of theirs that take a value. */
const WRAPPERS: Record<string, string[]> = {
  env: ["-u", "-C", "-S"],
  command: [],
  builtin: [],
  exec: ["-a"],
  nohup: [],
  nice: ["-n"],
  time: [],
  stdbuf: ["-i", "-o", "-e"],
  ionice: ["-c", "-n"],
  setsid: [],
  timeout: ["-s", "-k"],
  sudo: ["-u", "-g", "-h", "-p", "-C", "-r", "-t", "-U", "-D"],
  doas: ["-u", "-C"],
  xargs: ["-n", "-P", "-I", "-L", "-d", "-a", "-s", "-E"],
};

interface Reading {
  line: string;
  targets: DeleteTarget[];
  /** Variables given a name from mktemp earlier in the line: their paths are scratch. */
  scratch: Set<string>;
}

/** A word that is a path under a folder mktemp made. */
const isScratch = (word: Word, r: Reading): boolean => {
  const hole = word.holes[0];
  return word.holes.length === 1 && word.text.startsWith(HOLE) && hole !== undefined && "variable" in hole && r.scratch.has(hole.variable) && !word.text.slice(1).split("/").includes("..");
};

function resolve(word: Word, base: string | undefined, r: Reading): DeleteTarget | undefined {
  if (word.holes.length > 0) return isScratch(word, r) ? undefined : UNKNOWN;
  let text = word.text;
  if (word.tilde) {
    if (text !== "~" && !text.startsWith("~/")) return UNKNOWN;
    text = CLOT_HOME + text.slice(1);
  }
  if (base === undefined && !text.startsWith("/")) return UNKNOWN;
  if (!word.glob) return { kind: "path", path: path.posix.resolve(base ?? "/", text) };
  const magic = text.search(/[*?[{]/);
  if (text.slice(magic).split("/").includes("..")) return UNKNOWN;
  return { kind: "glob", path: path.posix.resolve(base ?? "/", text.slice(0, text.lastIndexOf("/", magic) + 1) || ".") };
}

/** The words that are not options, and everything after `--`. `valued` options take the next word. */
function operands(words: Word[], valued: string[] = []): Word[] {
  const found: Word[] = [];
  for (let i = 0; i < words.length; i++) {
    const { text } = words[i]!;
    if (text === "--") return [...found, ...words.slice(i + 1)];
    if (valued.includes(text)) i++;
    else if (!text.startsWith("-") || text === "-") found.push(words[i]!);
  }
  return found;
}

/** Reads a line's commands in order, from the folder `base` (undefined when it cannot be known). */
function read(pieces: Piece[], base: string | undefined, r: Reading): void {
  const outer: (string | undefined)[] = [];
  for (const piece of pieces) {
    if (piece === "(") outer.push(base);
    else if (piece === ")") base = outer.pop() ?? base;
    else base = run(piece, base, r);
  }
}

/** The wrappers that can run their command in another folder, by the short option for it (the long one is --chdir). */
const CHDIR: Record<string, string> = { env: "-C", sudo: "-D" };

/** The folder a word names, from `at`; undefined when it cannot be known. */
function into(word: Word, at: string | undefined, r: Reading): string | undefined {
  // A folder mktemp made is under /tmp.
  if (isScratch(word, r)) return "/tmp";
  const target = resolve(word, at, r);
  return target?.kind === "path" ? target.path : undefined;
}

/**
 * Reads one command and returns the folder the next one runs in. `wrapped` is given for a command a wrapper moved, whose substitutions
 * are already read; `piped` says its names also come from a pipe (xargs).
 */
function run(command: Command, base: string | undefined, r: Reading, wrapped?: { piped: boolean }): string | undefined {
  // What a substitution runs, it runs first, in a shell of its own and in the folder before any wrapper's.
  if (!wrapped) for (const word of command.words) for (const hole of word.holes) if ("command" in hole) read(split(hole.command), base, r);

  let words = command.words;
  let piped = wrapped?.piped ?? false;
  /** Set when a wrapper moves its command: that folder is the command's alone. */
  let moved: { to: string | undefined } | undefined;
  for (;;) {
    const first = words[0];
    if (!first) return base;
    const assigned = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/.exec(first.text);
    if (assigned) {
      const [hole] = first.holes;
      if (first.text === `${assigned[1]}=${HOLE}` && hole && "command" in hole && /^\s*mktemp\b/.test(hole.command) && !/\s(-p|--tmpdir|[^-\s]*\/)/.test(hole.command)) r.scratch.add(assigned[1]!);
      else r.scratch.delete(assigned[1]!);
      words = words.slice(1);
      continue;
    }
    if (KEYWORDS.has(first.text) || ["export", "local", "declare", "readonly"].includes(first.text)) {
      words = words.slice(1);
      continue;
    }
    const wrapper = path.posix.basename(first.text);
    const valued = WRAPPERS[wrapper];
    if (!valued) break;
    if (wrapper === "xargs") piped = true;
    words = words.slice(1);
    const short = CHDIR[wrapper];
    // One wrapper's folder options replace each other (the last wins); a wrapper inside it starts from there.
    const from = moved ? moved.to : base;
    while (words[0]?.text.startsWith("-")) {
      const option = words[0];
      const apart = short !== undefined && (option.text === short || option.text === "--chdir");
      const joined = short === undefined ? undefined : [`--chdir=`, short].find((flag) => option.text.startsWith(flag) && option.text.length > flag.length);
      const dir = apart ? words[1] : joined && { ...option, text: option.text.slice(joined.length) };
      if (dir) moved = { to: into(dir, from, r) };
      words = words.slice(apart || valued.includes(option.text) ? 2 : 1);
    }
    // timeout takes its duration before the command.
    if (wrapper === "timeout") words = words.slice(1);
  }

  if (moved) {
    run({ words, input: command.input }, moved.to, r, { piped });
    return base;
  }
  const [head, ...args] = words as [Word, ...Word[]];
  if (head.holes.length > 0) {
    if (NAMES_A_DELETE.test(r.line)) r.targets.push(UNKNOWN);
    return base;
  }
  const name = path.posix.basename(head.text);
  const add = (word: Word, at = base) => {
    const target = piped ? UNKNOWN : resolve(word, at, r);
    if (target) r.targets.push(target);
  };
  const folder = (word: Word | undefined, at = base): string | undefined => {
    if (!word) return CLOT_HOME;
    return word.text === "-" ? undefined : into(word, at, r);
  };

  if (name === "cd" || name === "pushd") return folder(operands(args)[0]);
  if (name === "popd") return undefined;

  if (DELETERS.has(name)) {
    const found = operands(args, name === "shred" ? ["-n", "-s"] : []);
    for (const word of found) add(word);
    // The names come from what is piped in.
    if (piped && found.length === 0) r.targets.push(UNKNOWN);
  } else if (SHELLS.has(name)) {
    const flag = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a.text));
    const script = flag === -1 ? undefined : args[flag + 1];
    if (script) {
      if (script.holes.length === 0) read(split(script.text), base, r);
      else if (NAMES_A_DELETE.test(r.line)) r.targets.push(UNKNOWN);
    } else if (command.input.length > 0) {
      for (const body of command.input) read(split(body), base, r);
    } else if (operands(args).length === 0 && NAMES_A_DELETE.test(r.line)) {
      // It reads its commands from what is piped in.
      r.targets.push(UNKNOWN);
    }
  } else if (name === "eval") {
    if (args.some((a) => a.holes.length > 0)) {
      if (NAMES_A_DELETE.test(r.line)) r.targets.push(UNKNOWN);
    } else read(split(args.map((a) => a.text).join(" ")), base, r);
  } else if (name === "find") {
    let at = 0;
    while (/^-(H|L|P|D|O\d*)$/.test(args[at]?.text ?? "")) at += args[at]!.text === "-D" ? 2 : 1;
    const starts: Word[] = [];
    for (; at < args.length && !/^[-(!),]/.test(args[at]!.text); at++) starts.push(args[at]!);
    const rest = args.slice(at);
    const deletes = rest.some((a, i) => a.text === "-delete" || (/^-(exec|execdir|ok|okdir)$/.test(a.text) && (DELETERS.has(path.posix.basename(rest[i + 1]?.text ?? "")) || (SHELLS.has(path.posix.basename(rest[i + 1]?.text ?? "")) && NAMES_A_DELETE.test(r.line)))));
    if (deletes) for (const start of starts.length > 0 ? starts : [{ text: ".", holes: [], glob: false, tilde: false }]) add(start);
  } else if (name === "git") {
    let at = base;
    let i = 0;
    for (; i < args.length && args[i]!.text.startsWith("-"); i++) {
      const flag = args[i]!.text;
      if (flag === "-C" || flag === "--work-tree") at = folder(args[++i], at);
      else if (flag === "-c" || flag === "--git-dir") i++;
      else if (flag.startsWith("--work-tree=")) at = folder({ ...args[i]!, text: flag.slice("--work-tree=".length) }, at);
    }
    if (args[i]?.text !== "clean") return base;
    const rest = args.slice(i + 1);
    if (rest.some((a) => a.text === "--dry-run" || /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a.text))) return base;
    const paths = operands(rest, ["-e", "--exclude"]);
    if (paths.length === 0) r.targets.push(at === undefined ? UNKNOWN : { kind: "path", path: at });
    for (const word of paths) {
      if (word.text.startsWith(":")) r.targets.push(UNKNOWN);
      else add(word, at);
    }
  }
  return base;
}

/** What `line`, run in `cwd`, would delete. Empty for a line that deletes nothing. */
export function parseDeletes(line: string, cwd: string): DeleteTarget[] {
  const reading: Reading = { line, targets: [], scratch: new Set() };
  try {
    read(split(line), cwd, reading);
  } catch (error) {
    if (!(error instanceof Unreadable)) throw error;
    if (NAMES_A_DELETE.test(line)) reading.targets.push(UNKNOWN);
  }
  return reading.targets;
}
