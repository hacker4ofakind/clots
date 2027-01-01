// The file work of a Clot's sessions on the engine, done here in the Clot's own container as its own user. One process for each Clot:
// it reads one JSON request on each line ({ id, op, input, cwd, … }) and answers each on a line ({ id, result } or { id, error }).
// What it answers has the forms OpenCode 2.7.0's own tools promise the model (packages/core/src/tool/plugin of its source): the
// logic of read, edit, patch, glob and grep is theirs. What may be done was decided before a request gets here.
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { randomBytes } from "node:crypto";
import dns from "node:dns";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const HOME = process.env.CLOT_HOME ?? "/home/clot";
const MAX_LINES = 2_000;
const MAX_BYTES = 50 * 1024;
const MAX_MEDIA = 20 * 1024 * 1024;
const EXCERPT = 2_000;
const SEARCH_LIMIT = 100;
const SEARCH_MS = 30_000;
const crlf = "\r\n";

class Refusal extends Error {}
const fail = (message) => {
  throw new Refusal(message);
};
const at = (file, cwd) => path.resolve(cwd, file.replace(/^~(?=\/|$)/, HOME));
const missing = (error) => error?.code === "ENOENT" || error?.code === "ENOTDIR";

// ---- One writer at a time for each real file, whichever session asks.

const locks = new Map();
async function realOf(file) {
  try {
    return await fs.realpath(file);
  } catch {
    // Not there yet: its folder says where it will be.
    const parent = path.dirname(file);
    return parent === file ? file : path.join(await realOf(parent), path.basename(file));
  }
}
async function locked(files, work) {
  const keys = [...new Set(await Promise.all(files.map(realOf)))].sort();
  const before = Promise.all(keys.map((key) => locks.get(key)));
  let free;
  const mine = new Promise((resolve) => (free = resolve));
  for (const key of keys) locks.set(key, mine);
  await before;
  try {
    return await work();
  } finally {
    free();
    for (const key of keys) if (locks.get(key) === mine) locks.delete(key);
  }
}

// ---- Text files.

const splitBom = (text) => {
  const stripped = text.replace(/^\uFEFF+/, "");
  return { bom: stripped.length !== text.length, text: stripped };
};
const joinBom = (text, bom) => (bom ? "\uFEFF" : "") + splitBom(text).text;

/** The file's text and byte-order mark. Bytes that are no UTF-8 would not survive an edit, so such a file is refused. */
async function readText(file) {
  const bytes = await fs.readFile(file);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    fail("the file is not valid UTF-8 text");
  }
  return splitBom(text);
}

/** Puts a file in place whole: a reader never sees half of it. A link stays a link, and the mode stays what it was. */
async function put(file, content, judged) {
  const real = judged ?? (await realOf(file));
  const folder = path.dirname(real);
  await fs.mkdir(folder, { recursive: true });
  // From here on by the open folder: a link put in the path's way meanwhile leads nowhere else.
  const handle = await fs.open(folder, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    const here = `/proc/self/fd/${handle.fd}`;
    if ((await fs.readlink(here)) !== folder) fail(`Refused: ${file} leads somewhere else than when it was checked. Try again.`);
    await putIn(here, path.basename(real), file, content);
  } finally {
    await handle.close();
  }
}

async function putIn(here, name, file, content) {
  const real = path.join(here, name);
  const old = await fs.lstat(real).catch(() => undefined);
  if (old?.isSymbolicLink()) fail(`Refused: ${file} leads somewhere else than when it was checked. Try again.`);
  if (old && !old.isFile()) fail(old.isDirectory() ? `Path is a directory, not a file: ${file}` : `Path is not a file: ${file}`);
  const temporary = path.join(here, `.${name.slice(0, 100)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await fs.writeFile(temporary, content, { flag: "wx" });
    if (old) await fs.chmod(temporary, old.mode & 0o7777);
    await fs.rename(temporary, real);
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
}

// ---- read

const MEDIA = [
  ["image/png", (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  ["image/jpeg", (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ["image/gif", (b) => /^GIF8[79]a/.test(b.toString("latin1", 0, 6))],
  ["image/webp", (b) => b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP"],
  ["application/pdf", (b) => b.toString("latin1", 0, 5) === "%PDF-"],
];
const size = (bytes) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`);

/**
 * What the lock judged was the file a path led to then. A link changed since leads to another, which nobody judged: `real` holds each
 * path of the call with where it led.
 */
async function sameAsJudged(real = []) {
  for (const [file, was] of real) if ((await realOf(file)) !== was) fail(`Refused: ${file} leads somewhere else than when it was checked. Try again.`);
}

/** Where the lock saw a path lead. */
const judgedOf = (real, file) => real?.find(([one]) => one === file)?.[1];

async function read({ path: named, offset, limit }, { cwd, real }) {
  const file = at(named, cwd);
  let stat;
  try {
    stat = await fs.stat(file);
  } catch (error) {
    if (!missing(error)) throw error;
    return notFound(named, file);
  }
  if (stat.isDirectory()) {
    const folder = await fs.open(file, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      const here = `/proc/self/fd/${folder.fd}`;
      if (real?.[0] && (await fs.readlink(here)) !== real[0][1]) fail(`Refused: ${named} leads somewhere else than when it was checked. Try again.`);
      return await list(named, here, offset, limit);
    } finally {
      await folder.close();
    }
  }
  if (!stat.isFile()) fail(`Path is not a file or directory: ${named}`);
  const handle = await fs.open(file);
  try {
    // By the file that is open, which nothing can change any more.
    const judged = real?.[0]?.[1];
    if (judged !== undefined && (await fs.readlink(`/proc/self/fd/${handle.fd}`)) !== judged) fail(`Refused: ${named} leads somewhere else than when it was checked. Try again.`);
    const head = Buffer.alloc(Math.min(stat.size, 16));
    await handle.read(head, 0, head.length, 0);
    const mime = MEDIA.find(([, is]) => is(head))?.[0];
    if (mime) {
      if (stat.size > MAX_MEDIA) fail(`Media exceeds ${MAX_MEDIA} byte ingestion limit: ${named}`);
      const data = (await handle.readFile()).toString("base64");
      const uri = pathToFileURL(file).href;
      return {
        output: { type: "media", mime, name: path.basename(file), uri },
        content: [
          { type: "text", text: `${mime === "application/pdf" ? "PDF" : "Image"} read successfully: ${named} [${mime}]` },
          { type: "file", uri: `data:${mime};base64,${data}`, mime, name: named },
        ],
        metadata: { truncated: false },
      };
    }
    return await page(named, handle, offset, limit);
  } finally {
    await handle.close();
  }
}

/** Reads a file by its lines, keeping only the page asked for, so that a large one costs no memory. */
async function page(named, handle, offset, limit) {
  const wanted = offset || 1;
  const most = Math.min(limit || MAX_LINES, MAX_LINES);
  // A page from the end keeps the last lines as they pass.
  const tail = (count) => ({ count, lines: [] });
  const last = tail(wanted < 0 ? -wanted : Math.min(limit || 100, 100));
  const lines = [];
  let bytes = 0;
  let number = 0;
  let next;
  let oversized;
  let binary = false;
  let current = [];
  let length = 0;
  const line = (chunk) => {
    number += 1;
    const total = length + chunk.length;
    let text;
    if (total > MAX_BYTES) text = { excerpt: Buffer.concat([...current, chunk]).subarray(0, 4 * (EXCERPT + 1)).toString("utf8").slice(0, EXCERPT), bytes: total };
    else {
      text = Buffer.concat([...current, chunk]).toString("utf8");
      if (number === 1) text = text.replace(/^\uFEFF/, "");
      if (text.endsWith("\r")) text = text.slice(0, -1);
    }
    current = [];
    length = 0;
    if (wanted < 0 || number < wanted) {
      last.lines.push([number, text]);
      if (last.lines.length > last.count) last.lines.shift();
      return true;
    }
    if (typeof text !== "string") {
      if (lines.length > 0) next = number;
      else oversized = { line: number, ...text };
      return false;
    }
    const cost = Buffer.byteLength(text) + (lines.length > 0 ? 1 : 0);
    if (lines.length >= most || (lines.length > 0 && bytes + cost > MAX_BYTES)) {
      next = number;
      return false;
    }
    lines.push(text);
    bytes += cost;
    return true;
  };
  const buffer = Buffer.alloc(256 * 1024);
  let position = 0;
  let more = true;
  let ended = false;
  while (more) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) {
      ended = true;
      break;
    }
    const chunk = buffer.subarray(0, bytesRead);
    position += bytesRead;
    if (chunk.includes(0)) binary = true;
    if (binary) break;
    let from = 0;
    for (let to; more && (to = chunk.indexOf(10, from)) >= 0; from = to + 1) more = line(chunk.subarray(from, to));
    if (more && from < chunk.length) {
      length += chunk.length - from;
      // Of a line too long to show, only its beginning is kept.
      if (length - (chunk.length - from) <= MAX_BYTES) current.push(Buffer.from(chunk.subarray(from)));
    }
  }
  if (binary) fail(`Cannot read binary file: ${named}`);
  if (ended && length > 0) {
    const kept = Buffer.concat(current);
    current = [];
    const extra = length - kept.length;
    length = extra;
    line(kept);
  }
  let start = wanted;
  let shown = lines;
  let pastEnd = false;
  if (oversized && next === undefined && !ended) next = oversized.line + 1;
  if (wanted < 0 || (number < wanted && !oversized)) {
    pastEnd = wanted > 0 && number > 0;
    let kept = last.lines;
    if (wanted < 0) {
      const cut = kept.slice(0, most);
      if (cut.length < kept.length) next = kept[cut.length][0];
      kept = cut;
    }
    kept = kept.map(([n, text]) => [n, typeof text === "string" ? text : `[line ${n} is ${size(text.bytes)}, more than one read returns, so it isn't shown]`]);
    let total = kept.reduce((sum, [, text]) => sum + Buffer.byteLength(text) + 1, 0);
    while (total > MAX_BYTES && kept.length > 1) {
      if (wanted > 0) total -= Buffer.byteLength(kept.shift()[1]) + 1;
      else {
        const [n, text] = kept.pop();
        total -= Buffer.byteLength(text) + 1;
        next = n;
      }
    }
    start = kept[0]?.[0] ?? 1;
    shown = kept.map(([, text]) => text);
  }
  const past = pastEnd ? ` (offset ${offset} is past the end; the file has ${number} ${number === 1 ? "line" : "lines"})` : "";
  const content = oversized
    ? [`Read file ${named}, line ${oversized.line}${past}`, `${oversized.line}: [line ${oversized.line} is ${size(oversized.bytes)}; only its first ${EXCERPT.toLocaleString("en-US")} characters are shown below]`, oversized.excerpt]
    : [(shown.length === 0 ? `Read file ${named}, 0 lines` : `Read file ${named}, lines ${start}-${start + shown.length - 1}`) + past, ...shown.map((text, index) => `${start + index}: ${text}`)];
  if (next !== undefined) content.push(`[Output truncated. Continue reading with offset: ${next}]`);
  return {
    output: { type: "text", offset: Math.max(1, oversized?.line ?? start), content: shown.join("\n"), ...(next === undefined ? {} : { next }) },
    content: content.join("\n"),
    metadata: { truncated: next !== undefined || oversized !== undefined },
  };
}

async function list(named, folder, offset, limit) {
  if (offset < 0) fail(`A negative offset only works for files, and ${named} is a directory`);
  const from = offset || 1;
  const most = Math.min(limit || MAX_LINES, MAX_LINES);
  const entries = await Promise.all(
    (await fs.readdir(folder, { withFileTypes: true })).map(async (entry) => {
      const kind = entry.isSymbolicLink() ? await fs.stat(path.join(folder, entry.name)).catch(() => entry) : entry;
      return { name: entry.name, folder: kind.isDirectory(), known: kind.isDirectory() || kind.isFile() || entry.isSymbolicLink() };
    }),
  );
  const visible = entries
    .filter((entry) => entry.known)
    .map((entry) => ({ ...entry, name: entry.name + (entry.folder ? "/" : "") }))
    .sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name));
  const names = visible.slice(from - 1, from - 1 + most).map((entry) => entry.name);
  const next = from - 1 + names.length < visible.length ? from + names.length : undefined;
  const content = [names.length === 0 ? `Read directory ${named}, 0 entries` : `Read directory ${named}, entries ${from}-${from + names.length - 1}`, ...names];
  if (next !== undefined) content.push(`[Output truncated. Continue reading with offset: ${next}]`);
  return { output: { type: "directory", entries: names, ...(next === undefined ? {} : { next }) }, content: content.join("\n"), metadata: { truncated: next !== undefined } };
}

/** Says what is near: the names in its folder that are like it, or the first folder that is missing. */
async function notFound(named, file) {
  const wanted = path.basename(file).toLowerCase();
  const stem = (name) => name.slice(0, name.length - path.extname(name).length) || name;
  const like = (names, name) =>
    names
      .filter((entry) => {
        const [a, b] = [entry.toLowerCase(), name];
        return a === b || stem(a) === stem(b) || (Math.min(a.length, b.length) >= 3 && (a.includes(stem(b)) || b.includes(stem(a))));
      })
      .slice(0, 3);
  const suggest = (found) => (found.length === 0 ? "" : `\n\nDid you mean one of these?\n${found.join("\n")}`);
  const folder = path.dirname(file);
  const names = await fs.readdir(folder).catch(() => undefined);
  if (names) return fail(`File not found: ${named}${suggest(like(names, wanted).map((name) => path.join(path.dirname(named), name)))}`);
  let child = folder;
  for (let parent = path.dirname(child); parent !== child; child = parent, parent = path.dirname(parent)) {
    const found = await fs.readdir(parent).catch(() => undefined);
    if (found) return fail(`File not found: ${named}\n\nThe folder ${child} does not exist. The nearest folder that does is ${parent}.${suggest(like(found, path.basename(child).toLowerCase()).map((name) => path.join(parent, name)))}`);
  }
  return fail(`File not found: ${named}`);
}

// ---- edit

const plain = (value) =>
  value
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‐‑‒–—―−]/g, "-")
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");

function occurrences(content, search) {
  const found = [];
  for (let from = 0; (from = content.indexOf(search, from)) !== -1; from += search.length) found.push({ start: from, end: from + search.length });
  return found;
}

/** Matches whole lines while ignoring what trails on each. */
function lineOccurrences(content, search) {
  const trailing = search.endsWith("\n");
  const expected = search.split("\n");
  if (trailing) expected.pop();
  const lines = [...content.matchAll(/[^\n]*(?:\n|$)/g)].flatMap((match) => {
    if (match[0] === "") return [];
    const newline = match[0].endsWith("\n");
    const text = newline ? match[0].slice(0, -1) : match[0];
    return [{ start: match.index, end: match.index + match[0].length, text, contentEnd: match.index + text.length - (text.endsWith("\r") ? 1 : 0), newline }];
  });
  const found = [];
  lines.forEach((line, index) => {
    const actual = lines.slice(index, index + expected.length);
    if (actual.length !== expected.length || !actual.every((item, i) => plain(item.text.trimEnd()) === plain(expected[i].trimEnd()))) return;
    const last = actual.at(-1);
    if (trailing && !last.newline) return;
    const match = { start: line.start, end: trailing ? last.end : last.contentEnd };
    if (!found.some((other) => other.end > match.start && other.start < match.end)) found.push(match);
  });
  return found;
}

function lineEnding(text, fallback) {
  const both = text.split(crlf).length - 1;
  const bare = text.split("\n").length - 1 - both;
  return both === bare ? fallback : both > bare ? crlf : "\n";
}

/** For each line of `after`, the line of `before` it keeps (longest common subsequence) or stands in for. */
function align(before, after) {
  const width = after.length + 1;
  const table = new Uint32Array((before.length + 1) * width);
  for (let i = before.length - 1; i >= 0; i--)
    for (let j = after.length - 1; j >= 0; j--) table[i * width + j] = before[i] === after[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
  const result = [];
  let gap = { before: [], after: [] };
  const flush = () => {
    gap.after.forEach((j, k) => (result[j] = gap.before[k]));
    gap = { before: [], after: [] };
  };
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      flush();
      result[j++] = i++;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) gap.before.push(i++);
    else gap.after.push(j++);
  }
  while (i < before.length) gap.before.push(i++);
  while (j < after.length) gap.after.push(j++);
  flush();
  return result;
}

/** Gives the replacement's lines the endings of the lines they keep or replace, so that a mixed file changes only where it was edited. */
function withEndings(region, replacement, fallback) {
  if (!replacement.includes("\n")) return replacement;
  if (!region.includes("\n")) return replacement.replaceAll("\n", fallback);
  const endings = [...region.matchAll(/\r?\n/g)].map((match) => match[0]);
  if (endings.every((ending) => ending === fallback)) return replacement.replaceAll("\n", fallback);
  const key = (line) => plain(line.trimEnd());
  const after = replacement.split("\n");
  const source = align(region.split(/\r?\n/).map(key), after.map(key));
  return after.map((line, index) => (index === after.length - 1 ? line : line + (endings[source[index]] ?? fallback))).join("");
}

/** Finds the text in the file as `read` shows it, with LF endings, and gives the places in the file as it is. */
function matchView(source, oldString, newString) {
  const view = source.replaceAll(crlf, "\n");
  const search = oldString.replaceAll(crlf, "\n");
  const replacement = newString.replaceAll(crlf, "\n");
  let found = occurrences(view, search);
  if (found.length === 0) found = occurrences(plain(view), plain(search));
  if (found.length === 0) found = lineOccurrences(view, search);
  if (!source.includes("\r")) return { matches: found, replace: () => replacement };
  const removed = [...source.matchAll(/\r\n/g)].map((match, index) => match.index - index);
  const before = (offset) => {
    let low = 0;
    let high = removed.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (removed[middle] < offset) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  const whole = lineEnding(source, "\n");
  return {
    matches: found.map(({ start, end }) => ({ start: start + before(start), end: end + before(end) })),
    replace: ({ start, end }) => {
      const region = source.slice(start, end);
      return withEndings(region, replacement, lineEnding(region, whole));
    },
  };
}

/** What helps after a miss: that the edit may be made already, or the lines nearest to what was looked for. */
function missHint(source, oldString, newString) {
  const view = source.replaceAll(crlf, "\n");
  const replacement = newString.replaceAll(crlf, "\n");
  if (replacement.trim().length >= 20 && plain(view).includes(plain(replacement))) return "newString is already in the file, so this edit may already be applied.";
  const key = (line) => plain(line).replace(/\s+/g, " ").trim();
  const distinct = (value) => /[\p{L}\p{N}]/u.test(value);
  const lines = view.split("\n");
  const search = oldString.replaceAll(crlf, "\n").split("\n");
  const positions = new Map();
  lines.forEach((line, index) => distinct(key(line)) && positions.set(key(line), [...(positions.get(key(line)) ?? []), index]));
  const votes = new Map();
  let wanted = 0;
  search.forEach((line, offset) => {
    if (!distinct(key(line))) return;
    wanted += 1;
    for (const index of positions.get(key(line)) ?? []) votes.set(index - offset, (votes.get(index - offset) ?? 0) + 1);
  });
  const [start, count] = [...votes].reduce((best, vote) => (vote[1] > best[1] ? vote : best), [0, 0]);
  if (count === 0 || count * 2 < wanted) return undefined;
  const matched = search.flatMap((line, offset) => (key(line) !== "" && lines[start + offset] !== undefined && key(lines[start + offset]) === key(line) ? [start + offset] : []));
  const from = matched[0];
  const cut = (line) => (line.length > 200 ? `${line.slice(0, 200)}…` : line);
  return ["The closest lines in the file:", ...lines.slice(from, Math.min(matched.at(-1) + 1, from + 12)).map((line, index) => `${from + index + 1}: ${cut(line)}`)].join("\n");
}

async function edit({ path: named, oldString, newString, replaceAll }, { cwd, real }) {
  if (oldString === newString) fail("No changes to apply: oldString and newString are identical.");
  if (oldString === "") fail("oldString must not be empty. Use write to create or overwrite a file.");
  const file = at(named, cwd);
  return locked([file], async () => {
    await sameAsJudged(real);
    let original;
    try {
      original = await readText(file);
    } catch (error) {
      if (missing(error)) fail(`File not found: ${named}`);
      if (error.code === "EISDIR") fail(`Path is a directory, not a file: ${named}`);
      fail(`Unable to edit ${named}: ${error.message}`);
    }
    const source = original.text;
    // Strings that differ only in \r ask for other line endings, so they go by the exact bytes.
    const endingsOnly = oldString.replaceAll("\r", "") === newString.replaceAll("\r", "");
    const { matches, replace } = endingsOnly ? { matches: occurrences(source, oldString), replace: () => newString } : matchView(source, oldString, newString);
    if (matches.length === 0) {
      const hint = missHint(source, oldString, newString);
      fail(`Could not find oldString in ${named}. It must match exactly, including whitespace and indentation.${hint ? `\n\n${hint}` : ""}`);
    }
    if (matches.length > 1 && replaceAll !== true) fail(`Found ${matches.length} matches for oldString, but expected exactly one. Add more surrounding context to make oldString unique, or set replaceAll to true to replace every occurrence.`);
    let result = "";
    let from = 0;
    for (const match of matches) {
      result += source.slice(from, match.start) + replace(match);
      from = match.end;
    }
    result += source.slice(from);
    if (result === source) fail(endingsOnly ? `No changes to apply: ${named} already has those line endings.` : `No changes to apply: the edit leaves ${named} unchanged. Line endings follow the file; to change them, write \\r explicitly in oldString or newString.`);
    await put(file, joinBom(result, original.bom), judgedOf(real, file));
    const text = `Edited ${file} (${matches.length} replacement${matches.length === 1 ? "" : "s"})`;
    return { output: text, content: text };
  });
}

async function write({ path: named, content }, { cwd, real }) {
  const file = at(named, cwd);
  return locked([file], async () => {
    await sameAsJudged(real);
    const before = await fs.readFile(file).catch((error) => (missing(error) ? undefined : error.code === "EISDIR" ? fail(`Path is a directory, not a file: ${named}`) : fail(`Unable to write ${named}: ${error.message}`)));
    const bom = before !== undefined && before.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
    await put(file, bom ? joinBom(content, true) : content, judgedOf(real, file));
    const text = `${before === undefined ? "Created" : "Wrote"} file successfully: ${file}`;
    return { output: text, content: text };
  });
}

// ---- patch: the daemon read it (src/engine/patch.ts), and judged the files it names.

const compares = [(a, b) => a === b, (a, b) => a.trimEnd() === b.trimEnd(), (a, b) => a.trim() === b.trim(), (a, b) => plain(a.trim().normalize("NFC")) === plain(b.trim().normalize("NFC"))];

function seek(lines, pattern, start, eof) {
  if (pattern.length === 0) return -1;
  const last = lines.length - pattern.length;
  const first = eof ? last : start;
  if (first < start) return -1;
  for (const same of compares) for (let offset = first; offset <= last; offset++) if (pattern.every((line, index) => same(lines[offset + index], line))) return offset;
  return -1;
}

function derive(named, chunks, original) {
  const { bom, text } = splitBom(original);
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  // A file with CRLF endings keeps them on the lines it gains.
  const ending = lineEnding(text, "\n") === crlf ? "\r" : "";
  const changes = [];
  let index = 0;
  for (const chunk of chunks) {
    if (chunk.changeContext) {
      const context = seek(lines, [chunk.changeContext], index);
      if (context === -1) fail(`patch verification failed: Failed to find context '${chunk.changeContext}' in ${named}`);
      index = context + 1;
    }
    let { oldLines, newLines } = chunk;
    if (oldLines.length === 0) {
      changes.push([lines.length, 0, newLines.map((line) => line + ending)]);
      continue;
    }
    let found = seek(lines, oldLines, index, chunk.endOfFile);
    if (found === -1 && oldLines.at(-1) === "") {
      oldLines = oldLines.slice(0, -1);
      if (newLines.at(-1) === "") newLines = newLines.slice(0, -1);
      found = seek(lines, oldLines, index, chunk.endOfFile);
    }
    if (found === -1) fail(`patch verification failed: Failed to find expected lines in ${named}:\n${chunk.oldLines.join("\n")}`);
    // Lines the patch only shows as context stay as the file has them.
    const kept = align(oldLines, newLines);
    changes.push([found, oldLines.length, newLines.map((line, i) => (kept[i] !== undefined && oldLines[kept[i]] === line ? lines[found + kept[i]] : line + ending))]);
    index = found + oldLines.length;
  }
  for (const [start, remove, insert] of changes.sort((a, b) => a[0] - b[0]).reverse()) lines.splice(start, remove, ...insert);
  return joinBom([...lines, ""].join("\n"), bom);
}

async function patch({ hunks }, { cwd, real }) {
  const files = hunks.flatMap((hunk) => [at(hunk.path, cwd), ...(hunk.movePath ? [at(hunk.movePath, cwd)] : [])]);
  return locked(files, async () => {
    await sameAsJudged(real);
    // Everything is worked out before anything is written. `pending` is what the hunks so far would leave of each file.
    const pending = new Map();
    const current = async (file, doing) => {
      if (pending.has(file)) return pending.get(file) ?? fail(`patch verification failed: Failed to ${doing} ${file}: file does not exist`);
      try {
        const { text, bom } = await readText(file);
        return joinBom(text, bom);
      } catch (error) {
        return fail(`patch verification failed: Failed to ${doing} ${file}: ${missing(error) ? "file does not exist" : error.code === "EISDIR" ? "path is a directory" : error.message}`);
      }
    };
    const steps = [];
    for (const hunk of hunks) {
      const file = at(hunk.path, cwd);
      if (hunk.type === "add") {
        const existed = pending.has(file) ? pending.get(file) !== null : await fs.stat(file).then((s) => (s.isFile() ? true : fail(`patch verification failed: Failed to read ${file}: path is a directory`)), (error) => (missing(error) ? false : Promise.reject(error)));
        steps.push({ mark: existed ? "M" : "A", file, content: hunk.contents });
        pending.set(file, hunk.contents);
      } else if (hunk.type === "delete") {
        await current(file, "delete");
        steps.push({ mark: "D", file, remove: file });
        pending.set(file, null);
      } else {
        const content = derive(hunk.path, hunk.chunks, await current(file, "read file to update"));
        const moved = hunk.movePath ? at(hunk.movePath, cwd) : undefined;
        const target = moved ?? file;
        steps.push({ mark: "M", file: target, content, ...(target === file ? {} : { remove: file }) });
        if (target !== file) pending.set(file, null);
        pending.set(target, content);
      }
    }
    // Two names of one file would each be written from what it was before: the second would undo the first.
    const named = new Map();
    for (const hunk of hunks) {
      const file = at(hunk.path, cwd);
      const real = await realOf(file);
      if (named.has(real) && named.get(real) !== file) return fail(`patch verification failed: ${named.get(real)} and ${file} are the same file`);
      named.set(real, file);
    }
    const done = [];
    for (const step of steps) {
      try {
        // What moves keeps its mode: a script stays one that runs.
        const mode = step.content !== undefined && step.remove ? (await fs.stat(step.remove).catch(() => undefined))?.mode : undefined;
        if (step.content !== undefined) await put(step.file, step.content, judgedOf(real, step.file));
        if (mode !== undefined) await fs.chmod(step.file, mode & 0o7777);
        // A move onto the same file by another name (a link) must not remove what was just written.
        if (step.remove && !(step.content !== undefined && (await realOf(step.remove)) === (await realOf(step.file)))) await fs.rm(step.remove);
      } catch (error) {
        fail(`Failed to ${step.content === undefined ? "delete" : "write"} ${step.file}: ${error.message}${done.length ? `. Completed before failure: ${done.join(", ")}` : ""}`);
      }
      done.push(step.file);
    }
    return { output: {}, content: ["Success. Updated the following files:", ...steps.map((step) => `${step.mark} ${step.file}`)].join("\n") };
  });
}

// ---- glob and grep

/** An anchored pattern, as ripgrep has it: "./x" would match nothing. */
const relativeGlob = (pattern) => {
  const negated = pattern.startsWith("!") ? "!" : "";
  const body = pattern.slice(negated.length);
  const stripped = body.replace(/^(?:\.\/+)+/u, "");
  return stripped === body || stripped.trim() === "" ? pattern : `${negated}/${stripped}`;
};

/** Runs ripgrep and hands its lines to `take`, which says whether to go on. */
function ripgrep(args, cwd, take) {
  return new Promise((resolve, reject) => {
    const child = spawn("rg", ["--no-config", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let errors = "";
    let enough = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Refusal(`Search timed out after ${SEARCH_MS / 1000} seconds. Consider using a more specific path or pattern.`));
    }, SEARCH_MS);
    child.stderr.on("data", (data) => (errors = (errors + data).slice(0, 8192)));
    const lines = readline.createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (enough || line === "" || take(line)) return;
      enough = true;
      child.kill("SIGKILL");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    Promise.all([new Promise((done) => lines.on("close", done)), new Promise((done) => child.on("close", done))]).then(([, code]) => {
      clearTimeout(timer);
      if (enough) return resolve();
      const glob = /^(?:rg: )?error parsing glob /.exec(errors);
      if (code === 2 && glob) return reject(new Refusal(`Invalid glob in pattern ${errors.slice(glob[0].length).trimEnd()}`));
      if (code === 2 && /regex parse error|error parsing regex|is not allowed in a regex|exceeds size limit/.test(errors)) return reject(new Refusal(`Invalid regex pattern: ${errors.trim()}`));
      if (code > 2) return reject(new Refusal(errors.trim() || `ripgrep failed with code ${code}`));
      resolve();
    });
  });
}

async function searchRoot(named, cwd, folderOnly) {
  const root = at(named ?? ".", cwd);
  const stat = await fs.stat(root).catch(() => fail(`Search path does not exist: ${named ?? "."}`));
  if (folderOnly && !stat.isDirectory()) fail(`Search path is not a directory: ${named ?? "."}`);
  return { root: stat.isDirectory() ? root : path.dirname(root), file: stat.isDirectory() ? undefined : path.basename(root) };
}

const cutNotice = (shown) => `(Results are truncated: showing first ${shown} results. Consider using a more specific path or pattern.)`;
/** Files a permission rule keeps from this session are left out, as if they were not there. */
const hiddenBy = (patterns = []) => {
  const all = patterns.map((source) => new RegExp(source));
  return (file) => all.some((pattern) => pattern.test(file));
};

async function glob({ pattern, path: named, hidden, limit = SEARCH_LIMIT }, { cwd, hide, real: judged }) {
  await sameAsJudged(judged);
  const { root } = await searchRoot(named, cwd, true);
  const real = await fs.realpath(root);
  const secret = hiddenBy(hide);
  const found = [];
  await ripgrep(["--files", ...(hidden ? ["--hidden"] : []), `--glob=${relativeGlob(pattern)}`, ...(hidden ? [] : ["--glob=!**/.*"]), "--glob=!**/.git/**", "."], real, (line) => {
    const file = path.resolve(root, line);
    // A rule names the file by where it is, however the search got there.
    if (!secret(file) && !secret(path.resolve(real, line))) found.push(file);
    return found.length <= limit;
  });
  const truncated = found.length > limit;
  const files = found.slice(0, limit);
  return {
    output: files.map((file) => ({ path: path.relative(cwd, file), type: "file" })),
    content: [...(files.length === 0 ? ["No files found"] : files), ...(truncated ? ["", cutNotice(files.length)] : [])].join("\n"),
    metadata: { count: files.length, truncated },
  };
}

const textOf = (data) => data.text ?? Buffer.from(data.bytes, "base64").toString("utf8");

async function grep({ pattern, path: named, include, literal, caseSensitive, limit = SEARCH_LIMIT }, { cwd, hide, real: judged }) {
  await sameAsJudged(judged);
  if (pattern === "") fail("Pattern must not be empty");
  const { root, file: only } = await searchRoot(named, cwd, false);
  const real = await fs.realpath(root);
  const onlyReal = only === undefined ? undefined : await fs.realpath(path.join(real, only));
  const secret = hiddenBy(hide);
  const found = [];
  const args = ["--json", "--hidden", "--no-messages", ...(literal ? ["--fixed-strings"] : []), ...(caseSensitive === false ? ["--ignore-case"] : []), ...(include ? [`--glob=${relativeGlob(include)}`] : []), "--glob=!**/.git/**", "--", pattern, only ?? "."];
  await ripgrep(args, real, (line) => {
    const row = JSON.parse(line);
    if (row.type !== "match") return true;
    const name = textOf(row.data.path);
    const file = path.resolve(root, name);
    if (secret(file) || secret(onlyReal ?? path.resolve(real, name))) return true;
    const whole = textOf(row.data.lines);
    const first = row.data.submatches[0]?.start ?? 0;
    const index = Buffer.from(whole).subarray(0, first).toString("utf8").length;
    const start = Math.max(0, Math.min(index - 1_000, whole.length - 2_000));
    const text = whole.length <= 2_000 ? whole : `${start > 0 ? "..." : ""}${whole.slice(start, start + 2_000)}${start + 2_000 < whole.length ? "..." : ""}`;
    const submatches = row.data.submatches.slice(0, 100).map((one) => ({ text: textOf(one.match), start: one.start, end: one.end }));
    found.push({ file, line: row.data.line_number, offset: row.data.absolute_offset, text, long: whole.length > 2_000, submatches });
    return found.length <= limit;
  });
  const matches = found.slice(0, limit);
  const lines = [matches.length === 0 ? "No matches found" : `Found ${matches.length} matches`];
  let bytes = Buffer.byteLength(lines[0]);
  let current;
  let shown = 0;
  for (const match of matches) {
    const count = match.submatches.length;
    const note = match.long && count > 1 ? ` (${count < 100 ? count : `${count}+`} matches, showing the first)` : "";
    const next = [...(current === match.file ? [] : [...(current === undefined ? [] : [""]), `${match.file}:`]), `  Line ${match.line}${note}: ${match.text}`];
    const cost = next.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
    if (bytes + cost > MAX_BYTES - 200) break;
    bytes += cost;
    lines.push(...next);
    current = match.file;
    shown += 1;
  }
  const truncated = found.length > limit || shown < matches.length;
  if (truncated) lines.push("", cutNotice(shown));
  return {
    output: matches.map(({ file, line, offset, text, submatches }) => ({ entry: { path: path.relative(cwd, file), type: "file" }, line, offset, text, submatches })),
    content: lines.join("\n"),
    metadata: { matches: matches.length, truncated },
  };
}

// ---- webfetch: the public web only, whatever a name or a redirect says.

const FETCH_BYTES = 10 * 1024 * 1024;
const FETCH_MS = 60_000;
const FETCH_CHARS = 100_000;
const inner = new net.BlockList();
for (const [address, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]]) inner.addSubnet(address, bits, "ipv4");
/** Only global unicast is let through of IPv6, without the ranges that carry an IPv4 address or lead nowhere public. */
const wide = new net.BlockList();
wide.addSubnet("2000::", 3, "ipv6");
const carried = new net.BlockList();
for (const [address, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]]) carried.addSubnet(address, bits, "ipv6");
export const isPublic = (address) => (net.isIPv4(address) ? !inner.check(address, "ipv4") : net.isIPv6(address) && wide.check(address, "ipv6") && !carried.check(address, "ipv6"));

/** Looks a name up and refuses it unless every address is public. The connection is made to what was checked here. */
function publicLookup(host, options, callback) {
  dns.lookup(host, { ...options, all: true }, (error, found) => {
    if (error) return callback(error);
    if (found.length === 0 || !found.every(({ address }) => isPublic(address))) return callback(new Refusal(`Refused: ${host} is a local or private address.`));
    if (options.all) callback(null, found);
    else callback(null, found[0].address, found[0].family);
  });
}

export function checkUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return fail(`Invalid URL: ${value}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") fail("Refused: only http and https URLs can be fetched.");
  if (url.username || url.password) fail("Refused: a URL with a sign-in in it cannot be fetched.");
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (net.isIP(host) ? !isPublic(host) : !host.includes(".") || /(^|\.)(localhost|local|internal)$/i.test(host)) fail(`Refused: ${host} is a local or private address.`);
  return url;
}

function request(url, signal) {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === "https:" ? https : http).get(url, { lookup: publicLookup, signal, agent: false, headers: { "user-agent": "Mozilla/5.0 (compatible; Clots)", accept: "text/markdown, text/html;q=0.9, */*;q=0.5", "accept-encoding": "identity" } }, (response) => {
      const chunks = [];
      let bytes = 0;
      response.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > FETCH_BYTES) req.destroy(new Refusal(`The response is larger than ${size(FETCH_BYTES)}.`));
        else chunks.push(chunk);
      });
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
      response.on("error", reject);
    });
    // A connection that is already there would skip the lookup, and an address given as a number has none.
    req.on("socket", (socket) => socket.once("connect", () => isPublic(socket.remoteAddress ?? "") || req.destroy(new Refusal(`Refused: ${url.hostname} is a local or private address.`))));
    req.on("error", reject);
  });
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", copy: "©", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”" };
const decode = (text) =>
  text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (whole, hex, number, name) => {
    const code = hex ? parseInt(hex, 16) : number ? Number(number) : undefined;
    if (code !== undefined) return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    return ENTITIES[name.toLowerCase()] ?? whole;
  });

/** A page as Markdown: enough of it to be read, with no library. */
export function toMarkdown(html, base) {
  const blocks = [];
  let text = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|template|iframe|head)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi, (_, code) => `\u0000${blocks.push(`\n\n\`\`\`\n${decode(code.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, "")).replace(/^\n|\n$/g, "")}\n\`\`\`\n\n`) - 1}\u0000`)
    .replace(/\s+/g, " ")
    .replace(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi, (_, a, b, c, label) => {
      const words = label.replace(/<[^>]*>/g, "").trim();
      const link = decode(a ?? b ?? c ?? "");
      if (words === "" || /^(#|javascript:)/i.test(link)) return words;
      try {
        return `[${words}](${new URL(link, base).href})`;
      } catch {
        return words;
      }
    })
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_, level, title) => `\n\n${"#".repeat(Number(level))} ${title.trim()}\n\n`)
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/?(?:strong|b)\b[^>]*>/gi, "**")
    .replace(/<\/?code\b[^>]*>/gi, "`")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/t[dh]\s*>/gi, " | ")
    .replace(/<\/?(?:p|div|section|article|main|header|footer|nav|ul|ol|table|tr|blockquote|form|figure|hr|dl|dt|dd)\b[^>]*>/gi, "\n\n")
    .replace(/<[^>]*>/g, "");
  text = decode(text)
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
  return text.replace(/\u0000(\d+)\u0000/g, (_, index) => blocks[Number(index)]).replace(/\n{3,}/g, "\n\n").trim();
}

async function webfetch({ url: asked }, { signal }) {
  let url = checkUrl(asked);
  const within = AbortSignal.any([signal, AbortSignal.timeout(FETCH_MS)]);
  for (let hop = 0; hop <= 10; hop += 1) {
    let answer;
    try {
      answer = await request(url, within);
    } catch (error) {
      if (error instanceof Refusal) throw error;
      fail(`Unable to fetch ${url.href}: ${within.aborted ? "it took too long" : error.message}`);
    }
    const { status, headers, body } = answer;
    if (status >= 300 && status < 400 && headers.location) {
      const next = new URL(headers.location, url);
      const bare = (host) => host.replace(/^www\./, "");
      if (bare(next.hostname) !== bare(url.hostname)) {
        const text = `The page redirects to another host and was not followed there: ${next.href}\nCall webfetch again with that URL if you want it.`;
        return { content: text };
      }
      url = checkUrl(next.href);
      continue;
    }
    const type = String(headers["content-type"] ?? "").toLowerCase();
    if (/^image\/(png|jpeg|gif|webp)|^application\/pdf/.test(type) && status < 300) {
      const mime = type.split(";")[0].trim();
      return { content: [{ type: "text", text: `Fetched ${url.href} [${mime}]` }, { type: "file", uri: `data:${mime};base64,${body.toString("base64")}`, mime }] };
    }
    if (body.subarray(0, 8192).includes(0)) fail(`${url.href} is a binary file (${type || "unknown type"}).`);
    const raw = body.toString("utf8");
    const text = /html/.test(type) || /^\s*<(!doctype html|html)/i.test(raw) ? toMarkdown(raw, url) : raw;
    const cut = text.length > FETCH_CHARS ? `${text.slice(0, FETCH_CHARS)}\n\n[Cut: the page has ${text.length} characters, of which the first ${FETCH_CHARS} are shown.]` : text;
    if (status >= 400) fail(`${url.href} answered ${status}.${cut === "" ? "" : `\n\n${cut.slice(0, 2_000)}`}`);
    return { content: cut === "" ? "(the page is empty)" : cut };
  }
  return fail("Too many redirects.");
}

// ---- What the daemon asks for itself.

/** A path with its links followed; nothing when there is none. */
const resolve = async ({ path: file }) => ({ path: await realOf(file) });

/** The instruction files between a path and the root of its repository, nearest last, that are small enough to be read. */
async function instructions({ path: file, root }) {
  const found = [];
  const start = await fs.stat(file).then((s) => (s.isDirectory() ? file : path.dirname(file)), () => path.dirname(file));
  for (let folder = start; folder !== root && folder.startsWith(`${root}/`); folder = path.dirname(folder)) {
    for (const name of ["CLAUDE.md", "AGENTS.md"]) {
      const one = path.join(folder, name);
      const stat = await fs.lstat(one).catch(() => undefined);
      if (!stat?.isFile() || stat.size > MAX_BYTES) continue;
      found.unshift({ path: one, text: await fs.readFile(one, "utf8") });
      // CLAUDE.md is what a Clot's sessions read; AGENTS.md only where there is none.
      break;
    }
  }
  return { files: found };
}

/** The most of what one Clot brings into its engine folder, so that no repository can fill it. */
const MOST_ITEMS = 300;
const MOST_ITEM = 256 * 1024;
const MOST_TOTAL = 8 * 1024 * 1024;

/** A text file's content; nothing for a link, a folder, a large file or one that is not text. */
async function plainFile(file) {
  const stat = await fs.lstat(file).catch(() => undefined);
  if (!stat?.isFile() || stat.size > MOST_ITEM) return undefined;
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => undefined);
  if (!handle) return undefined;
  try {
    const bytes = await handle.readFile();
    return bytes.includes(0) ? undefined : bytes.toString("utf8").replace(/^\uFEFF/, "");
  } finally {
    await handle.close();
  }
}
const names = async (folder) => {
  const stat = await fs.lstat(folder).catch(() => undefined);
  return stat?.isDirectory() ? (await fs.readdir(folder)).filter((name) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name)).sort() : [];
};

/** The skills, agents and commands under each root, as the files they are. Links are not followed. */
async function collect({ roots }) {
  const items = [];
  let total = 0;
  const add = (item) => {
    total += item.text.length;
    if (items.length < MOST_ITEMS && total <= MOST_TOTAL) items.push(item);
  };
  for (const { root, prefix } of roots) {
    for (const name of await names(path.join(root, "skills"))) {
      const folder = path.join(root, "skills", name);
      if (!(await fs.lstat(folder)).isDirectory()) continue;
      const file = path.join(folder, "SKILL.md");
      const text = await plainFile(file);
      // A folder above it can be a link: the rules on where it really is hold too.
      if (text !== undefined) add({ kind: "skill", prefix, name, folder, text, real: await fs.realpath(file) });
    }
    for (const kind of ["agent", "command"]) {
      for (const name of await names(path.join(root, `${kind}s`))) {
        const file = path.join(root, `${kind}s`, name);
        const text = name.endsWith(".md") ? await plainFile(file) : undefined;
        if (text !== undefined) add({ kind, prefix, name: name.slice(0, -3), folder: path.join(root, `${kind}s`), text, real: await fs.realpath(file) });
      }
    }
  }
  return { items };
}

/** One text file for the daemon to put into a prompt or into instructions, with where it really is. */
async function text({ path: file }) {
  const real = await realOf(file);
  return { path: real, text: await plainFile(real) };
}

async function save({ path: file, text }) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, text, { mode: 0o600 });
  return {};
}

const OPS = { collect, text, save, read, write, edit, patch, glob, grep, webfetch, resolve, instructions };

/** Only when it is run, not when a test takes a function from it. */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const running = new Map();
  const say = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  readline.createInterface({ input: process.stdin }).on("line", async (line) => {
    const { id, op, input, stop, ...context } = JSON.parse(line);
    if (stop) return running.get(id)?.abort();
    const abort = new AbortController();
    running.set(id, abort);
    try {
      say({ id, result: await OPS[op](input, { ...context, signal: abort.signal }) });
    } catch (error) {
      say({ id, error: error instanceof Refusal ? error.message : `Unable to ${op}: ${error?.message ?? error}` });
    } finally {
      running.delete(id);
    }
  }).on("close", () => process.exit(0));
}
