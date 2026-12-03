import path from "node:path";
import { componentPaths, declaredFeatures, declaredPaths, emptyKind, excludedFiles, IMPORT_LIMITS, isSafeRelativePath, PLUGIN_VERSION } from "@clots/ui-api-schemas";
import { parse, parseDocument, isMap, isScalar } from "yaml";
import { hashOf } from "../browser/teach/skills.js";

/**
 * Builds what a Clot's session loads of a plugin: an allow-list copy of its skills, agents and commands with a plugin.json of
 * name, version and description. Hooks, MCP servers, monitors, LSP servers, `bin/` and everything else stay out. A fetched
 * plugin, an upload and the daemon-made plugins of loose items all go through it, so one set of rules holds for all of them.
 */

/** The file of a copy that holds its hash: the container's copy is compared with it. */
export const HASH_FILE = ".clots-hash";
const MANIFEST = ".claude-plugin/plugin.json";

export type ComponentType = "skill" | "agent" | "command";

export interface PluginContent {
  type: ComponentType;
  name: string;
  description: string;
}

export interface BuiltPlugin {
  files: Map<string, Buffer>;
  version: string;
  description: string;
  hash: string;
  features: { hooks: string[]; mcp: string[] };
  contents: PluginContent[];
  empty?: "only-hooks" | "nothing";
}

/** The frontmatter keys that would let a skill, agent or command run commands, add servers or lift the lock. */
const REFUSED_KEYS = ["hooks", "mcpServers", "permissionMode"];
const REFUSED_LINE = new RegExp(`^\\s*["']?(${REFUSED_KEYS.join("|")})["']?\\s*:`, "m");
/** A frontmatter block with its marks on lines of their own. */
const FRONT = /^---[ \t]*\r?\n([\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;
/** As loosely as Claude Code may read one: the block ends at the first `---` wherever it stands. */
const LOOSE_FRONT = /^---\s*\n([\s\S]*?)---/;

const record = (value: unknown): Record<string, unknown> | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);

function json(files: Map<string, Buffer>, file: string): unknown {
  const data = files.get(file);
  if (!data) return undefined;
  try {
    return JSON.parse(data.toString("utf8").replace(/^﻿/, ""));
  } catch {
    return undefined;
  }
}

/** The frontmatter of a markdown file as a value, or undefined when it has none or it cannot be read. */
export function frontmatterOf(text: string): unknown {
  const match = FRONT.exec(text.replace(/^﻿/, "").replace(/\r\n/g, "\n"));
  if (!match) return undefined;
  try {
    return parse(match[1] ?? "", { merge: true });
  } catch {
    return undefined;
  }
}

/** Whether any reading of the frontmatter would still find a refused key. */
function stillHolds(text: string): boolean {
  const normal = text.replace(/\r\n/g, "\n");
  const loose = LOOSE_FRONT.exec(normal);
  const strict = FRONT.exec(normal);
  for (const block of [loose?.[1], strict?.[1]]) {
    if (block === undefined) continue;
    let value: unknown;
    try {
      value = parse(block, { merge: true });
    } catch {
      if (REFUSED_LINE.test(block)) return true;
      continue;
    }
    const keys = record(value);
    if (keys ? REFUSED_KEYS.some((key) => key in keys) : REFUSED_LINE.test(block)) return true;
  }
  return false;
}

/** The file with the refused keys taken out of its frontmatter; undefined when it cannot be made safe, so it is left out. */
function stripFrontmatter(data: Buffer): Buffer | undefined {
  const text = data.toString("utf8").replace(/^﻿/, "");
  const match = FRONT.exec(text);
  let out = text;
  if (match) {
    const block = match[1] ?? "";
    const document = parseDocument(block.replace(/\r\n/g, "\n"));
    if (document.errors.length > 0 || !isMap(document.contents)) {
      if (REFUSED_LINE.test(block)) return undefined;
    } else if (document.contents.items.some((pair) => REFUSED_KEYS.includes(String(isScalar(pair.key) ? pair.key.value : pair.key)))) {
      for (const key of REFUSED_KEYS) document.delete(key);
      try {
        const kept = isMap(document.contents) && document.contents.items.length > 0 ? String(document) : "";
        out = `---\n${kept}---\n${text.slice(match[0].length)}`;
      } catch {
        return undefined;
      }
    }
  }
  if (stillHolds(out)) return undefined;
  return out === text ? data : Buffer.from(out, "utf8");
}

/** A script's line ends as a shell reads them. */
function unixScript(data: Buffer): Buffer {
  return data.subarray(0, 2).toString("latin1") === "#!" ? Buffer.from(data.toString("latin1").replace(/\r\n/g, "\n"), "latin1") : data;
}

/** Re-roots one declared folder or file under `kind`, giving [path in the copy, input path] pairs. */
function placed(kind: "skills" | "agents" | "commands", root: string, files: string[]): [string, string][] {
  const base = path.posix.basename(root);
  if (kind === "skills") {
    const inside = files.filter((file) => file.startsWith(`${root}/`)).map((file) => ({ file, rel: file.slice(root.length + 1) }));
    // The path names one skill's folder.
    if (root !== kind && inside.some(({ rel }) => rel === "SKILL.md")) return inside.map(({ file, rel }) => [`skills/${base}/${rel}`, file]);
    const skills = new Set(inside.filter(({ rel }) => /^[^/]+\/SKILL\.md$/.test(rel)).map(({ rel }) => rel.split("/")[0]!));
    return inside.filter(({ rel }) => rel.includes("/") && skills.has(rel.split("/")[0]!)).map(({ file, rel }) => [`skills/${rel}`, file]);
  }
  // A path may name one file.
  if (files.includes(root)) return root.endsWith(".md") ? [[`${kind}/${base}`, root]] : [];
  return files.filter((file) => file.startsWith(`${root}/`) && file.endsWith(".md")).map((file) => [`${kind}/${file.slice(root.length + 1)}`, file]);
}

const megabytes = (bytes: number) => `${bytes / (1024 * 1024)} MB`;

/** Throws when a file or a skill folder of the copy is over its limit, or the copy is over the plugin's. */
function checkSizes(files: Map<string, Buffer>, unlimited: boolean): void {
  let total = 0;
  const skills = new Map<string, { bytes: number; files: number }>();
  for (const [file, data] of files) {
    if (data.length > IMPORT_LIMITS.fileBytes) throw new Error(`${file} is over ${megabytes(IMPORT_LIMITS.fileBytes)}.`);
    total += data.length;
    const skill = /^skills\/([^/]+)\//.exec(file)?.[1];
    if (skill === undefined) continue;
    const sum = skills.get(skill) ?? { bytes: 0, files: 0 };
    skills.set(skill, { bytes: sum.bytes + data.length, files: sum.files + 1 });
  }
  for (const [name, sum] of skills) {
    if (sum.files > IMPORT_LIMITS.skillFiles) throw new Error(`The skill ${name} has more than ${IMPORT_LIMITS.skillFiles} files.`);
    if (sum.bytes > IMPORT_LIMITS.skillBytes) throw new Error(`The skill ${name} is over ${megabytes(IMPORT_LIMITS.skillBytes)}.`);
  }
  if (!unlimited && total > IMPORT_LIMITS.pluginBytes) throw new Error(`The plugin is over ${megabytes(IMPORT_LIMITS.pluginBytes)}.`);
}

/** `unlimited` is for the daemon-made plugins, which hold many loose items: each keeps its own limits, the total is not one plugin's. */
export function buildPlugin(i: { name: string; version?: string; description?: string; files: Map<string, Buffer>; entry?: unknown; unlimited?: boolean }): BuiltPlugin {
  for (const file of i.files.keys()) if (!isSafeRelativePath(file)) throw new Error(`A file path is not allowed: ${file.slice(0, 80)}`);
  const manifest = record(json(i.files, MANIFEST));
  const entry = record(i.entry);
  const { kept } = excludedFiles([...i.files].map(([file, data]) => ({ path: file, ...(file === ".gitignore" || file.endsWith("/.gitignore") ? { text: data.toString("utf8") } : {}) })));

  // A file that declares MCP servers or hooks is no part of the copy, wherever it stands: it can hold keys.
  const declaring = new Set([manifest, entry].flatMap((from) => [...declaredPaths(from?.mcpServers), ...declaredPaths(from?.hooks)]));
  const copyable = kept.filter((file) => !declaring.has(file));

  // Re-rooted under the default folders; a clash keeps the default folder's file, which is read first.
  const roots = componentPaths(manifest, entry);
  const chosen = new Map<string, Buffer>();
  for (const kind of ["skills", "agents", "commands"] as const) {
    for (const root of roots[kind]) for (const [target, source] of placed(kind, root, copyable)) if (!chosen.has(target) && isSafeRelativePath(target)) chosen.set(target, i.files.get(source)!);
  }

  const frontmatters: unknown[] = [];
  const copy = new Map<string, Buffer>();
  const dropped: string[] = [];
  for (const [file, data] of [...chosen].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!/^skills\/[^/]+\/SKILL\.md$|^(agents|commands)\//.test(file)) {
      copy.set(file, unixScript(data));
      continue;
    }
    frontmatters.push(frontmatterOf(data.toString("utf8")));
    const safe = stripFrontmatter(data);
    if (safe !== undefined) copy.set(file, safe);
    else if (file.startsWith("skills/")) dropped.push(path.posix.dirname(file));
  }
  // A skill whose SKILL.md was left out is no skill: the folder goes with it.
  for (const file of [...copy.keys()]) if (dropped.some((folder) => file.startsWith(`${folder}/`))) copy.delete(file);
  checkSizes(copy, i.unlimited ?? false);

  // The files that declare what is left out: the default ones, and those the manifest or the entry names.
  const referenced = (kind: "mcpServers" | "hooks", defaultFile: string) => [...new Set([defaultFile, ...declaredPaths(manifest?.[kind]), ...declaredPaths(entry?.[kind])])].map((file) => json(i.files, file));
  const features = declaredFeatures({ manifest, entry, mcpJson: referenced("mcpServers", ".mcp.json"), hooksJson: referenced("hooks", "hooks/hooks.json"), frontmatters });

  const contents: PluginContent[] = [];
  for (const [file, data] of copy) {
    const found = /^skills\/([^/]+)\/SKILL\.md$/.exec(file) ?? /^(?:agents|commands)\/(.+)\.md$/.exec(file);
    if (!found) continue;
    const description = record(frontmatterOf(data.toString("utf8")))?.description;
    contents.push({ type: file.startsWith("skills/") ? "skill" : file.startsWith("agents/") ? "agent" : "command", name: found[1]!, description: typeof description === "string" ? description.replace(/\s+/g, " ").trim() : "" });
  }
  const order: Record<ComponentType, number> = { skill: 0, agent: 1, command: 2 };
  contents.sort((a, b) => order[a.type] - order[b.type] || a.name.localeCompare(b.name));

  const text = (value: unknown) => (typeof value === "string" && value.trim() !== "" ? value.trim() : undefined);
  const description = text(i.description) ?? text(manifest?.description) ?? text(entry?.description) ?? "";
  const plugin = (version: string) => Buffer.from(`${JSON.stringify({ name: i.name, version, description }, null, 2)}\n`, "utf8");
  // The version is left out of the hash: a plugin whose version moves with every marketplace commit is not new each day.
  const hash = hashOf(new Map([...copy, [MANIFEST, plugin("")]]));
  const declared = [i.version, text(manifest?.version), text(entry?.version)].find((v) => v !== undefined && v !== "unknown");
  const version = declared !== undefined && PLUGIN_VERSION.test(declared) ? declared : hash.slice(0, 12);

  const files = new Map<string, Buffer>([[MANIFEST, plugin(version)], ...copy, [HASH_FILE, Buffer.from(hash)]]);
  const empty = emptyKind([...copy.keys()], features.hooks.length > 0);
  return { files, version, description, hash, features, contents, ...(empty ? { empty } : {}) };
}
