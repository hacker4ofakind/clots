import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { slugOf } from "../../clot-name.js";
import { frontMatter } from "../../memory-index.js";

/** A taught skill's folder holds at most this much. */
export const MAX_SKILL_BYTES = 200 * 1024;
const SKILL_NAME = /^[a-z0-9-]{1,48}$/;
const SCOPE = /^(_?[a-z0-9-]{1,40})$/;
const FILE_PATH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+){0,2}$/;
/** The scope of the skills every Clot has. */
export const ALL = "all";
/** Taught skills are copied into a container as `taught-<name>` (a Clot's own) or `taught-all-<name>` (every Clot's). */
export const OWN_PREFIX = "taught-";
export const ALL_PREFIX = "taught-all-";

/** A name made safe: lowercase letters, digits and hyphens, at most 48. Empty when nothing is left. */
export function slugSkillName(name: string): string {
  return name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
}

export type SkillCheck = { ok: true; name: string; description: string; skillMd: string } | { ok: false; reason: string };

/**
 * `teach`, the default, keeps Markdown only. `setup` also takes scripts and other text, for a change whose whole manifest the
 * user reads on a card.
 */
export type SkillMode = "teach" | "setup";

/** How many files a bundle may hold. */
const MAX_FILES = 40;
/** Front matter keys that would let a skill run things, add servers or grant itself tools. */
const REFUSED_KEYS = ["hooks", "mcpServers", "permissionMode", "allowed-tools", "allowedTools", "tools"];
/** A front matter block with its marks on lines of their own, and as loosely as one may be read: ending at the first `---`. */
const FRONT_BLOCKS = [/^---[ \t]*\n([\s\S]*?\n)?---[ \t]*(?:\n|$)/, /^---\s*\n([\s\S]*?)---/];
/**
 * Anything Claude Code might run when the skill is loaded: `!` before a backtick wherever it stands, or a fenced block marked
 * with `!`. Wider than what is run, so that no way of writing it slips past.
 */
const INLINE_RUN = /!`|^[ \t]*(`{3,}|~{3,})[ \t]*!/m;

/**
 * Why a file's front matter cannot be kept. It is read as YAML, as the loader reads it: quoting, flow mappings and escapes
 * say the same keys. A block that cannot be read, or is not a mapping, is refused rather than guessed at.
 */
function frontProblem(text: string): string | undefined {
  const normal = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  for (const pattern of FRONT_BLOCKS) {
    const found = pattern.exec(normal);
    if (!found) continue;
    let value: unknown;
    try {
      value = parseYaml(found[1] ?? "", { merge: true });
    } catch {
      return "has front matter that cannot be read";
    }
    if (value === null || value === undefined) continue;
    if (typeof value !== "object" || Array.isArray(value)) return "has front matter that is not a list of fields";
    if (REFUSED_KEYS.some((key) => Object.hasOwn(value as object, key))) return "asks for hooks or tools in its front matter";
  }
  return undefined;
}
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Why a bundle's file may not be kept, beyond what every mode refuses. */
function setupProblem(files: Map<string, Buffer>): string | undefined {
  if (files.size > MAX_FILES) return `The skill folder holds more than ${MAX_FILES} files.`;
  const names = new Set<string>();
  for (const [file, data] of files) {
    const folded = file.toLowerCase();
    if (names.has(folded)) return `Two files differ only in capitals: ${file}.`;
    names.add(folded);
    if (folded === "hooks.json" || folded.startsWith("hooks/")) return "A skill cannot bring hooks.";
    let text: string;
    try {
      text = utf8.decode(data);
    } catch {
      return `${file} is not a UTF-8 text file.`;
    }
    if (text.includes("\u0000")) return `${file} is not a text file.`;
    if (!file.endsWith(".md")) continue;
    const front = frontProblem(text);
    if (front !== undefined) return `${file} ${front}.`;
    if (INLINE_RUN.test(text)) return `${file} holds a command that would run when it is loaded.`;
  }
  // A link to a file the bundle does not hold would dangle.
  for (const [file, data] of files) {
    if (!file.endsWith(".md")) continue;
    for (const match of data.toString("utf8").matchAll(/\]\((?!https?:|mailto:|#|\/)([^)\s#]+)[^)]*\)/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), match[1]!));
      if (!files.has(target)) return `${file} links to ${match[1]}, which is not in the skill.`;
    }
  }
  return undefined;
}

/**
 * Whether a folder can be saved as a skill: `SKILL.md` with a name and a description in its front matter, plus any more `.md` files,
 * at most 200 KB all told. The reason is what the Teach card says.
 */
export function validateSkill(files: Map<string, Buffer>, mode: SkillMode = "teach"): SkillCheck {
  let total = 0;
  for (const [file, data] of files) {
    if (!FILE_PATH.test(file) || file.split("/").some((part) => part === "." || part === "..")) return { ok: false, reason: `The skill folder holds a file it should not: ${file.slice(0, 80)}.${mode === "teach" ? " Only .md files are kept." : ""}` };
    if (mode === "teach" && !file.endsWith(".md")) return { ok: false, reason: `The skill folder holds ${file}, which is not a .md file. Only .md files are kept.` };
    total += data.length;
  }
  if (mode === "setup") {
    const problem = setupProblem(files);
    if (problem !== undefined) return { ok: false, reason: problem };
  }
  if (total > MAX_SKILL_BYTES) return { ok: false, reason: "The skill folder is over 200 KB." };
  const skill = files.get("SKILL.md");
  if (!skill) return { ok: false, reason: "The skill folder has no SKILL.md." };
  const skillMd = skill.toString("utf8");
  const { name, description } = frontMatter(skillMd);
  if (name === undefined || description === undefined) return { ok: false, reason: "SKILL.md needs a name and a description in its front matter." };
  const slug = slugSkillName(name);
  if (slug === "") return { ok: false, reason: "The skill's name has no letters or digits." };
  return { ok: true, name: slug, description, skillMd };
}

/** Taught skills on disk: `<root>/<scope>/<name>/`, scope being a Clot's slug or `all`. Every path is checked to stay inside the root. */
export class SkillStore {
  private root: string;
  /** Whether a change across formats holds the skill: Teach, sharing and Settings then leave it. */
  held?: (scope: string, name: string) => boolean;

  constructor(root: string) {
    this.root = path.resolve(root);
    this.recover();
  }

  /** A stop in the middle of a swap: the bundle that stood aside comes back, and what was staged goes. */
  recover(): void {
    if (!fs.existsSync(this.root)) return;
    for (const scope of fs.readdirSync(this.root)) {
      const base = path.join(this.root, scope);
      if (!fs.statSync(base).isDirectory()) continue;
      // What stood aside is looked at first: it is what comes back when the new one is not in place.
      for (const entry of fs.readdirSync(base).sort((a, b) => Number(b.endsWith(".old")) - Number(a.endsWith(".old")))) {
        const found = /^\.([a-z0-9-]{1,48})\.tmp-[0-9a-f]+(\.old)?$/.exec(entry);
        if (!found) continue;
        const dir = path.join(base, found[1]!);
        if (found[2] && !fs.existsSync(dir)) fs.renameSync(path.join(base, entry), dir);
        else fs.rmSync(path.join(base, entry), { recursive: true, force: true });
      }
    }
  }

  /** A Clot's scope: its slug, except that a Clot named "all" must not share the folder of every Clot. */
  scopeOfClot(clot: string): string {
    const slug = slugOf(clot);
    return slug === ALL ? "_all" : slug;
  }

  private scopeDir(scope: string): string {
    if (scope !== ALL && !SCOPE.test(scope)) throw new Error(`not a skill scope: ${scope}`);
    return path.join(this.root, scope);
  }

  private dirOf(scope: string, name: string): string {
    const base = this.scopeDir(scope);
    if (!SKILL_NAME.test(name)) throw new Error(`not a skill name: ${name}`);
    const dir = path.join(base, name);
    if (!dir.startsWith(base + path.sep)) throw new Error(`not a skill name: ${name}`);
    return dir;
  }

  has(scope: string, name: string): boolean {
    return fs.existsSync(path.join(this.dirOf(scope, name), "SKILL.md"));
  }

  /** The names and descriptions of one scope's skills, by name. */
  list(scope: string): { name: string; description: string }[] {
    const base = this.scopeDir(scope);
    if (!fs.existsSync(base)) return [];
    return fs
      .readdirSync(base, { withFileTypes: true })
      .filter((d) => d.isDirectory() && SKILL_NAME.test(d.name))
      .map((d) => {
        let description = "";
        try {
          description = frontMatter(fs.readFileSync(path.join(base, d.name, "SKILL.md"), "utf8")).description ?? "";
        } catch {
          // A folder with no readable SKILL.md is listed with no description.
        }
        return { name: d.name, description };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The scopes that hold any skill, `all` first. */
  scopes(): string[] {
    if (!fs.existsSync(this.root)) return [];
    const found = fs
      .readdirSync(this.root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && (d.name === ALL || SCOPE.test(d.name)) && this.list(d.name).length > 0)
      .map((d) => d.name);
    return found.sort((a, b) => (a === ALL ? -1 : b === ALL ? 1 : a.localeCompare(b)));
  }

  read(scope: string, name: string): Map<string, Buffer> {
    const dir = this.dirOf(scope, name);
    const out = new Map<string, Buffer>();
    const walk = (rel: string): void => {
      for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
        const next = rel === "" ? entry.name : `${rel}/${entry.name}`;
        if (entry.isDirectory()) walk(next);
        else if (entry.isFile()) out.set(next, fs.readFileSync(path.join(dir, next)));
      }
    };
    walk("");
    return out;
  }

  private free(scope: string, name: string): void {
    if (this.held?.(scope, name)) throw new Error("a change to that skill is being made just now");
  }

  /** Writes a validated folder, replacing the skill of that name in one rename. `journal` is the writer that holds it. */
  save(scope: string, name: string, files: Map<string, Buffer>, o: { mode?: SkillMode; journal?: boolean } = {}): void {
    const dir = this.dirOf(scope, name);
    if (scope !== ALL && name.startsWith("all-")) throw new Error("a Clot's own skill name cannot start with all-");
    if (!o.journal) this.free(scope, name);
    const check = validateSkill(files, o.mode);
    if (!check.ok) throw new Error(check.reason);
    const tmp = path.join(path.dirname(dir), `.${name}.tmp-${randomBytes(4).toString("hex")}`);
    fs.mkdirSync(tmp, { recursive: true });
    try {
      for (const [file, data] of files) {
        const target = path.join(tmp, file);
        if (!target.startsWith(tmp + path.sep)) throw new Error(`not a skill file: ${file}`);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, data);
      }
      // The old one stands aside until the new one is in place, so a stop between leaves one of them.
      const old = `${tmp}.old`;
      if (fs.existsSync(dir)) fs.renameSync(dir, old);
      try {
        fs.renameSync(tmp, dir);
      } catch (error) {
        if (fs.existsSync(old)) fs.renameSync(old, dir);
        throw error;
      }
      fs.rmSync(old, { recursive: true, force: true });
    } catch (error) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw error;
    }
  }

  remove(scope: string, name: string, o: { journal?: boolean } = {}): boolean {
    const dir = this.dirOf(scope, name);
    if (!o.journal) this.free(scope, name);
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }

  /** A Clot's skill becomes every Clot's. Refused when `all` already has that name. */
  moveToAll(scope: string, name: string): { ok: true } | { ok: false; reason: string } {
    if (scope === ALL) return { ok: false, reason: "that skill is already every Clot's" };
    const from = this.dirOf(scope, name);
    if (!fs.existsSync(from)) return { ok: false, reason: "that skill no longer exists" };
    this.free(scope, name);
    this.free(ALL, name);
    const to = this.dirOf(ALL, name);
    if (fs.existsSync(to)) return { ok: false, reason: `every Clot already has a skill named ${name}` };
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
    return { ok: true };
  }
}

/** A folder's fingerprint: the lines `sha256sum` prints for its files in byte order of path, hashed again. The container computes the same. */
export function hashOf(files: Map<string, Buffer>): string {
  const lines = [...files]
    .map(([file, data]) => `${createHash("sha256").update(data).digest("hex")}  ./${file}`)
    .sort((a, b) => (a.slice(66) < b.slice(66) ? -1 : a.slice(66) > b.slice(66) ? 1 : 0));
  return createHash("sha256").update(lines.map((l) => `${l}\n`).join("")).digest("hex");
}

/** The `taught-*` folders of one Clot's `~/.claude/skills`. */
export interface SkillFolders {
  /** Each `taught-*` folder and its fingerprint. */
  hashes(clot: string): Promise<Map<string, string>>;
  write(clot: string, folder: string, files: Map<string, Buffer>): Promise<void>;
  remove(clot: string, folder: string): Promise<void>;
}

export interface TaughtSkillsDeps {
  store: SkillStore;
  /** What a Clot's own version or exclusion hides of every Clot's skills, by name. */
  hidden?: (clot: string) => Set<string>;
  /** Whether the Clot's permission rules let it read a skill; `shared` is one of every Clot's. */
  readable?: (clot: string, name: string, shared: boolean) => boolean;
  /** What of a bundle goes into the skills folder: scripts live apart, in an immutable folder of their own. */
  project?: (files: Map<string, Buffer>) => Map<string, Buffer>;
  /** A Clot's scope in the store. */
  scopeOf(clot: string): string;
  folders(clot: string): SkillFolders;
  log?(line: string): void;
}

/**
 * Copies the taught skills into a Clot's container before its turns, as the global memories are: its own as `taught-<name>`,
 * every Clot's as `taught-all-<name>`, and removes `taught-*` folders the store no longer has. The daemon's copy wins.
 */
export class TaughtSkills {
  private queue = new Map<string, Promise<unknown>>();

  constructor(private d: TaughtSkillsDeps) {}

  /** Never throws: a failed copy is tried again before the next turn. */
  beforeTurn(clot: string): Promise<void> {
    const run = (this.queue.get(clot) ?? Promise.resolve()).then(() => this.sync(clot)).catch((error) => (this.d.log ?? console.error)(`[${clot}] copying taught skills failed: ${error instanceof Error ? error.message : String(error)}`));
    this.queue.set(clot, run);
    return run;
  }

  private async sync(clot: string): Promise<void> {
    const { store } = this.d;
    const want = new Map<string, Map<string, Buffer>>();
    const project = this.d.project ?? ((files: Map<string, Buffer>) => files);
    const hidden = this.d.hidden?.(clot) ?? new Set<string>();
    const readable = (name: string, shared: boolean) => this.d.readable?.(clot, name, shared) ?? true;
    for (const s of store.list(this.d.scopeOf(clot))) if (readable(s.name, false)) want.set(`${OWN_PREFIX}${s.name}`, project(store.read(this.d.scopeOf(clot), s.name)));
    for (const s of store.list(ALL)) if (!hidden.has(s.name) && readable(s.name, true)) want.set(`${ALL_PREFIX}${s.name}`, project(store.read(ALL, s.name)));
    const folders = this.d.folders(clot);
    const have = await folders.hashes(clot);
    // What is gone or may not be read any more goes first: a copy that cannot be written must not leave it in place.
    const gone = await Promise.allSettled([...have.keys()].filter((folder) => folder.startsWith(OWN_PREFIX) && !want.has(folder)).map((folder) => folders.remove(clot, folder)));
    for (const [folder, files] of want) {
      if (have.get(folder) === hashOf(files)) continue;
      try {
        await folders.write(clot, folder, files);
      } catch (error) {
        // The copy there says what is no longer approved: it goes rather than stands in.
        await folders.remove(clot, folder).catch(() => undefined);
        throw error;
      }
    }
    const kept = gone.find((one) => one.status === "rejected");
    if (kept) throw kept.reason;
  }
}

const SKILLS_DIR = "/home/clot/.claude/skills";

const HASH_SCRIPT = `d="${SKILLS_DIR}"
[ -d "$d" ] || exit 0
cd "$d" || exit 1
for f in taught-*; do
  [ -d "$f" ] || continue
  h=$(cd "$f" && find . -type f | LC_ALL=C sort | xargs -r sha256sum | sha256sum | cut -d' ' -f1) || exit 1
  echo "$f $h"
done
exit 0`;

/** Reads `P <path> <base64>` lines from stdin into a temporary folder, then swaps it in for `$1`. */
const WRITE_SCRIPT = `set -e
d="${SKILLS_DIR}"
mkdir -p "$d"
tmp="$d/.$1.tmp"
rm -rf "$tmp"
mkdir -p "$tmp"
while read -r op p data; do
  [ "$op" = P ] || continue
  mkdir -p "$tmp/$(dirname "$p")"
  printf '%s' "$data" | base64 -d > "$tmp/$p"
done
rm -rf "$d/$1"
mv "$tmp" "$d/$1"`;

const FOLDER = /^taught-[a-z0-9-]{1,60}$/;

/** `~/.claude/skills` in a Clot's container, through `docker exec` as the container's own user. */
export class DockerSkillFolders implements SkillFolders {
  constructor(private exec: (clot: string, args: string[], input?: Buffer) => Promise<string>) {}

  async hashes(clot: string): Promise<Map<string, string>> {
    const out = await this.exec(clot, ["sh", "-c", HASH_SCRIPT]);
    const map = new Map<string, string>();
    for (const line of out.split("\n")) {
      const [folder, hash] = line.split(" ");
      if (folder && hash && FOLDER.test(folder)) map.set(folder, hash);
    }
    return map;
  }

  async write(clot: string, folder: string, files: Map<string, Buffer>): Promise<void> {
    if (!FOLDER.test(folder)) throw new Error(`not a taught skill folder: ${folder}`);
    const input = [...files].map(([file, data]) => `P ${file} ${data.toString("base64")}\n`).join("");
    await this.exec(clot, ["sh", "-c", WRITE_SCRIPT, "sh", folder], Buffer.from(input));
  }

  async remove(clot: string, folder: string): Promise<void> {
    if (!FOLDER.test(folder)) throw new Error(`not a taught skill folder: ${folder}`);
    await this.exec(clot, ["rm", "-rf", `${SKILLS_DIR}/${folder}`]);
  }
}
