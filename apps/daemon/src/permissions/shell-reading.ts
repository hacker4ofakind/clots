import path from "node:path";

/**
 * A shell line as the rules have to see it where Claude Code does not match them itself: every command in it, those inside
 * substitutions, subshells, groups and loops too, and the files it names. It is read generously: what it cannot follow is still
 * looked at as written, and a wrong match only refuses or asks once too often.
 */

const KEYWORDS = /^(?:(?:if|then|elif|else|while|until|do|time|!|\{)\s+|[A-Za-z_][A-Za-z0-9_]*\+?=(?:"[^"]*"|'[^']*'|\S)*\s+|(?:nohup|nice|command|stdbuf|env|exec|builtin)\s+|timeout\s+(?:-\S+\s+)*\S+\s+)/;

/** Every command of a line as written, without what stands before its name. */
export function commandsIn(line: string): string[] {
  const found: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  const end = () => {
    let command = current.trim();
    for (let next = command.replace(KEYWORDS, ""); next !== command; next = command.replace(KEYWORDS, "")) command = next.trim();
    if (command !== "") found.push(command);
    current = "";
  };
  const source = line.replace(/\\\n/g, "");
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (quote === "'") {
      current += c;
      if (c === "'") quote = null;
      continue;
    }
    if (c === "\\") {
      current += c + (source[++i] ?? "");
      continue;
    }
    // A substitution runs whether or not it stands in double quotes; `<(` and `>(` run too.
    const opens = (c === "$" || ((c === "<" || c === ">") && quote === null)) && source[i + 1] === "(";
    if (opens || c === "`") {
      const from = opens ? i + 2 : i + 1;
      const to = opens ? closing(source, from) : tick(source, from);
      const inner = source.slice(from, to);
      found.push(...commandsIn(opens ? inner : inner.replace(/\\([`$\\])/g, "$1")));
      current += source.slice(i, to + 1);
      i = to;
      continue;
    }
    if (c === '"') {
      quote = quote === '"' ? null : '"';
      current += c;
    } else if (quote !== null) current += c;
    else if (c === "'") {
      quote = "'";
      current += c;
    } else if (c === ";" || c === "\n" || c === "|" || c === "(" || c === ")" || (c === "&" && source[i - 1] !== ">" && source[i - 1] !== "<" && source[i + 1] !== ">")) end();
    else current += c;
  }
  end();
  return found;
}

/** Where the bracket opened before `from` closes. */
function closing(source: string, from: number): number {
  let depth = 1;
  let quote: string | null = null;
  for (let i = from; i < source.length; i++) {
    const c = source[i]!;
    if (c === "\\" && quote !== "'") i++;
    else if (quote !== null) quote = c === quote ? null : quote;
    else if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return source.length;
}

function tick(source: string, from: number): number {
  for (let i = from; i < source.length; i++) {
    if (source[i] === "\\") i++;
    else if (source[i] === "`") return i;
  }
  return source.length;
}

/** Commands whose arguments are files they show. */
const SHOW = new Set(["cat", "head", "tail", "sed", "less", "more", "nl", "tac", "awk", "gawk", "cut", "sort", "uniq", "wc", "grep", "egrep", "fgrep", "rg", "strings", "xxd", "od", "hexdump", "base64", "diff", "cmp", "jq", "cp", "mv", "ln", "source", "."]);
/** Commands whose arguments are files they write. */
const WRITE = new Set(["tee", "touch", "truncate", "cp", "mv", "ln", "install", "rm", "chmod", "chown"]);

/** The words of one command, unquoted, and the files its redirections name. */
function wordsOf(command: string): { words: string[]; from: string[]; to: string[] } {
  const words: string[] = [];
  const from: string[] = [];
  const to: string[] = [];
  let word = "";
  let inWord = false;
  let into: string[] = words;
  const end = () => {
    if (inWord) {
      into.push(word);
      into = words;
    }
    word = "";
    inWord = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === "'" || c === '"') {
      inWord = true;
      for (i++; i < command.length && command[i] !== c; i++) word += c === '"' && command[i] === "\\" ? (command[++i] ?? "") : command[i];
    } else if (c === "\\") {
      inWord = true;
      word += command[++i] ?? "";
    } else if (/\s/.test(c)) end();
    else if (c === "<" || c === ">") {
      // The number before a redirection is a stream, not a word.
      if (/^\d+$/.test(word)) {
        word = "";
        inWord = false;
      }
      end();
      const start = i;
      while (/[<>&|]/.test(command[i + 1] ?? "")) i++;
      const sign = command.slice(start, i + 1);
      // `<<` begins a here-document and `<<<` a text; `>&2` names a stream.
      into = sign.startsWith("<<") || (sign.endsWith("&") && /^\s*[\d-]/.test(command.slice(i + 1))) ? [] : c === "<" ? from : to;
    } else {
      inWord = true;
      word += c;
    }
  }
  end();
  return { words, from, to };
}

/** The files a line names to read and to write, as absolute paths where the line spells them out. */
export function filesIn(line: string, cwd: string): { read: string[]; write: string[] } {
  const read = new Set<string>();
  const write = new Set<string>();
  let folder = cwd;
  const at = (file: string) => path.posix.resolve(folder, file.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, "/home/clot"));
  for (const command of commandsIn(line)) {
    const { words, from, to } = wordsOf(command);
    for (const file of from) read.add(at(file));
    for (const file of to) write.add(at(file));
    const name = path.posix.basename(words[0] ?? "");
    const args = words.slice(1).flatMap((word) => (word.startsWith("-") ? (/^--?[A-Za-z-]+=(.+)$/.exec(word)?.slice(1) ?? []) : [word]));
    if (name === "cd" && args[0] !== undefined) folder = at(args[0]);
    if (SHOW.has(name)) for (const file of args) read.add(at(file));
    if (WRITE.has(name) || (name === "sed" && words.some((word) => /^(-[a-zA-Z]*i|--in-place)/.test(word)))) for (const file of args) write.add(at(file));
  }
  return { read: [...read], write: [...write] };
}
