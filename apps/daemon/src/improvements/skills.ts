import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { containerName, installPlugin } from "../agent/container.js";
import { ALL, hashOf, validateSkill, type SkillStore } from "../browser/teach/skills.js";
import { labelOf } from "../clot-name.js";
import { frontMatter } from "../memory-index.js";
import { digest, layerOf, SHARED_LAYER, snapshot, step, unmoved, type Destination, type Refusal, type ResourceAdapter } from "./resources.js";
import type { Overlay, SetupStore } from "./setup-store.js";
import type { Preview, ResourceKey, Step } from "./types.js";

/**
 * Skills and the extensions of shipped ones. A skill bundle lives in the skill store, every Clot's under `all` and a Clot's
 * own under its name; an extension lives in SQLite beside the shipped skill, which stays as it was shipped. What a Clot's
 * container holds is a copy of what these resolve to.
 */

export type Files = Record<string, string>;

export interface Bundle {
  files: Files;
}

export interface Section {
  heading: string;
  mode: "add" | "replace";
  text: string;
}

export interface Extension {
  /**
   * The shipped skill the extension's words were last all written against: a save that leaves some of them as they were
   * keeps `description`, `headings` and `blocks`. An extension saved before `blocks` were kept has none.
   */
  base: { description: string; headings: string[]; blocks?: Record<string, string> };
  sections: Section[];
  files: Files;
}

export const MAX_SECTIONS = 40;

/** Where the immutable copies of extensions' files and skills' scripts are in a container. */
export const GENERATIONS_DIR = "/opt/clots/generations";

export const toFiles = (map: Map<string, Buffer>): Files => Object.fromEntries([...map].map(([file, data]) => [file, data.toString("utf8")] as const).sort(([a], [b]) => (a < b ? -1 : 1)));
export const toBuffers = (files: Files): Map<string, Buffer> => new Map(Object.entries(files).map(([file, text]) => [file, Buffer.from(text, "utf8")]));

const isScript = (file: string) => !file.endsWith(".md");
const scriptsOf = (files: Map<string, Buffer>) => new Map([...files].filter(([file]) => isScript(file)));
const scriptGeneration = (scripts: Map<string, Buffer>) => hashOf(scripts).slice(0, 24);

/**
 * What of a bundle goes into the skills folder. Scripts go into a folder of their own version that is never written again,
 * and SKILL.md says where it is.
 */
export function projectable(files: Map<string, Buffer>): Map<string, Buffer> {
  const scripts = scriptsOf(files);
  if (scripts.size === 0) return files;
  const out = new Map([...files].filter(([file]) => !isScript(file)));
  const skill = out.get("SKILL.md")?.toString("utf8") ?? "";
  out.set("SKILL.md", Buffer.from(`${skill.trimEnd()}\n\nThe other files of this version of the skill are in ${GENERATIONS_DIR}/${scriptGeneration(scripts)}/.\n`));
  return out;
}

// ---------------------------------------------------------------- shipped parents

export interface Parent {
  name: string;
  description: string;
  headings: string[];
  text: string;
  /** The other Markdown files beside SKILL.md, which a session reads as guidance too. */
  references: [string, string][];
  /** A digest of what each part of its guidance says, by {@link blocksOf}. */
  blocks: Record<string, string>;
}

const HEADING = /^(#{1,6})\s+(.+?)\s*$/;
const headingsOf = (text: string) => text.split("\n").flatMap((line) => HEADING.exec(line)?.[2] ?? []);

/**
 * A digest of each part of a shipped skill: the words directly under each heading of SKILL.md, under "" those before the
 * first, and every other Markdown file whole under its name. A heading's level counts, as it decides what a replacement
 * takes with it; blank lines and trailing spaces say nothing.
 */
function blocksOf(text: string, files: [string, string][]): Record<string, string> {
  const parts = new Map<string, string[]>();
  let heading = "";
  let fence = "";
  for (const line of text.replace(/^---\n[\s\S]*?\n---\n/, "").split("\n")) {
    // Backticks further along the line make it inline code, not a fence. A block ends at its own marker, no shorter.
    const mark = /^\s*(`{3,}(?=[^`]*$)|~{3,})(.*)$/.exec(line);
    if (mark && !fence) fence = mark[1]!;
    else if (mark && mark[1]!.startsWith(fence) && mark[2]!.trim() === "") fence = "";
    const found = fence ? null : HEADING.exec(line);
    if (found) heading = found[2]!;
    const words = parts.get(heading) ?? [];
    parts.set(heading, words);
    if (found) words.push(found[1]!);
    else if (line.trim() !== "") words.push(line.trimEnd());
  }
  return Object.fromEntries([...[...parts].map(([name, lines]) => [name, digest(lines)] as const), ...files.map(([file, body]) => [file, digest(body.split("\n").map((l) => l.trimEnd()).filter((l) => l !== ""))] as const)]);
}

/** The parts of a shipped skill that are new, gone or say something else than when the extension was saved. */
function changedSince(base: Extension["base"], parent: Parent): string[] {
  const was = base.blocks;
  // Without blocks only a new heading can be told.
  if (!was) return parent.headings.filter((h) => !base.headings.includes(h));
  return [...new Set([...Object.keys(parent.blocks), ...Object.keys(was)])].filter((part) => was[part] !== parent.blocks[part]);
}

function referencesOf(dir: string): [string, string][] {
  const read = (file: string) => {
    try {
      return fs.readFileSync(path.join(dir, file), "utf8").replace(/\r\n/g, "\n");
    } catch {
      // Still there, so not reported as removed, and no reason to lose the skill.
      return "(could not be read)";
    }
  };
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
    .filter((file) => file !== "SKILL.md")
    .sort()
    .map((file) => [file, read(file)]);
}

/** A skill the daemon ships, or undefined. */
export function parentOf(plugin: string, name: string): Parent | undefined {
  if (!/^[a-z0-9-]{1,48}$/.test(name)) return undefined;
  const dir = path.join(plugin, "skills", name);
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, "SKILL.md"), "utf8").replace(/\r\n/g, "\n");
  } catch {
    return undefined;
  }
  const references = referencesOf(dir);
  return { name, description: frontMatter(text).description ?? "", headings: headingsOf(text), text, references, blocks: blocksOf(text, references) };
}

export const parentNames = (plugin: string): string[] => fs.readdirSync(path.join(plugin, "skills")).filter((name) => parentOf(plugin, name) !== undefined).sort();

const words = (text: string) => new Set(text.toLowerCase().match(/[a-z]{4,}/g) ?? []);
/** Whether a parent that now describes itself differently is still the same skill: under a third of the words kept is another. */
function related(was: string, now: string): boolean {
  const before = words(was);
  if (before.size === 0) return true;
  const after = words(now);
  return [...before].filter((word) => after.has(word)).length / before.size >= 0.3;
}

/** Where the block under a heading starts and ends: up to the next heading of its level or higher. */
function sectionAt(lines: string[], heading: string): [number, number] | undefined {
  const at = lines.findIndex((line) => HEADING.exec(line)?.[2] === heading);
  if (at < 0) return undefined;
  const level = HEADING.exec(lines[at]!)![1]!.length;
  let end = at + 1;
  while (end < lines.length && (HEADING.exec(lines[end]!)?.[1]!.length ?? 7) > level) end++;
  return [at, end];
}

function sectionText(body: string, heading: string): string | undefined {
  const lines = body.split("\n");
  const found = sectionAt(lines, heading);
  return found && lines.slice(found[0] + 1, found[1]).join("\n").trim();
}

function replaceSection(body: string, heading: string, text: string): string | undefined {
  const lines = body.split("\n");
  const found = sectionAt(lines, heading);
  return found && [...lines.slice(0, found[0] + 1), "", text.trim(), "", ...lines.slice(found[1])].join("\n");
}

export interface Resolved {
  parent: string;
  /** Undefined when there is no such shipped skill now. */
  body: string | undefined;
  /** The files of each layer that has them, with the layer that owns each. */
  assets: { layer: "shared" | "local"; path: string; text: string }[];
  revision: string;
  /** What the next review should look at. */
  flags: string[];
  /** What the review reads: the body, and each flagged reference file, which it has no other way to open. */
  review: string;
}

export interface ExtensionsDeps {
  setup: SetupStore;
  /** The daemon's shipped plugin folder. */
  plugin: string;
  readable?: (clot: string, path: string) => boolean;
}

export const generationOf = (assets: Resolved["assets"]): string => digest(assets.map((a) => [a.layer, a.path, a.text]));

/** Stands for the folder of this resolution's files until its name is known. */
const ROOT = "\u0001";

/**
 * A shipped skill as a Clot reads it: what is shipped, then what every Clot added, then what the Clot added. Each layer's
 * files stay its own, and a reference in its words points at its own copy.
 */
export function resolveBundle(d: ExtensionsDeps, clot: string, name: string): Resolved {
  const parent = parentOf(d.plugin, name);
  const hidesShared = d.setup.overlay(clot, "extension", name)?.mode === "hide";
  const layers: { layer: "shared" | "local"; extension: Extension }[] = [];
  const shared = hidesShared ? undefined : d.setup.extension<Extension>(SHARED_LAYER, name);
  const local = d.setup.extension<Extension>(clot, name);
  if (shared) layers.push({ layer: "shared", extension: shared });
  if (local) layers.push({ layer: "local", extension: local });
  const revision = digest([parent?.blocks ?? null, parent?.text ?? null, layers]);
  const flags: string[] = [];
  const assets: Resolved["assets"] = [];
  if (!parent) return { parent: name, body: undefined, review: "", assets, revision, flags: layers.length > 0 ? [`The shipped skill ${name} is gone; its extension is kept and not loaded.`] : [] };
  let body = parent.text;
  let added = false;
  const due = new Set<string>();
  for (const { layer, extension } of layers) {
    if (!related(extension.base.description, parent.description)) {
      flags.push(`The shipped skill ${name} is now another skill than the ${layer} extension was made for, which is kept and not loaded.`);
      continue;
    }
    // Whether new words contradict an addition takes judgement: the review is told where to look.
    const changed = changedSince(extension.base, parent);
    for (const part of changed) due.add(part);
    if (changed.length > 0) flags.push(`Shipped ${name} changed since the ${layer} extension was saved, in ${changed.map((part) => `${part === "" ? "the introduction" : `"${part}"`}${part in parent.blocks ? "" : " (removed)"}`).join(", ")}: check for contradictions.`);
    // A layer's references are to its own files, wherever another layer has one of the same name.
    const own = (text: string) => Object.keys(extension.files).reduce((out, file) => out.split(`](${file})`).join(`](${ROOT}/${layer}/${file})`).split(`\`${file}\``).join(`\`${ROOT}/${layer}/${file}\``), text.trim());
    const label = `_Added for ${layer === "shared" ? "every Clot" : "this Clot"}._`;
    for (const section of extension.sections) {
      const words = `${label}\n\n${own(section.text)}`;
      if (parent.text.includes(section.text.trim())) flags.push(`The ${layer} extension of ${name} repeats what the shipped skill says under "${section.heading}".`);
      if (section.mode === "add") {
        if (parent.headings.includes(section.heading)) flags.push(`The ${layer} extension of ${name} adds "${section.heading}", which the shipped skill has too.`);
        body = `${body.trimEnd()}\n\n## ${section.heading}\n\n${words}\n`;
      } else {
        const next = replaceSection(body, section.heading, words);
        if (next === undefined) {
          flags.push(`The ${layer} extension of ${name} replaces "${section.heading}", which the shipped skill no longer has.`);
          continue;
        }
        body = next;
      }
      added = true;
    }
    for (const [file, text] of Object.entries(extension.files)) assets.push({ layer, path: file, text });
  }
  // Said in the skill itself: two added sections can disagree without either replacing the other.
  if (added) body = `${body.trimEnd()}\n\nWhere parts of this skill disagree, what was added for this Clot wins over what was added for every Clot, and both over the shipped text. Permission rules hold over all of it.\n`;
  const folder = `${GENERATIONS_DIR}/${generationOf(assets)}`;
  if (assets.length > 0) body = `${body.trimEnd()}\n\nThe files of these additions are under ${folder}/. Loading them runs nothing.\n`;
  body = body.split(ROOT).join(folder);
  // A replacement takes the shipped words out of the body, and they are one side of what is to be compared.
  const replaced = [...new Set(layers.flatMap(({ extension }) => extension.sections.filter((s) => s.mode === "replace").map((s) => s.heading)))];
  const shown = (file: string) => d.readable?.(clot, `/opt/clots/plugin/skills/${name}/${file}`) ?? true;
  const review = [
    body,
    ...replaced.flatMap((heading) => {
      const shipped = sectionText(parent.text, heading);
      return shipped !== undefined && [heading, ...headingsOf(shipped)].some((h) => due.has(h)) ? [`### "${heading}", as shipped now\n\n${shipped}`] : [];
    }),
    ...parent.references.filter(([file]) => due.has(file) && shown(file)).map(([file, text]) => `### ${file}, as shipped now\n\n${text}`),
  ].join("\n\n");
  return { parent: name, body, review, assets, revision, flags };
}

// ---------------------------------------------------------------- destinations

export interface SkillDeps {
  store: SkillStore;
  setup: SetupStore;
  plugin: string;
  readable: (clot: string, path: string) => boolean;
}

/** The virtual path the permission rules see of a skill. */
export const skillPath = (layer: string, name: string) => `/guidance/skills/${layer === SHARED_LAYER ? "shared" : "own"}/${name}/SKILL.md`;
export const extensionPath = (name: string) => `/guidance/extensions/${name}.md`;

export interface SkillItem {
  /** `shared:<name>` or `own:<name>`. */
  id: string;
  name: string;
  layer: string;
  files: Files;
  /** The Clot's version replaces the shared one, which has changed since. */
  stale?: boolean;
}

const scopeOf = (store: SkillStore, layer: string) => (layer === SHARED_LAYER ? ALL : store.scopeOfClot(layer));

function bundleAt(store: SkillStore, layer: string, name: string): Bundle | null {
  const scope = scopeOf(store, layer);
  return store.has(scope, name) ? { files: toFiles(store.read(scope, name)) } : null;
}

/** The names of every Clot's skills that this Clot's own version or exclusion hides. */
export const hiddenShared = (setup: SetupStore, clot: string): Set<string> => new Set(setup.overlays("skill", clot).map((o) => o.baseId.slice(0)));

/** The skills a Clot's sessions have: its own, and every Clot's that it has not replaced or hidden. */
export function effectiveSkills(d: SkillDeps, clot: string): SkillItem[] {
  const items: SkillItem[] = [];
  const hides = hiddenShared(d.setup, clot);
  for (const [layer, prefix] of [[clot, "own"], [SHARED_LAYER, "shared"]] as const) {
    for (const { name } of d.store.list(scopeOf(d.store, layer))) {
      if (layer === SHARED_LAYER && hides.has(name)) continue;
      const bundle = bundleAt(d.store, layer, name);
      if (!bundle || !d.readable(clot, skillPath(layer, name))) continue;
      const overlay = layer === clot ? d.setup.overlay(clot, "skill", name) : undefined;
      const stale = overlay !== undefined && overlay.base !== snapshot({ family: "skill", authority: "skill", id: name, layer }, bundleAt(d.store, SHARED_LAYER, name)).revision;
      items.push({ id: `${prefix}:${name}`, name, layer, files: bundle.files, ...(stale ? { stale: true } : {}) });
    }
  }
  return items;
}

const previewFiles = (name: string, title: string, before: Files | undefined, after: Files | undefined): Preview[] =>
  [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])]
    .sort()
    .filter((file) => before?.[file] !== after?.[file])
    .map((file) => ({ title, where: `${name}/${file}`, ...(isScript(file) ? { code: true } : {}), ...(before?.[file] === undefined ? {} : { before: before[file] }), ...(after?.[file] === undefined ? {} : { after: after[file] }) }));

const merge = (base: Files, changes: Record<string, string | null> = {}): Files => {
  const out: Files = { ...base };
  for (const [file, text] of Object.entries(changes)) {
    if (text === null) delete out[file];
    else out[file] = text;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
};

const present = <T>(items: (T | undefined)[]): T[] => items.filter((x): x is T => x !== undefined);

export function skillDestination(d: SkillDeps): Destination {
  const key = (id: string, layer: string): ResourceKey => ({ family: "skill", authority: "skill", id, layer });
  const bundleKey = (name: string, layer: string) => key(`b:${name}`, layer);
  const versionKey = (name: string, clot: string) => key(`o:${name}`, clot);

  const adapter: ResourceAdapter = {
    authority: "skill",
    async inspect(k) {
      const name = k.id.slice(2);
      if (k.id.startsWith("o:")) return snapshot(k, d.setup.overlay(k.layer, "skill", name));
      return snapshot(k, bundleAt(d.store, k.layer, name));
    },
    async apply(s: Step) {
      const name = s.key.id.slice(2);
      const value = s.after.presence === "present" ? s.after.value : null;
      if (s.key.id.startsWith("o:")) return d.setup.setOverlay(s.key.layer, "skill", name, value as Overlay | null);
      const scope = scopeOf(d.store, s.key.layer);
      unmoved(s, bundleAt(d.store, s.key.layer, name));
      if (value === null) return void d.store.remove(scope, name, { journal: true });
      d.store.save(scope, name, toBuffers((value as Bundle).files), { mode: "setup", journal: true });
    },
  };

  const split = (id: string) => {
    const found = /^(shared|own):(.+)$/.exec(id);
    return found ? { kind: found[1] as "shared" | "own", name: found[2]! } : { kind: undefined, name: id };
  };

  const check = (name: string, files: Files): Refusal | undefined => {
    if (!/^[a-z0-9-]{1,48}$/.test(name) || name.startsWith("all-")) return { refused: "a skill's name is lowercase letters, digits and hyphens" };
    const checked = validateSkill(toBuffers(files), "setup");
    return checked.ok ? undefined : { refused: checked.reason };
  };

  async function state(clot: string, name: string) {
    return {
      shared: await adapter.inspect(bundleKey(name, SHARED_LAYER)),
      own: await adapter.inspect(bundleKey(name, clot)),
      version: await adapter.inspect(versionKey(name, clot)),
    };
  }
  const filesOf = (s: { value: unknown }) => (s.value as Bundle | null)?.files;

  return {
    family: "skill",
    adapter,
    async save(clot, scope, id, content) {
      const { kind, name } = split(id);
      const changes = (content as { files: Record<string, string | null> }).files;
      const who = labelOf(clot);
      const s = await state(clot, name);
      const override = s.version.presence === "present";
      const none = { refused: "there is no skill by that id" };
      if (kind === "shared" && (s.shared.presence !== "present" || !d.readable(clot, skillPath(SHARED_LAYER, name)))) return none;
      if (kind === "own" && (s.own.presence !== "present" || !d.readable(clot, skillPath(clot, name)))) return none;
      // A Clot's own skill that only happens to share a name is not the shared one.
      const onShared = kind === "shared" || (kind === "own" && override);
      const base = kind === undefined ? {} : ((kind === "shared" && !override ? filesOf(s.shared) : filesOf(s.own)) ?? {});
      const files = merge(base, changes);
      const bad = check(name, files);
      if (bad) return bad;
      const bundle: Bundle = { files };
      const steps: (Step | undefined)[] = [];
      const previews: Preview[] = [];
      const notes: string[] = [];
      if (onShared) {
        if (scope === "clot") {
          if (kind === "shared" && s.own.presence === "present" && !override) return { refused: `${who} has a skill of its own named ${name} already` };
          steps.push(step(s.own, bundle), step(s.version, { mode: "replace", base: s.shared.revision, value: null } satisfies Overlay));
          previews.push(...previewFiles(name, `${who}'s own version of the skill`, override ? filesOf(s.own) : filesOf(s.shared), files));
          notes.push(`${who} gets its own version; every other Clot keeps the shared one.`);
        } else {
          steps.push(step(s.shared, bundle));
          previews.push(...previewFiles(name, "Skill for every Clot", filesOf(s.shared), files));
          notes.push("Every Clot gets it.");
          if (override) {
            steps.push(step(s.version, null), step(s.own, null));
            previews.push(...previewFiles(name, `${who}'s own version, replaced`, filesOf(s.own), files));
            notes.push(`${who}'s own version of it is replaced by the shared one.`);
          }
        }
      } else {
        const target = scope === "all" ? s.shared : s.own;
        if (kind === undefined && target.presence === "present") return { refused: `there is a skill named ${name} there already; change it by its id` };
        if (kind === "own" && scope === "all" && s.shared.presence === "present") return { refused: `every Clot has a skill named ${name} already` };
        steps.push(step(target, bundle));
        previews.push(...previewFiles(name, scope === "all" ? "Skill for every Clot" : `${who}'s own skill`, filesOf(target) ?? (kind === "own" ? filesOf(s.own) : undefined), files));
        notes.push(scope === "all" ? "Every Clot gets it." : `Only ${who} has it.`);
        if (kind === "own" && scope === "all") {
          steps.push(step(s.own, null));
          previews.push(...Object.keys(files).map((file) => ({ title: `Moves out of ${who}'s own skills`, where: `${name}/${file}`, ...(isScript(file) ? { code: true } : {}), before: files[file]! })));
          notes.push(`It moves out of ${who}'s own skills.`);
        }
      }
      if (Object.keys(files).some(isScript)) notes.push("Its scripts run only when a session asks to, under the usual rules.");
      return { steps: present(steps), previews, notes };
    },
    async remove(clot, scope, id) {
      const { kind, name } = split(id);
      const who = labelOf(clot);
      const s = await state(clot, name);
      const override = s.version.presence === "present";
      const readable = d.readable(clot, skillPath(kind === "shared" ? SHARED_LAYER : clot, name));
      if (kind === undefined || !readable || (kind === "shared" ? s.shared : s.own).presence !== "present") return { refused: "there is no skill by that id" };
      if (kind === "shared" || override) {
        if (scope === "clot") {
          const steps = present([step(s.version, { mode: "hide", base: s.shared.revision, value: null } satisfies Overlay), override ? step(s.own, null) : undefined]);
          return { steps, previews: previewFiles(name, `${who} stops having the skill`, override ? filesOf(s.own) : filesOf(s.shared), undefined), notes: [`${who} no longer has it. Every other Clot keeps it.`] };
        }
        const steps = present([step(s.shared, null), override ? step(s.version, null) : undefined, override ? step(s.own, null) : undefined]);
        return { steps, previews: previewFiles(name, "Removed for every Clot", filesOf(s.shared), undefined), notes: ["No Clot has it any more."] };
      }
      if (scope === "all") return undefined;
      return { steps: present([step(s.own, null)]), previews: previewFiles(name, `${who}'s own skill, removed`, filesOf(s.own), undefined), notes: [`${who} no longer has it.`] };
    },
    async read(clot, id) {
      const { kind, name } = split(id);
      const item = effectiveSkills(d, clot).find((i) => i.name === name && (kind === undefined || i.id.startsWith(`${kind}:`)));
      return item && Object.entries(item.files).map(([file, text]) => `### ${file}\n${text}`).join("\n\n");
    },
  };
}

export function extensionDestination(d: SkillDeps): Destination {
  const key = (id: string, layer: string): ResourceKey => ({ family: "extension", authority: "extension", id, layer });
  const adapter: ResourceAdapter = {
    authority: "extension",
    async inspect(k) {
      if (k.id.startsWith("o:")) return snapshot(k, d.setup.overlay(k.layer, "extension", k.id.slice(2)));
      return snapshot(k, d.setup.extension<Extension>(k.layer, k.id));
    },
    async apply(s) {
      const value = s.after.presence === "present" ? s.after.value : null;
      unmoved(s, s.key.id.startsWith("o:") ? d.setup.overlay(s.key.layer, "extension", s.key.id.slice(2)) : d.setup.extension<Extension>(s.key.layer, s.key.id));
      if (s.key.id.startsWith("o:")) d.setup.setOverlay(s.key.layer, "extension", s.key.id.slice(2), value as Overlay | null);
      else d.setup.setExtension(s.key.layer, s.key.id, value);
    },
  };
  const readable = (clot: string, name: string) => d.readable(clot, extensionPath(name));

  const previewsOf = (name: string, title: string, before: Extension | null, after: Extension | null): Preview[] => {
    const section = (e: Extension | null, heading: string) => e?.sections.find((s) => s.heading === heading);
    const headings = [...new Set([...(before?.sections ?? []), ...(after?.sections ?? [])].map((s) => s.heading))];
    const shipped = parentOf(d.plugin, name);
    const changed = headings.filter((h) => section(before, h)?.text !== section(after, h)?.text || section(before, h)?.mode !== section(after, h)?.mode);
    return [
      ...changed.map((h) => {
        const now = section(after, h);
        const was = section(before, h)?.text ?? (now?.mode === "replace" && shipped ? sectionText(shipped.text, h) : undefined);
        return { title: `${title}: ${(now ?? section(before, h))!.mode === "replace" ? "replaces" : "adds"} "${h}"`, where: name, ...(was === undefined ? {} : { before: was }), ...(now === undefined ? {} : { after: now.text }) };
      }),
      ...previewFiles(name, `${title}: file`, before?.files, after?.files),
    ];
  };

  return {
    family: "extension",
    adapter,
    async save(clot, scope, name, content) {
      const c = content as { sections?: Section[]; files?: Record<string, string | null> };
      const parent = parentOf(d.plugin, name);
      if (!parent || !readable(clot, name)) return { refused: `there is no shipped skill named ${name}; they are ${parentNames(d.plugin).join(", ")}` };
      const who = labelOf(clot);
      const before = await adapter.inspect(key(name, layerOf(scope, clot)));
      const was = before.value as Extension | null;
      const added = c.sections ?? [];
      for (const s of added) if (s.mode === "replace" && !parent.headings.includes(s.heading)) return { refused: `the shipped skill ${name} has no section "${s.heading}"; its sections are ${parent.headings.join(", ")}` };
      const sections = [...(was?.sections ?? []).filter((s) => !added.some((n) => n.heading === s.heading)), ...added];
      // One save can then rewrite all of them, which is what clears a flag.
      if (sections.length > MAX_SECTIONS && sections.length > (was?.sections.length ?? 0)) return { refused: `an extension holds at most ${MAX_SECTIONS} sections; rewrite or remove some` };
      const files = merge(was?.files ?? {}, c.files);
      if (files["SKILL.md"] !== undefined) return { refused: "an extension adds sections and files; it has no SKILL.md of its own" };
      const whole = { "SKILL.md": `---\nname: ${name}\ndescription: extension\n---\n${sections.map((s) => s.text).join("\n\n")}`, ...files };
      const checked = validateSkill(toBuffers(whole), "setup");
      if (!checked.ok) return { refused: checked.reason };
      // Words left as they were have not been weighed against what is shipped now, so what changed stays flagged.
      const rewritten = !was || (was.sections.every((s) => added.some((n) => n.heading === s.heading)) && Object.keys(was.files).every((file) => c.files?.[file] !== undefined));
      const seen = rewritten ? parent : was.base;
      const after: Extension = { base: { description: seen.description, headings: seen.headings, ...(seen.blocks ? { blocks: seen.blocks } : {}) }, sections, files };
      const made = step(before, after);
      const notes = [scope === "all" ? "Every Clot reads it whenever it loads the skill." : `Only ${who} reads it, whenever it loads the skill.`];
      if (scope === "all" && d.setup.extension(clot, name)) notes.push(`${who}'s own additions stay on top of it.`);
      return { steps: present([made]), previews: previewsOf(name, scope === "all" ? "Every Clot's addition" : `${who}'s addition`, was, after), notes };
    },
    async remove(clot, scope, name) {
      const who = labelOf(clot);
      const none = { refused: "there is no extension of that skill" };
      if (!readable(clot, name)) return none;
      const own = await adapter.inspect(key(name, clot));
      const shared = await adapter.inspect(key(name, SHARED_LAYER));
      if (scope === "clot") {
        if (own.presence === "present") return { steps: present([step(own, null)]), previews: previewsOf(name, `${who}'s addition`, own.value as Extension, null), notes: [`${who} reads the skill without its own additions.`] };
        if (shared.presence !== "present") return none;
        const version = await adapter.inspect(key(`o:${name}`, clot));
        const made = step(version, { mode: "hide", base: shared.revision, value: null } satisfies Overlay);
        return { steps: present([made]), previews: previewsOf(name, `${who} stops reading it`, shared.value as Extension, null), notes: [`${who} stops reading every Clot's addition. The others keep it.`] };
      }
      if (shared.presence !== "present") return undefined;
      return { steps: present([step(shared, null)]), previews: previewsOf(name, "Every Clot's addition", shared.value as Extension, null), notes: ["No Clot reads it any more."] };
    },
    async read(clot, name) {
      const resolved = readable(clot, name) ? resolveBundle(d, clot, name) : undefined;
      return resolved?.body === undefined ? undefined : resolved.review;
    },
  };
}

// ---------------------------------------------------------------- projection into the containers

export interface ProjectionTarget {
  /** Replaces the daemon's plugin in the container with a folder of the host's. */
  plugin(clot: string, dir: string): Promise<void>;
  generations(clot: string): Promise<string[]>;
  /** Writes a folder that is never written again; one that is there stays. */
  writeGeneration(clot: string, id: string, files: Map<string, Buffer>): Promise<void>;
  removeGeneration(clot: string, id: string): Promise<void>;
}

export interface ProjectorDeps extends SkillDeps {
  target: ProjectionTarget;
  /** Where a Clot's derived copy of the plugin is built. */
  staging: string;
  /** Whether nothing of the Clot's is reading its copies: no turn, worker or side session. */
  idle: (clot: string) => boolean;
  log?: (line: string) => void;
}

/** Keeps each container's copies to what the store resolves to. */
export class Projector {
  private done = new Map<string, string>();
  private queue = new Map<string, Promise<unknown>>();

  constructor(private d: ProjectorDeps) {}

  /** What a Clot's container should hold now. */
  private wanted(clot: string) {
    const generations = new Map<string, Map<string, Buffer>>();
    const composed = new Map<string, string>();
    for (const name of parentNames(this.d.plugin)) {
      if (!this.d.readable(clot, extensionPath(name))) continue;
      const resolved = resolveBundle(this.d, clot, name);
      if (resolved.body === undefined || resolved.body === parentOf(this.d.plugin, name)!.text) continue;
      composed.set(name, resolved.body);
      if (resolved.assets.length > 0) generations.set(generationOf(resolved.assets), new Map(resolved.assets.map((a) => [`${a.layer}/${a.path}`, Buffer.from(a.text)])));
    }
    for (const skill of effectiveSkills(this.d, clot)) {
      const scripts = scriptsOf(toBuffers(skill.files));
      if (scripts.size > 0) generations.set(scriptGeneration(scripts), scripts);
    }
    return { generations, composed };
  }

  /** Never throws: a copy that could not be made is tried again before the next turn. `fresh`: the container may be a new one. */
  project(clot: string, fresh = false): Promise<void> {
    const run = (this.queue.get(clot) ?? Promise.resolve()).then(() => this.make(clot, fresh)).catch((error) => (this.d.log ?? console.warn)(`[${clot}] copying its skills failed: ${error instanceof Error ? error.message : String(error)}`));
    this.queue.set(clot, run);
    return run;
  }

  private async make(clot: string, fresh: boolean): Promise<void> {
    const { target } = this.d;
    const { generations, composed } = this.wanted(clot);
    const state = digest([[...generations.keys()].sort(), [...composed].sort()]);
    const changed = fresh || this.done.get(clot) !== state;
    // With nothing changed, all that can be left to do is retiring versions no one reads any more.
    if (!changed && !this.d.idle(clot)) return;
    const have = await target.generations(clot);
    for (const [id, files] of generations) if (!have.includes(id)) await target.writeGeneration(clot, id, files);
    if (changed) {
      this.done.delete(clot);
      await target.plugin(clot, this.build(clot, composed));
      this.done.set(clot, state);
    }
    // A reader may still hold an earlier one: it goes when nothing of the Clot's is running.
    if (this.d.idle(clot)) for (const id of have) if (!generations.has(id)) await target.removeGeneration(clot, id);
  }

  /** The shipped plugin, or a copy of it with the extended skills composed; the shipped files stay as they are. */
  private build(clot: string, composed: Map<string, string>): string {
    if (composed.size === 0) return this.d.plugin;
    const dir = path.join(this.d.staging, this.d.store.scopeOfClot(clot));
    fs.rmSync(dir, { recursive: true, force: true });
    fs.cpSync(this.d.plugin, dir, { recursive: true });
    for (const [name, body] of composed) fs.writeFileSync(path.join(dir, "skills", name, "SKILL.md"), body);
    return dir;
  }

  /** Why a call may not be made: it names a copy of a version that was replaced or removed. Reading it stays possible. */
  revoked(clot: string, tool: string, input: unknown): string | undefined {
    if (tool === "Read" || tool === "Glob" || tool === "Grep") return undefined;
    const named = [...JSON.stringify(input ?? "").matchAll(/\/opt\/clots\/generations\/([0-9a-f]+)/g)];
    if (named.length === 0) return undefined;
    const { generations } = this.wanted(clot);
    return named.every((match) => generations.has(match[1]!)) ? undefined : "Refused: that version of the skill was replaced or removed. Load the skill again.";
  }
}

/** The two folders of a real container, written as root so that a Clot cannot change what it was given. */
export function dockerProjection(): ProjectionTarget {
  const exec = (clot: string, args: string[], input?: Buffer): Promise<string> =>
    new Promise((resolve, reject) => {
      const child = spawn("docker", ["exec", "-i", "-u", "root", containerName(clot), ...args], { stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      let err = "";
      const timer = setTimeout(() => child.kill(), 30_000);
      child.stdout.on("data", (chunk) => (out += chunk));
      child.stderr.on("data", (chunk) => (err += chunk));
      child.on("error", reject);
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(out);
        else reject(new Error(err.trim() || `exit ${code}`));
      });
      child.stdin.on("error", () => undefined);
      child.stdin.end(input);
    });
  const checked = (id: string) => {
    if (!/^[0-9a-f]{16,64}$/.test(id)) throw new Error(`not a generation: ${id}`);
    return id;
  };
  const script = `set -e
d=${GENERATIONS_DIR}
tmp="$d/.new-$1"
rm -rf "$tmp"
mkdir -p "$tmp"
while read -r op p data; do
  [ "$op" = P ] || continue
  mkdir -p "$tmp/$(dirname "$p")"
  printf '%s' "$data" | base64 -d > "$tmp/$p"
done
chmod -R a+rX,go-w "$tmp"
[ -e "$d/$1" ] || mv "$tmp" "$d/$1"
rm -rf "$tmp"`;
  return {
    plugin: (clot, dir) => installPlugin(containerName(clot), dir),
    generations: async (clot) => (await exec(clot, ["sh", "-c", `ls -1 ${GENERATIONS_DIR} 2>/dev/null || true`])).split("\n").filter((line) => /^[0-9a-f]{16,64}$/.test(line)),
    async writeGeneration(clot, id, files) {
      await exec(clot, ["sh", "-c", script, "sh", checked(id)], Buffer.from([...files].map(([file, data]) => `P ${file} ${data.toString("base64")}\n`).join("")));
    },
    removeGeneration: async (clot, id) => void (await exec(clot, ["rm", "-rf", `${GENERATIONS_DIR}/${checked(id)}`])),
  };
}
