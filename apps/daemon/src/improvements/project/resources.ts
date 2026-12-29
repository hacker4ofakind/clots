import { createHash } from "node:crypto";
import path from "node:path/posix";
import { parse } from "yaml";
import { z } from "zod";
import { digest } from "../resources.js";
import type { EditRequest, FileMode, PatchFile, ProjectContext, ProjectIntent, ProjectPatch, ReadDependency, Refusal, ResourceKind, TreeEntry } from "./types.js";

/**
 * From what a Clot asks for, the exact bytes a project change would write. Everything here is looked at against one commit
 * of the repository, nothing is written, and what does not fit is refused whole: a card never shows part of a change.
 */

export const MAX_WRITES = 12;
export const MAX_TEXT_BYTES = 32 * 1024;
export const MAX_PATCH_BYTES = 128 * 1024;
/** How many files a removal looks through for what still points at it. */
const MAX_POINTERS = 20;

const text = z.string().max(MAX_TEXT_BYTES);
const file = z.string().min(1).max(240);
const revision = z.string().regex(/^[0-9a-f]{40,64}$/);
const replacements = z.array(z.strictObject({ old: z.string().min(1).max(MAX_TEXT_BYTES), new: text })).min(1).max(20);

/** What a project request holds. The same shape for an ordinary turn and a review. */
export const projectIntentSchema = z.strictObject({
  kind: z.enum(["map", "document", "skill"]),
  edits: z
    .array(
      z.discriminatedUnion("op", [
        z.strictObject({ op: z.literal("write"), path: file, text, revision: revision.optional() }),
        z.strictObject({ op: z.literal("replace"), path: file, revision, replace: replacements }),
        z.strictObject({ op: z.literal("move"), path: file, to: file, revision, replace: replacements.optional() }),
        z.strictObject({ op: z.literal("remove"), path: file, revision }),
        z.strictObject({ op: z.literal("link"), path: file }),
      ]),
    )
    .min(1)
    .max(MAX_WRITES),
  clotsOnly: z.boolean().optional(),
  related: z.strictObject({ number: z.number().int().positive(), reason: z.string().min(10).max(300) }).optional(),
});

export function parseProjectIntent(raw: unknown): { intent: ProjectIntent } | Refusal {
  const parsed = projectIntentSchema.safeParse(raw);
  return parsed.success ? { intent: parsed.data } : { refused: `\`project\`: ${z.prettifyError(parsed.error).slice(0, 300)}` };
}

/** Git's own name for a text, by which a tree says whether a file still holds it. */
export const blobOid = (content: string): string => {
  const bytes = Buffer.from(content);
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
};

/** A file's text, or undefined for one that is not text that would come back byte for byte. */
export function decodeText(bytes: Uint8Array): string | undefined {
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return decoded.includes("\0") ? undefined : decoded;
  } catch {
    return undefined;
  }
}

const SEGMENT = /^[A-Za-z0-9._+@() -]+$/;

/** Why a path may not be named at all, whatever is there. */
export function pathProblem(value: string): string | undefined {
  if (value.length > 240 || value.startsWith("/") || value.endsWith("/")) return "is not a path inside the repository";
  for (const segment of value.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return "is not a path inside the repository";
    if (!SEGMENT.test(segment) || /[. ]$/.test(segment) || segment.startsWith(" ")) return "has characters that are not allowed in a path here";
    if (/^\.git$/i.test(segment) || /^git~\d+$/i.test(segment)) return "is part of Git's own folder";
  }
  return undefined;
}

const MAP = /^(?:.+\/)?(?:CLAUDE|AGENTS)\.md$/;
const DOC = /^docs\/.+\.md$/;
const SKILL = /^\.claude\/skills\/([a-z0-9][a-z0-9-]{0,63})\/(SKILL\.md|(?:.+\/)?[^/]+\.md)$/;
const SKILL_LINK = /^\.agents\/skills\/([a-z0-9][a-z0-9-]{0,63})$/;

export const isMap = (value: string) => MAP.test(value) && !value.startsWith(".claude/") && !value.startsWith("docs/");
const kindOf = (value: string): ResourceKind | undefined => (isMap(value) ? "map" : DOC.test(value) ? "document" : SKILL.test(value) || SKILL_LINK.test(value) ? "skill" : undefined);
/** Whether a file is contributor guidance that can be proposed and reviewed. */
export const isGuidance = (value: string) => pathProblem(value) === undefined && kindOf(value) !== undefined;

/** Which folders a change of a kind may touch: its own, and the maps and indexes that point at it. */
const allowed = (kind: ResourceKind, value: string): boolean => kindOf(value) === kind || (kind !== "map" && isMap(value)) || (kind === "skill" && SKILL_LINK.test(value));

/** Why the tree will not take a regular file at a path: something else is there, on the way, or under another case. */
export function treeProblem(tree: ReadonlyMap<string, TreeEntry>, value: string): string | undefined {
  const segments = value.split("/");
  for (let i = 1; i < segments.length; i += 1) {
    const folder = tree.get(segments.slice(0, i).join("/"));
    if (folder && folder.type !== "tree") return "is under something that is not an ordinary folder";
  }
  const lower = value.toLowerCase();
  for (const other of tree.keys()) {
    if (other === value) continue;
    const folded = other.toLowerCase();
    // A folder or file on the path that differs only in case is the same one on some machines.
    if ((lower === folded || lower.startsWith(`${folded}/`)) && !value.startsWith(`${other}/`)) return "differs only in case from something that is there";
  }
  const entry = tree.get(value);
  if (entry && entry.type === "tree") return "is a folder";
  return undefined;
}

const LABEL = "**For Clots:** ";
const CLOTS_WORDS = /\b(clots?|clapboards?|claritee|memory_propose|setup_propose|setup_inspect|hand_over|message_worker)\b/i;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;
const linesOf = (value: string) => value.split(/\r?\n/);
const eolOf = (value: string): "\r\n" | "\n" | "mixed" | undefined => {
  const crlf = (value.match(/\r\n/g) ?? []).length;
  const lf = (value.match(/\n/g) ?? []).length;
  return lf === 0 ? undefined : crlf === lf ? "\r\n" : crlf === 0 ? "\n" : "mixed";
};
const withEol = (value: string, eol: "\r\n" | "\n") => value.replace(/\r?\n/g, eol);

/** Marks what a text newly says to Clots as said to them, where people who do not use Clots may read it. */
export function labelled(before: string | null, after: string, whole: boolean): { text: string; labels: string[] } {
  const eol = eolOf(after) === "\r\n" ? "\r\n" : "\n";
  const lines = linesOf(after);
  const had = new Set(before === null ? [] : linesOf(before));
  const labels: string[] = [];
  let fenced = false;
  let front = lines[0] === "---";
  let section: number | undefined;
  let everything = whole;
  const out = lines.map((line, i) => {
    if (front) {
      if (i > 0 && line === "---") front = false;
      else if (i > 0 && !had.has(line) && CLOTS_WORDS.test(line)) everything = true;
      return line;
    }
    if (FENCE.test(line)) fenced = !fenced;
    const heading = fenced ? null : HEADING.exec(line);
    if (heading && section !== undefined && heading[1]!.length <= section) section = undefined;
    if (heading && /for clots/i.test(line)) section = heading[1]!.length;
    if (section !== undefined || had.has(line) || !CLOTS_WORDS.test(line) || /for clots/i.test(line)) return line;
    if (fenced || line.trimStart().startsWith("|")) {
      everything = true;
      return line;
    }
    if (heading) {
      section = heading[1]!.length;
      labels.push(`${line} (for Clots)`);
      return `${line} (for Clots)`;
    }
    const [, lead, rest] = /^(\s*(?:(?:[-*+]|\d+[.)])\s+|>\s*)*)(.*)$/.exec(line)!;
    labels.push(`${LABEL}${rest}`);
    return `${lead}${LABEL}${rest}`;
  });
  if (!everything) return { text: out.join(eol), labels };
  const note = "> **For Clots:** this file is for Clots working on this project.";
  if (lines.includes(note)) return { text: after, labels: [] };
  // After the front matter and the title, so that both still read as they should.
  let at = lines[0] === "---" ? lines.indexOf("---", 1) + 1 : 0;
  while (at < lines.length && lines[at] === "") at += 1;
  if (HEADING.test(lines[at] ?? "")) at += 1;
  return { text: [...lines.slice(0, at), ...(at > 0 ? [""] : []), note, "", ...lines.slice(at).join("\n").replace(/^\n+/, "").split("\n")].join(eol), labels: [note.slice(2)] };
}

/** The files of the repository a text links to, as paths from its root. */
export function linksOf(from: string, value: string): string[] {
  const found = new Set<string>();
  const add = (target: string) => {
    const bare = target.replace(/^<|>$/g, "").split("#")[0]!.split("?")[0]!;
    if (bare === "" || /^[a-z][a-z0-9+.-]*:/i.test(bare) || bare.startsWith("//")) return;
    const resolved = path.normalize(bare.startsWith("/") ? bare.slice(1) : path.join(path.dirname(from), bare)).replace(/\/$/, "");
    found.add(resolved);
  };
  let fenced = false;
  for (const line of linesOf(value)) {
    if (FENCE.test(line)) fenced = !fenced;
    if (fenced) continue;
    for (const match of line.replace(/`[^`]*`/g, "").matchAll(/\]\(\s*(<[^>]*>|[^)\s]+)/g)) add(match[1]!);
    if (isMap(from)) for (const match of line.replace(/`[^`]*`/g, "").matchAll(/(?:^|\s)@((?:\.{0,2}\/)?[A-Za-z0-9._/-]+\.md)\b/g)) add(match[1]!);
  }
  return [...found];
}

const slug = (heading: string) => heading.toLowerCase().replace(/\(for clots\)/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "top";

/** The headings whose lines differ between two texts: what a change is about, whatever it is called. */
export function changedSections(before: string | null, after: string | null): string[] {
  if (before === null || after === null) return ["whole"];
  const read = (value: string) => {
    let at = "top";
    return linesOf(value).flatMap((line) => {
      const heading = HEADING.exec(line);
      if (heading) at = slug(heading[2]!);
      return line.trim() === "" ? [] : [`${at}\n${line}`];
    });
  };
  const count = (all: string[]) => all.reduce((map, line) => map.set(line, (map.get(line) ?? 0) + 1), new Map<string, number>());
  const [a, b] = [count(read(before)), count(read(after))];
  const changed = new Set<string>();
  for (const line of new Set([...a.keys(), ...b.keys()])) if (a.get(line) !== b.get(line)) changed.add(line.split("\n")[0]!);
  return changed.size === 0 ? ["top"] : [...changed].sort();
}

/** The exact change, whichever proposal or route it is of. */
export const patchIdentity = (binding: { repoId: string; target: string }, patch: Pick<ProjectPatch, "files">): string =>
  digest([binding.repoId, binding.target, patch.files.map((f) => [f.path, f.beforeMode, f.before, f.afterMode, f.after]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))]);

export const patchBytes = (files: Pick<PatchFile, "before" | "after">[]) => files.reduce((sum, f) => sum + Buffer.byteLength(f.before ?? "") + Buffer.byteLength(f.after ?? ""), 0);

/** Characters a reader is not shown: controls, direction marks, zero widths and tags. A joiner inside an emoji is no such thing. */
const UNSEEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e0fff}]/u;
/** Whether a text brings in a line with one, that the text before it did not have. */
const hides = (before: string | null, after: string): boolean => {
  const had = new Set(before === null ? [] : linesOf(before));
  return linesOf(after).some((line) => UNSEEN.test(line) && !had.has(line));
};

const refuse = (refused: string): Refusal => ({ refused });

function headlineOf(kind: ResourceKind, files: PatchFile[], resource: string): string {
  const own = files.filter((f) => f.path === resource || f.movedFrom === resource);
  const verb = own.some((f) => f.movedFrom !== undefined || f.movedTo !== undefined) ? "Move" : own.every((f) => f.op === "add") ? "Add" : own.every((f) => f.op === "remove") ? "Remove" : "Update";
  const what = kind === "skill" ? `the ${SKILL.exec(resource)?.[1] ?? "repository"} skill` : resource;
  return `${verb} ${what}`.slice(0, 72);
}

/**
 * What the edits come to against the context's commit. `refresh` prepares an approved change again on what is there now:
 * a replacement finds its words in the newer text, anything that wrote a whole file needs the text it was read against.
 */
export async function prepare(ctx: ProjectContext, intent: ProjectIntent, o: { refresh?: boolean } = {}): Promise<ProjectPatch | Refusal> {
  const files = new Map<string, PatchFile>();
  const notes: string[] = [];
  const labels: ProjectPatch["labels"] = [];
  const texts = new Map<string, string>();
  const unreadable = refuse("part of what this rests on cannot be read under your permission rules");

  const current = async (value: string): Promise<{ text: string; entry: TreeEntry } | undefined | Refusal> => {
    const entry = ctx.tree.get(value);
    if (!entry) return undefined;
    if (entry.type !== "blob" || entry.mode !== "100644") return refuse(`\`${value}\` is not an ordinary text file`);
    if (!ctx.readable(value)) return unreadable;
    const known = texts.get(value);
    if (known !== undefined) return { text: known, entry };
    const read = await ctx.read(value);
    if (typeof read !== "string") return read;
    texts.set(value, read);
    return { text: read, entry };
  };
  const place = (value: string): Refusal | undefined => {
    const problem = pathProblem(value) ?? (allowed(intent.kind, value) ? treeProblem(ctx.tree, value) : `is not a ${intent.kind === "map" ? "CLAUDE.md or AGENTS.md" : intent.kind === "document" ? "Markdown file under docs/, or a map that points at one" : "skill's Markdown file, or a map that points at one"}`);
    if (problem !== undefined) return refuse(`\`${value.slice(0, 120)}\` ${problem}`);
    if (!ctx.readable(value)) return unreadable;
    return files.has(value) ? refuse(`\`${value}\` is changed twice`) : undefined;
  };
  const seen = (edit: { path: string; revision?: string }, entry: TreeEntry, free = false): Refusal | undefined => {
    if (o.refresh) return free || edit.revision === entry.oid ? undefined : refuse(`\`${edit.path}\` changed since it was read`);
    if (edit.revision === undefined) return refuse(`\`${edit.path}\` is there already: read all of it with setup_inspect and give its revision`);
    if (edit.revision !== entry.oid) return refuse(`\`${edit.path}\` changed since you read it: read it again`);
    return ctx.inspected(edit.path, entry.oid) ? undefined : refuse(`\`${edit.path}\` was not read in full: read the rest first`);
  };
  const replaced = (edit: { path: string; replace?: { old: string; new: string }[] }, was: string): string | Refusal => {
    const eol = eolOf(was);
    let out = was;
    for (const one of edit.replace ?? []) {
      const [old, next] = eol === "\r\n" ? [withEol(one.old, eol), withEol(one.new, eol)] : [one.old, one.new];
      const at = out.indexOf(old);
      if (at < 0) return refuse(`\`${edit.path}\` does not hold the words to replace`);
      if (out.indexOf(old, at + 1) >= 0) return refuse(`\`${edit.path}\` holds the words to replace more than once: give more of the line`);
      out = out.slice(0, at) + next + out.slice(at + old.length);
    }
    return out;
  };
  const publish = (value: string, before: string | null, after: string): string => {
    if (!ctx.audience.labelled) return after;
    const made = labelled(before, after, intent.clotsOnly === true && !isMap(value));
    labels.push(...made.labels.map((line) => ({ path: value, text: line })));
    return made.text;
  };

  for (const edit of intent.edits) {
    const wrong = edit.op === "link" ? undefined : (place(edit.path) ?? (edit.op === "move" ? place(edit.to) : undefined));
    if (wrong) return wrong;
    if (edit.op === "link") continue;
    const is = await current(edit.path);
    if (is && "refused" in is) return is;
    if (edit.op === "write") {
      let next: string = edit.text;
      if (is) {
        const stale = seen(edit, is.entry);
        if (stale) return stale;
        const eol = eolOf(is.text);
        if (eol === "mixed") return refuse(`\`${edit.path}\` mixes line endings: use replace, which leaves the rest as it is`);
        if (eol !== undefined) next = withEol(next, eol);
      }
      files.set(edit.path, { op: is ? "edit" : "add", path: edit.path, beforeMode: is ? "100644" : null, afterMode: "100644", before: is?.text ?? null, after: publish(edit.path, is?.text ?? null, next) });
      continue;
    }
    if (!is) return refuse(`there is no \`${edit.path}\``);
    const stale = seen(edit, is.entry, edit.op === "replace");
    if (stale) return stale;
    if (edit.op === "remove") {
      files.set(edit.path, { op: "remove", path: edit.path, beforeMode: "100644", afterMode: null, before: is.text, after: null });
      continue;
    }
    const next = replaced(edit, is.text);
    if (typeof next !== "string") return next;
    if (edit.op === "replace") {
      files.set(edit.path, { op: "edit", path: edit.path, beforeMode: "100644", afterMode: "100644", before: is.text, after: publish(edit.path, is.text, next) });
      continue;
    }
    if (ctx.tree.has(edit.to)) return refuse(`\`${edit.to}\` is there already`);
    files.set(edit.path, { op: "remove", path: edit.path, movedTo: edit.to, beforeMode: "100644", afterMode: null, before: is.text, after: null });
    files.set(edit.to, { op: "add", path: edit.to, movedFrom: edit.path, beforeMode: null, afterMode: "100644", before: null, after: publish(edit.to, is.text, next) });
  }

  // Once every path is known: a link and its skill, and what the whole leaves behind.
  const there = (value: string): boolean => {
    const changed = files.get(value);
    if (changed) return changed.after !== null;
    if (ctx.tree.has(value)) return ctx.tree.get(value)!.type !== "tree" || [...ctx.tree.keys()].some((p) => p.startsWith(`${value}/`) && files.get(p)?.after !== null);
    return [...files.values()].some((f) => f.after !== null && f.path.startsWith(`${value}/`));
  };
  for (const edit of intent.edits) {
    if (edit.op !== "link") continue;
    const name = SKILL_LINK.exec(edit.path)?.[1];
    if (intent.kind !== "skill" || name === undefined || !there(`.claude/skills/${name}/SKILL.md`)) return refuse("a link is only made at `.agents/skills/<name>`, to the skill of the same name");
    if (ctx.tree.has(edit.path)) return refuse(`\`${edit.path}\` is there already`);
    const problem = treeProblem(ctx.tree, edit.path);
    if (problem !== undefined) return refuse(`\`${edit.path}\` ${problem}`);
    const supported = ctx.tree.has(".agents/skills") || ctx.tree.has("AGENTS.md");
    if (!ctx.writesLinks || !supported) {
      notes.push(`No link is made at \`${edit.path}\`: ${supported ? "GitHub's commits cannot carry one, so add it by hand if other agents should find the skill" : "the project has nothing that reads one"}.`);
      continue;
    }
    files.set(edit.path, { op: "link", path: edit.path, beforeMode: null, afterMode: "120000", before: null, after: `../../.claude/skills/${name}` });
  }
  const names = new Set([...files.keys()].flatMap((p) => SKILL.exec(p)?.[1] ?? []));
  for (const name of names) {
    const main = `.claude/skills/${name}/SKILL.md`;
    const link = ctx.tree.get(`.agents/skills/${name}`);
    if (there(main)) {
      const changed = files.get(main);
      if (changed?.after != null) {
        const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(changed.after);
        let fields: unknown;
        try {
          fields = front && parse(front[1]!);
        } catch {
          fields = undefined;
        }
        const { name: called, description } = (fields ?? {}) as { name?: unknown; description?: unknown };
        if (called !== name || typeof description !== "string" || description.trim() === "") return refuse(`\`${main}\` must start with front matter giving name: ${name} and a description`);
      }
      continue;
    }
    if ([...ctx.tree.keys(), ...files.keys()].some((p) => p.startsWith(`.claude/skills/${name}/`) && ctx.tree.get(p)?.type !== "tree" && there(p))) return refuse(`\`.claude/skills/${name}\` would be left without its SKILL.md`);
    if (!link) continue;
    // The commits made here cannot take a link away, and a link to nothing breaks whoever follows it.
    if (!ctx.writesLinks || link.mode !== "120000") return refuse(`\`.agents/skills/${name}\` links to that skill and cannot be removed from here: remove the link first`);
    files.set(link.path, { op: "remove", path: link.path, beforeMode: "120000", afterMode: null, before: `../../.claude/skills/${name}`, after: null });
    if (blobOid(`../../.claude/skills/${name}`) !== link.oid) return refuse(`\`${link.path}\` does not link to that skill`);
  }

  for (const [key, one] of files) if (one.before === one.after && one.beforeMode === one.afterMode) files.delete(key);
  const made = [...files.values()];
  // What the owner approves has to be what they saw. A moved file is held to the text it had.
  const hidden = made.find((f) => f.after !== null && hides(f.before ?? files.get(f.movedFrom ?? "")?.before ?? null, f.after));
  if (hidden) return refuse(`\`${hidden.path}\` would get characters that cannot be seen`);
  if (made.length === 0) return refuse("it is already like that");
  if (made.length > MAX_WRITES) return refuse(`it changes more than ${MAX_WRITES} files: propose smaller changes`);
  if (made.some((f) => Buffer.byteLength(f.before ?? "") > MAX_TEXT_BYTES || Buffer.byteLength(f.after ?? "") > MAX_TEXT_BYTES)) return refuse("one of the files is over 32 KiB");
  if (patchBytes(made) > MAX_PATCH_BYTES) return refuse("the whole change is over 128 KiB: propose smaller changes");

  const reads = new Map<string, ReadDependency>();
  const linked = checkLinks(ctx, made, there, reads);
  if (linked) return linked;
  const pointed = await checkPointers(ctx, made, current, reads);
  if (pointed) return pointed;

  const own = made.filter((f) => intent.kind === "map" || !isMap(f.path));
  const main = own.find((f) => f.path.endsWith("/SKILL.md")) ?? own.find((f) => f.op !== "link") ?? own[0];
  if (!main) return refuse(`it changes no ${intent.kind}`);
  const resource = main.movedFrom ?? main.path;
  const subjects = [...new Set(own.filter((f) => f.movedFrom === undefined).flatMap((f) => changedSections(f.before, f.after).map((section) => `${intent.kind}:${f.path}#${section}`)))].sort();
  const headline = headlineOf(intent.kind, made, resource);
  if ([headline, ...made.flatMap((f) => [f.path, f.before ?? "", f.after ?? ""])].some(ctx.secret)) return refuse("part of it looks like a password, token or key");
  return { kind: intent.kind, resource, files: made, reads: [...reads.values()], labels, audience: ctx.audience, notes, subjects, headline };
}

/** A new link must lead somewhere. What it leads to is then something the change rests on. */
function checkLinks(ctx: ProjectContext, files: PatchFile[], there: (path: string) => boolean, reads: Map<string, ReadDependency>): Refusal | undefined {
  const changed = new Set(files.map((f) => f.path));
  for (const one of files) {
    if (one.after === null || one.afterMode !== "100644") continue;
    const had = new Set(one.before !== null ? linksOf(one.path, one.before) : one.movedFrom !== undefined ? linksOf(one.path, files.find((f) => f.path === one.movedFrom)!.before!) : []);
    for (const target of linksOf(one.path, one.after)) {
      if (target.startsWith("..") || pathProblem(target) !== undefined) return had.has(target) ? undefined : { refused: `\`${one.path}\` links outside the repository` };
      if (!there(target)) {
        // A moved file's own links are read from where it is now, so one that broke with the move counts as new.
        if (had.has(target) && one.movedFrom === undefined) continue;
        return { refused: `\`${one.path}\` links to \`${target}\`, which is not there` };
      }
      if (!had.has(target) && !changed.has(target)) reads.set(target, { path: target, oid: "exists" });
    }
  }
  return undefined;
}

/** A new document or skill must be found from a map, and nothing may still point at what went. */
async function checkPointers(ctx: ProjectContext, files: PatchFile[], current: (path: string) => Promise<{ text: string; entry: TreeEntry } | undefined | Refusal>, reads: Map<string, ReadDependency>): Promise<Refusal | undefined> {
  const gone = files.filter((f) => f.after === null && f.beforeMode === "100644").map((f) => f.path);
  // A repository skill is found by its folder; a document only by what links to it.
  const added = files.filter((f) => f.op === "add" && DOC.test(f.path)).map((f) => f.path);
  if (gone.length === 0 && added.length === 0) return undefined;
  const changed = new Map(files.map((f) => [f.path, f]));
  const pointers = [...ctx.tree.values()].filter((e) => e.type === "blob" && (isMap(e.path) || /^(?:README|docs\/(?:README|index))\.md$/i.test(e.path)) && !changed.has(e.path)).map((e) => e.path);
  if (gone.length > 0 && pointers.length > MAX_POINTERS) return { refused: `more than ${MAX_POINTERS} maps would have to be checked for links to it` };
  const missing = new Set(added);
  for (const f of files) if (f.after !== null && f.afterMode === "100644") for (const target of linksOf(f.path, f.after)) missing.delete(target);
  for (const pointer of pointers.slice(0, MAX_POINTERS)) {
    if (gone.length === 0 && missing.size === 0) break;
    const is = await current(pointer);
    if (is === undefined) continue;
    if ("refused" in is) {
      if (gone.length > 0) return is;
      continue;
    }
    const targets = linksOf(pointer, is.text);
    const dangling = gone.find((g) => targets.includes(g));
    if (dangling !== undefined) return { refused: `\`${pointer}\` still links to \`${dangling}\`: change it in the same proposal` };
    if (gone.length > 0) reads.set(pointer, { path: pointer, oid: is.entry.oid });
    for (const target of targets) if (missing.delete(target)) reads.set(pointer, { path: pointer, oid: is.entry.oid });
  }
  if (missing.size > 0) return { refused: `nothing points at \`${[...missing][0]}\`: add a short link to it from CLAUDE.md, AGENTS.md or an index in the same proposal` };
  return undefined;
}

/** What takes a published patch back, against a tree that must still hold it: a file changed since is never written over. */
export async function invert(ctx: ProjectContext, patch: ProjectPatch): Promise<ProjectPatch | Refusal> {
  if (!patch.files.every((f) => entryIs(ctx.tree.get(f.path), f.after, f.afterMode))) return refuse("a file it changed was changed again since, and undoing it would write over that. Propose the change you want instead");
  const files = patch.files.map((f): PatchFile => ({
    op: f.before === null ? "remove" : f.after === null ? "add" : "edit",
    path: f.path,
    ...(f.movedTo ? { movedFrom: f.movedTo } : {}),
    ...(f.movedFrom ? { movedTo: f.movedFrom } : {}),
    beforeMode: f.afterMode,
    afterMode: f.beforeMode,
    before: f.after,
    after: f.before,
  }));
  const blocked = files.find((f) => f.op === "add" && treeProblem(ctx.tree, f.path) !== undefined);
  if (blocked) return refuse(`\`${blocked.path}\` ${treeProblem(ctx.tree, blocked.path)}`);
  if (!ctx.writesLinks && files.some((f) => f.afterMode === "120000" || f.beforeMode === "120000")) return refuse("a link cannot be written from here");
  const changed = new Map(files.map((f) => [f.path, f]));
  const there = (value: string) => (changed.has(value) ? changed.get(value)!.after !== null : ctx.tree.has(value) || files.some((f) => f.after !== null && f.path.startsWith(`${value}/`)));
  const reads = new Map<string, ReadDependency>();
  const current = async (value: string) => {
    const entry = ctx.tree.get(value);
    if (!entry) return undefined;
    if (!ctx.readable(value)) return refuse("part of what this rests on cannot be read under your permission rules");
    const read = await ctx.read(value);
    return typeof read === "string" ? { text: read, entry } : read;
  };
  const wrong = checkLinks(ctx, files, there, reads) ?? (await checkPointers(ctx, files, current, reads));
  if (wrong) return wrong;
  return { ...patch, files, reads: [...reads.values()], labels: [], notes: [], headline: `Undo: ${patch.headline}`.slice(0, 72) };
}

const entryIs = (entry: TreeEntry | undefined, text_: string | null, mode: FileMode | null): boolean => (text_ === null ? entry === undefined : entry !== undefined && entry.type === "blob" && entry.mode === mode && entry.oid === blobOid(text_));

/** How a tree stands to a patch: ready for it, holding it already, or changed where it matters. */
export function standing(tree: ReadonlyMap<string, TreeEntry>, patch: Pick<ProjectPatch, "files" | "reads">): "ready" | "done" | "changed" {
  if (patch.files.every((f) => entryIs(tree.get(f.path), f.after, f.afterMode))) return "done";
  const same = patch.files.every((f) => entryIs(tree.get(f.path), f.before, f.beforeMode) && (f.before !== null || treeProblem(tree, f.path) === undefined));
  const rests = patch.reads.every((r) => (r.oid === "exists" ? tree.has(r.path) || [...tree.keys()].some((p) => p.startsWith(`${r.path}/`)) : tree.get(r.path)?.oid === r.oid));
  return same && rests ? "ready" : "changed";
}

/** Whether two patches can go out in one commit: neither writes what the other writes or rests on. */
export function disjoint(a: Pick<ProjectPatch, "files" | "reads">, b: Pick<ProjectPatch, "files" | "reads">): boolean {
  const touched = (p: typeof a) => new Set(p.files.map((f) => f.path.toLowerCase()));
  const [x, y] = [touched(a), touched(b)];
  return ![...x].some((p) => y.has(p)) && !a.reads.some((r) => y.has(r.path.toLowerCase())) && !b.reads.some((r) => x.has(r.path.toLowerCase()));
}

export type { EditRequest };
