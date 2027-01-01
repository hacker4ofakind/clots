import path from "node:path";

/**
 * A shell line as the rules have to see it where Claude Code does not match them itself: every command in it, those inside
 * substitutions, subshells, groups and loops too, and the files it names. It is read generously: what it cannot follow is still
 * looked at as written, and a wrong match only refuses or asks once too often.
 */

const KEYWORDS = /^(?:function\s+[^\s(){}]+\s+\{\s+|(?:if|then|elif|else|while|until|do|time|!|\{)\s+|[A-Za-z_][A-Za-z0-9_]*\+?=(?:"[^"]*"|'[^']*'|\S)*\s+|(?:nohup|nice|command|stdbuf|env|exec|builtin)\s+|timeout\s+(?:(?:-[ks]|--kill-after|--signal)\s+\S+\s+|-\S+\s+)*\S+\s+)/;

/**
 * Every command of a line as written, without what stands before its name. Where bash could read a line in more than one way for all this
 * can tell, each reading counts: with its continued lines joined, with `<<` as a shift, and, when its quotes do not close, without
 * them. A line that takes too long to read is `UNREADABLE`, which every rule covers.
 */
export function commandsIn(line: string, budget = { left: BUDGET }): string[] {
  return [...new Set(everyCommandIn(line, budget))];
}

/** The same, with a command listed as often as it stands there: a `cd` said twice goes two folders in. */
function everyCommandIn(line: string, budget: { left: number }): string[] {
  const found: string[] = [];
  const joined = line.replace(/\\\n/g, "");
  const readings = new Set([line, joined]);
  // `>|` is one redirection and not a pipe, and after an escaped `<` or `>` a `&` ends the command.
  if (joined.includes(">|")) readings.add(joined.replaceAll(">|", "> "));
  if (/\\[<>]&/.test(joined)) readings.add(joined.replace(/(\\[<>])&/g, "$1;"));
  // Where a word ends after these is easily misjudged, and with it what begins a comment.
  if (/#/.test(line) && /\(\(|\$\{/.test(line)) readings.add(line.replaceAll("#", " "));
  for (const reading of readings) {
    if ((budget.left -= 1) < 0) return [UNREADABLE];
    const scanned = scan(reading, budget);
    for (const command of scanned.found) found.push(command);
    if (scanned.open && /["'`]/.test(reading)) readings.add(reading.replace(/["'`]/g, " "));
  }
  return found;
}

/** How much reading one line gets: the texts read in it and the commands its wrappers could be running. */
const BUDGET = 2_000;

/** Stands for a line that could not be read to its end. */
export const UNREADABLE = "\0unreadable";

function scan(line: string, budget: { left: number }): { found: string[]; open: boolean } {
  const found: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  /** Here-documents begun on this line, whose text follows it. */
  let documents: { word: string; tabs: boolean; plain: boolean }[] = [];
  const end = () => {
    let command = current.trim();
    for (let next = command.replace(KEYWORDS, ""); next !== command; next = command.replace(KEYWORDS, "")) command = next.trim();
    if (command !== "") found.push(command);
    current = "";
  };
  const source = line;
  /** Whether the next character begins a word, which is the only place a comment can start. */
  let fresh = true;
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    const begins: boolean = fresh;
    fresh = quote === null && /[\s;|&()<>]/.test(c);
    if (quote === "'") {
      current += c;
      if (c === "'") quote = null;
      continue;
    }
    if (c === "\\") {
      // A backslash-newline is nothing at all: the word it stands in goes on.
      if (source[i + 1] === "\n") {
        i++;
        fresh = begins;
      } else current += c + (source[++i] ?? "");
      continue;
    }
    // Arithmetic: `<<` in it is a shift. Whatever it is, what it holds is looked at too.
    if (quote === null && c === "(" && source[i + 1] === "(") {
      const inner = closing(source, i + 2);
      if (source[inner + 1] === ")") {
        const text = source.slice(i + 2, inner);
        found.push(...everyCommandIn(text, budget), ...(text.includes("<<") ? everyCommandIn(text.replaceAll("<<", " "), budget) : []));
        i = inner + 1;
        // A command of its own, not a part of a word: a comment can follow, or a loop's `do`.
        end();
        fresh = true;
        continue;
      }
    }
    // A substitution runs whether or not it stands in double quotes; `<(` and `>(` run too.
    const opens = (c === "$" || ((c === "<" || c === ">") && quote === null)) && source[i + 1] === "(";
    if (opens || c === "`") {
      const from = opens ? i + 2 : i + 1;
      const to = opens ? closing(source, from) : tick(source, from);
      const inner = source.slice(from, to);
      if (opens && inner.startsWith("(") && inner.includes("<<")) found.push(...everyCommandIn(inner.replaceAll("<<", " "), budget));
      found.push(...everyCommandIn(opens ? inner : inner.replace(/\\([`$\\])/g, "$1"), budget));
      current += source.slice(i, to + 1);
      i = to;
      fresh = false;
      continue;
    }
    if (quote === null && c === "#" && begins) {
      // A comment: a quote in it opens nothing.
      while (i + 1 < source.length && source[i + 1] !== "\n") i++;
      continue;
    }
    const heredoc = quote === null && c === "<" && source[i + 1] === "<" && source[i + 2] !== "<" && source[i - 1] !== "<" ? /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|((?:\\.|[^\s;|&()<>'"\\])+))/.exec(source.slice(i)) : null;
    if (heredoc) {
      const word = heredoc[2] ?? heredoc[3] ?? heredoc[4]!.replace(/\\(.)/g, "$1");
      documents.push({ word, tabs: heredoc[1] === "-", plain: heredoc[4] === undefined || heredoc[4].includes("\\") });
      current += heredoc[0];
      i += heredoc[0].length - 1;
      fresh = false;
      continue;
    }
    if (quote === null && c === "\n" && documents.length > 0) {
      end();
      for (const { word, tabs, plain } of documents) {
        let body = "";
        let ended = false;
        while (i < source.length && !ended) {
          const stop = source.indexOf("\n", i + 1);
          const text = source.slice(i + 1, stop < 0 ? source.length : stop);
          i = stop < 0 ? source.length : stop;
          ended = (tabs ? text.replace(/^\t+/, "") : text) === word;
          if (!ended) body += `${text}\n`;
        }
        // An end that never comes may have been misread: what it swallowed counts as commands.
        if (!ended) found.push(...everyCommandIn(body, budget));
        // Its substitutions run unless its end was quoted.
        else if (!plain) found.push(...substitutions(body, budget));
      }
      documents = [];
      fresh = true;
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
  return { found, open: quote !== null };
}

/** The commands inside the substitutions of a text that is not one itself. */
function substitutions(text: string, budget: { left: number }): string[] {
  const found: string[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if ((text[i] === "$" && text[i + 1] === "(") || text[i] === "`") {
      const opens = text[i] === "$";
      const from = i + (opens ? 2 : 1);
      const to = opens ? closing(text, from) : tick(text, from);
      found.push(...everyCommandIn(text.slice(from, to), budget));
      i = to;
    }
  }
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
const SHOW = new Set(["cat", "head", "tail", "sed", "less", "more", "nl", "tac", "awk", "gawk", "cut", "sort", "uniq", "wc", "grep", "egrep", "fgrep", "rg", "strings", "xxd", "od", "hexdump", "base64", "diff", "cmp", "comm", "join", "paste", "column", "fold", "fmt", "rev", "expand", "unexpand", "iconv", "split", "jq", "cp", "mv", "ln", "source", ".", "file", "stat", "ls", "dir", "tree", "du", "find", "readlink", "realpath", "md5sum", "sha1sum", "sha224sum", "sha256sum", "sha384sum", "sha512sum", "b2sum", "cksum", "sum", "shasum", "zcat", "bzcat", "xzcat", "lzcat"]);
/** Git's commands whose arguments can be files they show. */
const GIT_SHOW = new Set(["diff", "show", "blame", "grep"]);
/** Commands whose arguments are files they write. */
const WRITE = new Set(["tee", "touch", "truncate", "cp", "mv", "ln", "install", "rm", "chmod", "chown", "mkdir", "rmdir", "unlink", "shred", "rsync"]);
/** Commands that put a packed or unpacked file in the stead of the one they are given, unless an option says to leave it. */
const REPACK = new Set(["gzip", "gunzip", "bzip2", "bunzip2", "xz", "unxz", "lzma", "unlzma"]);
/** The options of theirs that are known to take no value. With any other, what the command does to which file is not known. */
const PACK_OPTION = /^(?:-[cdefhklLnNqrtvz0-9]+|--(?:stdout|to-stdout|list|test|keep|force|quiet|verbose|best|fast|recursive|decompress|uncompress|compress))$/;
const UNPACKERS = new Set(["gunzip", "bunzip2", "unxz", "unlzma"]);
const packSuffix = (name: string): string => (name.includes("bzip2") || name === "bunzip2" ? ".bz2" : name.includes("xz") ? ".xz" : name.includes("lzma") ? ".lzma" : ".gz");
const unpacked = (file: string): string => file.replace(/\.(?:tgz|taz|txz|tbz2?)$/, ".tar").replace(/\.(?:gz|bz2|xz|lzma|Z)$/, "");

/** What one of them does with the files it is given; undefined when its options do not tell. */
function repack(name: string, words: string[]): { readsOut: boolean; keeps: boolean; unpacks: boolean } | undefined {
  const end = words.indexOf("--");
  const options = words.slice(0, end < 0 ? words.length : end).filter((word) => word.startsWith("-") && word.length > 1);
  if (!options.every((word) => PACK_OPTION.test(word))) return undefined;
  const has = (letter: string, ...long: string[]) => options.some((word) => (word.startsWith("--") ? long.includes(word.slice(2)) : word.includes(letter)));
  // Asked to compress as well, which of the two holds is the later one: then it counts as writing.
  const looks = (has("l", "list") || has("t", "test")) && !has("z", "compress");
  return { readsOut: has("c", "stdout", "to-stdout") || looks, keeps: has("k", "keep"), unpacks: UNPACKERS.has(name) || has("d", "decompress", "uncompress") };
}

/** The words that can name a file: all but the options, and what an option is given with `=`. */
const operands = (words: string[]): string[] => words.flatMap((word) => (word.startsWith("-") ? (/^--?[\w-]+=(.+)$/.exec(word)?.slice(1) ?? []) : [word]));

const home = (file: string): string => file.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, "/home/clot");

/** Git's other options of its own whose value is the word after them. */
const TAKES_A_VALUE = new Set(["-c", "--git-dir", "--namespace", "--attr-source", "--config-env", "--super-prefix"]);

/** The folders git's own options name, in the order they stand, and the words after them. Undefined when they name none. */
function gitFolders(run: string[]): { named: { moves: boolean; folder: string }[]; rest: string[] } | undefined {
  const named: { moves: boolean; folder: string }[] = [];
  let i = 1;
  for (; i < run.length && run[i]!.startsWith("-"); i++) {
    const word = run[i]!;
    const joined = /^--work-tree=(.+)$/.exec(word)?.[1];
    if (word === "-C" || word === "--work-tree") named.push({ moves: word === "-C", folder: run[++i] ?? "." });
    else if (joined !== undefined) named.push({ moves: false, folder: joined });
    else if (TAKES_A_VALUE.has(word)) i++;
  }
  return named.length === 0 ? undefined : { named, rest: operands(run.slice(i)) };
}

/** A word so far, where a quote or a backslash ends the name of a variable that what follows would go on with (`"$F"more`). */
const ended = (word: string, next: string | undefined): string => (/\w/.test(next ?? "") ? word.replace(/\$([A-Za-z_]\w*)$/, "${$1}") : word);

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
      word = ended(word, command[i + 1]);
      for (i++; i < command.length && command[i] !== c; i++) word += c === '"' && command[i] === "\\" ? (command[++i] ?? "") : command[i];
      word = ended(word, command[i + 1]);
    } else if (c === "\\") {
      inWord = true;
      word = ended(word, command[i + 1]) + (command[++i] ?? "");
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

/** Commands that run the command among their arguments. */
const WRAPPERS = new Set(["env", "command", "nohup", "nice", "ionice", "time", "timeout", "stdbuf", "setsid", "sudo", "doas", "xargs", "exec", "builtin", "watch", "strace", "chroot"]);

/** What one command may run: the words of each command among its own, and the lines it hands to a shell. Null past the budget. */
function runsOf(words: string[], budget: { left: number }): { runs: string[][]; lines: string[] } | null {
  while (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(words[0] ?? "")) words = words.slice(1);
  const runs = [words];
  const first = path.posix.basename(words[0] ?? "");
  // Which of a wrapper's words are its options' values is not known: the command may begin at any of them. An option
  // that stands first is one of a wrapper already taken off.
  if (WRAPPERS.has(first) || first.startsWith("-")) {
    if ((budget.left -= words.length) < 0) return null;
    for (let from = 1; from < words.length; from++) runs.push(words.slice(from));
  }
  const lines = runs.flatMap((run) => {
    const name = path.posix.basename(run[0] ?? "");
    if (/^(?:ba|z|da|k)?sh$/.test(name) && run.some((word) => /^-[a-z]*c[a-z]*$/.test(word))) return run.slice(1);
    return name === "eval" ? [run.slice(1).join(" ")] : [];
  });
  return { runs, lines: [...new Set(lines)] };
}

/** Shells within shells further than this are not followed. */
const DEPTH = 4;

/**
 * Every command of a line and of the lines it hands to a shell, in the order they stand, each with what it may run. False when
 * they are too many or too deep to follow: every rule then covers the line.
 */
function walk(line: string, see: (command: string, parts: ReturnType<typeof wordsOf>, runs: string[][]) => boolean): boolean {
  const budget = { left: BUDGET };
  const look = (text: string, depth: number): boolean => {
    for (const command of everyCommandIn(text, budget)) {
      if (command === UNREADABLE) return false;
      const parts = wordsOf(command);
      const found = runsOf(parts.words, budget);
      if (found === null || !see(command, parts, found.runs)) return false;
      if (found.lines.length > 0 && depth >= DEPTH) return false;
      if (!found.lines.every((inner) => look(inner, depth + 1))) return false;
    }
    return true;
  };
  return look(line, 0);
}

/**
 * Every way a line's commands can be named: as written, and as their plain words, so that neither a quote nor a second space, a path
 * before the name or a wrapper with options makes another command of it.
 */
export function namesIn(line: string): string[] {
  const names = new Set<string>();
  const whole = walk(line, (command, _, runs) => {
    names.add(command);
    for (const run of runs) {
      if (run.length === 0) continue;
      names.add(run.join(" "));
      names.add([path.posix.basename(run[0]!), ...run.slice(1)].join(" "));
    }
    return true;
  });
  if (!whole) names.add(UNREADABLE);
  return [...names];
}

/** Stands for a value that is not worked out: a line that reads a file by it is too much to follow. */
const UNKNOWN = null;

/** What a line gives each variable it sets, by any of its assignments. Which of them stands where it is read is not followed. */
function valuesIn(source: string): Map<string, Set<string | null>> {
  const values = new Map<string, Set<string | null>>();
  const line = source.replace(/\\\n/g, "");
  for (const match of line.matchAll(/(?<![\w$-])([A-Za-z_]\w*)(?:\[[^\]]*\])?(\+?)=/g)) {
    const known = values.get(match[1]!) ?? new Set();
    values.set(match[1]!, known);
    const from = match.index + match[0].length;
    // Added to, a list, in escapes, or an assignment that stands in quotes itself (`export "F=x"`). What a command gives (`F=$(...)`)
    // names no file on the line, and is not followed: refusing it would refuse every `T=$(mktemp); cat $T`.
    if (match[2] === "+" || /^(?:\(|[^\s;|&()<>]*\$['"])/.test(line.slice(from)) || /["']/.test(line[match.index - 1] ?? "")) known.add(UNKNOWN);
    // And up to the next quote, for one inside quotes that began earlier (`eval "true; F=x; cat $F"`).
    else known.add(wordAt(line, from)).add(/^[^\s;|&()<>'"]*/.exec(line.slice(from))![0]);
  }
  return values;
}

/** The one word that begins here, without its quotes. */
function wordAt(line: string, from: number): string {
  let word = "";
  for (let i = from; i < line.length && !/[\s;|&()<>]/.test(line[i]!); i++) {
    const c = line[i]!;
    if (c === "'" || c === '"') {
      word = ended(word, line[i + 1]);
      for (i++; i < line.length && line[i] !== c; i++) word += c === '"' && line[i] === "\\" ? (line[++i] ?? "") : line[i];
      word = ended(word, line[i + 1]);
    } else if (c === "\\") word = ended(word, line[i + 1]) + (line[++i] ?? "");
    else word += c;
  }
  return word;
}

/** More ways than this to write out a word's variables are not followed. */
const SPELLINGS = 64;

/** More variables within variables than this are not followed. */
const NESTED = 12;

/** A word with each variable of the line written out; null when there are too many ways to, one names itself, or its value is not worked out. */
function spellings(word: string, values: Map<string, Set<string | null>>): string[] | null {
  let found = [word];
  for (let depth = 0; ; depth += 1) {
    // Any other form in braces than the bare name changes the value, or does not end where it seems to.
    if (found.some((one) => /\$\{(?!\w+\})/.test(one))) return null;
    const next = new Set<string>();
    let changed = false;
    for (const one of found) {
      const used = [...one.matchAll(/\$(?:\{(\w+)\}|([A-Za-z_]\w*))/g)].find((match) => values.has(match[1] ?? match[2]!));
      if (!used) {
        next.add(one);
        continue;
      }
      changed = true;
      for (const value of values.get(used[1] ?? used[2]!)!) {
        if (value === UNKNOWN) return null;
        next.add(one.replace(used[0], () => value));
      }
    }
    if (!changed) return found;
    if (depth >= NESTED || next.size > SPELLINGS) return null;
    found = [...next];
  }
}

/** More folders than this a line could be in are not followed. */
const FOLDERS = 64;

/**
 * The files a line names to read and to write, as absolute paths where the line spells them out. Whether a `cd` took, and how far
 * it reaches, is not known, so every file counts in every folder the line could be in, and a folder gone to counts as read. Null when
 * the line or those folders are too much to follow.
 */
export function filesIn(line: string, cwd: string): { read: string[]; write: string[] } | null {
  const read = new Set<string>();
  const write = new Set<string>();
  const folders = new Set([cwd]);
  const paths = (file: string) => [...folders].map((folder) => path.posix.resolve(folder, home(file)));
  const values = valuesIn(line);
  let tooMany = false;
  const spelled = (word: string): string[] => {
    const all = spellings(word, values);
    if (all === null) tooMany = true;
    return all ?? [];
  };
  const note = (into: Set<string>, files: string[]) => {
    for (const file of files.flatMap(spelled)) into.add(file);
  };
  /** What git shows from folders its own options name, which are worked out once every folder of the line is known. */
  const elsewhere: NonNullable<ReturnType<typeof gitFolders>>[] = [];
  const whole = walk(line, (_, { from, to }, runs) => {
    note(read, from);
    note(write, to);
    for (const run of runs) {
      const name = path.posix.basename(run[0] ?? "");
      const args = operands(run.slice(1));
      if (name === "cd" || name === "pushd") {
        for (const folder of spelled(args[0] ?? "~").flatMap(paths)) folders.add(folder);
        if (args[0] !== undefined) note(read, [args[0]]);
      }
      if (name === "git" && args.some((word) => GIT_SHOW.has(word))) {
        const inside = gitFolders(run);
        // Paths after `-C` or `--work-tree` are in that folder, for this command alone.
        if (inside === undefined) note(read, args);
        else elsewhere.push(inside);
      }
      // The file it is given is read, whatever the options. Unless they say to read it out, another comes beside it, and it goes
      // unless they say to keep it.
      if (REPACK.has(name)) {
        note(read, args);
        const does = repack(name, run.slice(1));
        if (does === undefined) return false;
        // Named without its ending, an unpacker takes the packed file of that name, and writes the one named.
        if (does.unpacks) note(read, args.map((file) => (unpacked(file) === file ? `${file}${packSuffix(name)}` : file)));
        if (!does.readsOut) {
          if (!does.keeps) note(write, args);
          note(write, args.map((file) => (does.unpacks ? unpacked(file) : `${file}${packSuffix(name)}`)));
        }
      }
      if (folders.size > FOLDERS) return false;
      if (SHOW.has(name)) note(read, args);
      if (WRITE.has(name) || (name === "sed" && run.some((word) => /^(-[a-zA-Z]*i|--in-place)/.test(word)))) note(write, args);
    }
    return true;
  });
  for (const { named, rest } of elsewhere) {
    let from = [...folders];
    const under = (folder: string) => spelled(folder).flatMap((to) => from.map((one) => path.posix.resolve(one, home(to))));
    for (const { moves, folder } of named) {
      if (moves) from = under(folder);
      if (from.length > FOLDERS) return null;
    }
    // A work tree is taken from where every `-C` has led, wherever it stands among them. It is where git's paths may be; where git
    // stands stays a place they may be in too.
    const at = [...new Set([...from, ...named.filter(({ moves }) => !moves).flatMap(({ folder }) => under(folder))])];
    if (at.length > FOLDERS) return null;
    for (const file of rest.flatMap(spelled)) for (const folder of at) read.add(path.posix.resolve(folder, home(file)));
  }
  if (!whole || tooMany) return null;
  return { read: [...read].flatMap(paths), write: [...write].flatMap(paths) };
}
