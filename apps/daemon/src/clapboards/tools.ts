import { filePaths, parse, storedVariables, titleOf, type Diagnostic } from "@clots/claritee";
import type { FileRefView } from "@clots/ui-api-schemas";
import type { LintFn } from "../claritee/lint-pool.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { containerName } from "../agent/container.js";
import { dockerFs, expandHome, type ContainerFs, type Snapshot } from "../files/snapshot.js";
import type { Store } from "../store.js";
import type { EventBus } from "../ui-api/events.js";
import { CLAPBOARD_DIR, clapboardSlugOf, writtenPath } from "./hook.js";
import { validSlug } from "./store.js";

/** The most a Clapboard's source may be (spec 7). */
export const MAX_CLAPBOARD_BYTES = 256 * 1024;

export interface ClapFs extends ContainerFs {
  /** The modification time, in seconds, of each `*.clap` file in the Clot's `~/clapboards/`, by slug. */
  clapMtimes(clot: string): Promise<Record<string, number>>;
}

export interface ClapboardDeps {
  store: Store;
  bus: EventBus;
  lint: LintFn;
  fs: ClapFs;
  /** Copies a file a Clapboard names into the store, with the checks. */
  snapshot: (clot: string, path: string) => Promise<Snapshot>;
  now?: () => number;
}

type Ingested = { ok: true; version: number; created: boolean; title: string; warnings: string[] } | { ok: false; errors: string[] };

const where = (d: Diagnostic): string => `line ${d.line}${d.column > 1 ? `, column ${d.column}` : ""}: ${d.message} (${d.rule})${d.suggestion ? ` Did you mean \`${d.suggestion}\`?` : ""}`;

/** The address of a Clapboard in the web app. */
export const addressOf = (clot: string, slug: string): string => `/c/${encodeURIComponent(clot)}/${slug}`;

/**
 * The daemon side of Clapboards: publishing one from a file in the container, ingesting each later save of it, and the tools'
 * other answers. A save that does not pass the checker is never stored, so the last good version stays on screen.
 */
export class ClapboardService {
  /** The modification time of a file a Bash call last ingested, so a later Bash call does not report the same save again. */
  private reported = new Map<string, number>();
  /** The work in flight per Clapboard, so saves and an unpublish run one after the other in the order they came. */
  private chains = new Map<string, Promise<unknown>>();

  private exclusive<T>(clot: string, slug: string, fn: () => Promise<T>): Promise<T> {
    const key = `${clot}/${slug}`;
    const run = (this.chains.get(key) ?? Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => undefined);
    this.chains.set(key, tail);
    void tail.then(() => {
      if (this.chains.get(key) === tail) this.chains.delete(key);
    });
    return run;
  }

  constructor(private d: ClapboardDeps) {}

  private get clapboards() {
    return this.d.store.clapboards;
  }

  private pathOf(slug: string): string {
    return `${CLAPBOARD_DIR}/${slug}.clap`;
  }

  /** Reads, checks and stores a Clapboard's file as a new version. Nothing is stored when anything is wrong. */
  ingest(clot: string, slug: string): Promise<Ingested> {
    return this.exclusive(clot, slug, () => this.ingestNow(clot, slug));
  }

  /** The same, for a save noticed after the fact: nothing happens when the Clapboard was unpublished while it waited its turn. */
  private ingestIfPublished(clot: string, slug: string): Promise<Ingested | undefined> {
    return this.exclusive(clot, slug, async () => (this.clapboards.get(clot, slug) === undefined ? undefined : this.ingestNow(clot, slug)));
  }

  private async ingestNow(clot: string, slug: string): Promise<Ingested> {
    const file = this.pathOf(slug);
    // The path itself must be the file: a symlink out of the folder is refused, so only what is under ~/clapboards/ is ever read.
    const real = await this.d.fs.realpath(clot, file);
    if (real === undefined) return { ok: false, errors: [`There is no file at ~/clapboards/${slug}.clap. Write it first.`] };
    if (real !== file) return { ok: false, errors: [`~/clapboards/${slug}.clap is a link to somewhere else; a Clapboard must be a plain file there.`] };
    const info = await this.d.fs.stat(clot, file);
    if (info?.type !== "file") return { ok: false, errors: [`~/clapboards/${slug}.clap is not a regular file.`] };
    if (info.size > MAX_CLAPBOARD_BYTES) return { ok: false, errors: [`The file is ${Math.ceil(info.size / 1024)} KB; a Clapboard may be at most 256 KB.`] };
    let source: string;
    try {
      source = (await this.d.fs.read(clot, file, MAX_CLAPBOARD_BYTES + 1)).toString("utf8");
    } catch {
      return { ok: false, errors: ["The file could not be read."] };
    }
    const diagnostics = await this.d.lint(source, "clapboard");
    const errors = diagnostics.filter((x) => x.severity === "error");
    if (errors.length > 0) return { ok: false, errors: errors.map(where) };
    const { ast } = parse(source);
    const title = titleOf(ast) ?? slug;
    // Every file it names is copied now; one that cannot be is refused like a lint error.
    const files: FileRefView[] = [];
    const problems: string[] = [];
    for (const p of filePaths(ast)) {
      const s = await this.d.snapshot(clot, p);
      if (s.ok) files.push({ path: p, id: s.row.id, name: s.row.name, size: s.row.size });
      else problems.push(s.reason);
    }
    if (problems.length > 0) return { ok: false, errors: problems };
    const warnings = diagnostics.filter((x) => x.severity === "warning").map(where);
    const dropped = this.droppedStored(clot, slug, storedVariables(ast));
    if (dropped.length > 0) warnings.push(`This version no longer declares ${dropped.map((n) => `\`${n}\``).join(", ")}, which the user has saved a value for. The value is kept; declare it again (\`${dropped[0]} = stored(…);\`) to carry it over.`);
    const saved = this.clapboards.saveVersion(clot, slug, { source, title, files });
    this.reported.delete(`${clot}/${slug}`);
    this.d.bus.emit("clapboard.updated", { clot, slug, version: saved.version, title });
    this.d.store.files.gc();
    return { ok: true, version: saved.version, created: saved.created, title, warnings };
  }

  /** The `stored` variables the user has a saved value for that a new version leaves out. */
  private droppedStored(clot: string, slug: string, now: string[]): string[] {
    const saved = Object.keys(this.clapboards.state(clot, slug));
    return saved.filter((name) => !now.includes(name));
  }

  /** Whether a main session may write this path: it is where it says it is, with no link in it that leads out of `~/clapboards/`. */
  async pathOk(clot: string, p: string): Promise<boolean> {
    const asked = expandHome(p);
    const real = await this.d.fs.realpath(clot, asked, true).catch(() => undefined);
    return real !== undefined && real === asked;
  }

  async publish(clot: string, slug: string): Promise<string> {
    if (!validSlug(slug)) return `"${slug}" is not a name a Clapboard can have: use lowercase letters, digits and hyphens, at most 48 (and not "assets").`;
    const r = await this.ingest(clot, slug);
    if (!r.ok) return `Not published. Fix these in ~/clapboards/${slug}.clap and publish again:\n${r.errors.map((e) => `- ${e}`).join("\n")}`;
    const notes = r.warnings.length > 0 ? `\nWarnings (it is published anyway):\n${r.warnings.map((w) => `- ${w}`).join("\n")}` : "";
    return `${r.created ? "Published" : "Updated"} "${r.title}" as version ${r.version}. Its address is ${addressOf(clot, slug)}. Put \`ClapboardLink to=${slug}\` in a \`\`\`claritee block of your reply so the user can open it; from now on every save of the file updates it.${notes}`;
  }

  list(clot: string): string {
    const rows = this.clapboards.list(clot);
    return rows.length === 0 ? "No Clapboards are published." : rows.map((r) => `- ${r.slug}: "${r.title}", version ${r.version}, updated ${new Date(r.updatedAt).toISOString()}, ${addressOf(clot, r.slug)}`).join("\n");
  }

  unpublish(clot: string, slug: string): Promise<string> {
    return this.exclusive(clot, slug, async () => {
      if (!this.clapboards.remove(clot, slug)) return `There is no published Clapboard named "${slug}". The file in ~/clapboards/ was not touched.`;
      this.d.bus.emit("clapboard.updated", { clot, slug, version: 0, removed: true });
      this.d.store.files.gc();
      return `Unpublished "${slug}": its versions and saved values are gone. The file ~/clapboards/${slug}.clap is still yours.`;
    });
  }

  /** What the user has saved in a Clapboard (its `stored()` values). */
  stateText(clot: string, slug: string): string {
    if (this.clapboards.get(clot, slug) === undefined) return `There is no published Clapboard named "${slug}".`;
    const state = this.clapboards.state(clot, slug);
    const names = Object.keys(state);
    return names.length === 0 ? "The user has not saved anything in it yet." : names.map((n) => `- ${n}: ${JSON.stringify(state[n]!.value)}`).join("\n");
  }

  versionsText(clot: string, slug: string): string {
    const rows = this.clapboards.versions(clot, slug);
    return rows.length === 0 ? `There is no published Clapboard named "${slug}".` : rows.map((v) => `- version ${v.version}: "${v.title}", ${new Date(v.createdAt).toISOString()}`).join("\n");
  }

  /**
   * After a write tool or a shell command of a turn of this Clot: a save of a published Clapboard is ingested, and the answer (when there
   * is one) goes to the Clot as context. The Clot is the calling session's, never something a tool argument names.
   */
  async afterTool(clot: string, toolName: string, input: unknown): Promise<string | undefined> {
    const target = writtenPath(toolName, input);
    if (target !== undefined) {
      const slug = clapboardSlugOf(expandHome(target));
      if (slug === undefined || this.clapboards.get(clot, slug) === undefined) return undefined;
      const result = await this.ingestIfPublished(clot, slug);
      return result && this.report(clot, slug, result);
    }
    if (toolName === "Bash") return this.afterShell(clot, (input as { command?: unknown } | null)?.command);
    return undefined;
  }

  /**
   * A worker's shell command may have changed a published file without a write tool: those newer than their version are ingested. Only
   * a command that names the Clapboards folder or a `.clap` file can have written one, so any other command (counting files, a build)
   * is left alone, and a worker is never told about a save another session made. A command that names the file of one Clapboard is
   * about that one only.
   */
  private async afterShell(clot: string, command: unknown): Promise<string | undefined> {
    if (typeof command !== "string" || !/clapboards|\.clap\b/.test(command)) return undefined;
    const named = this.clapboards.list(clot).filter((row) => command.includes(`${row.slug}.clap`));
    const published = named.length > 0 ? named : this.clapboards.list(clot);
    if (published.length === 0) return undefined;
    const mtimes = await this.d.fs.clapMtimes(clot).catch(() => ({}) as Record<string, number>);
    const out: string[] = [];
    for (const listed of published) {
      const m = mtimes[listed.slug];
      if (m === undefined) continue;
      // The check and the ingest are one step of the Clapboard's queue, with the row read after its turn came, so two commands that
      // overlap cannot both pass the check for the same save.
      const text = await this.exclusive(clot, listed.slug, async () => {
        const row = this.clapboards.get(clot, listed.slug);
        if (row === undefined) return undefined;
        const seen = this.reported.get(`${clot}/${row.slug}`);
        // Seconds with milliseconds: an edit in the same second as the last save still counts as newer.
        if (seen !== undefined ? m <= seen : m * 1000 <= row.updatedAt) return undefined;
        const result = await this.ingestNow(clot, row.slug);
        this.reported.set(`${clot}/${row.slug}`, m);
        return this.report(clot, row.slug, result);
      });
      if (text) out.push(text);
    }
    return out.length === 0 ? undefined : out.join("\n\n");
  }

  private report(clot: string, slug: string, r: Ingested): string | undefined {
    if (!r.ok) {
      const now = this.clapboards.get(clot, slug)?.version;
      return `Your save of ~/clapboards/${slug}.clap was NOT stored, so the user still sees version ${now}. Fix these and save again:\n${r.errors.map((e) => `- ${e}`).join("\n")}`;
    }
    const warn = r.warnings.length > 0 ? `\nWarnings:\n${r.warnings.map((w) => `- ${w}`).join("\n")}` : "";
    return `Saved: "${r.title}" is now version ${r.version}, and any open Clapboard has updated.${warn}`;
  }
}

const run = promisify(execFile);

/** The Clot's container as Clapboards need it: the three reads of a file, and the modification times of the files in `~/clapboards/`. */
export const dockerClapFs: ClapFs = {
  ...dockerFs,
  async clapMtimes(clot) {
    try {
      const { stdout } = await run("docker", ["exec", containerName(clot), "sh", "-c", `stat -c '%n|%.3Y' ${CLAPBOARD_DIR}/*.clap 2>/dev/null || true`], { timeout: 10_000 });
      const out: Record<string, number> = {};
      for (const line of stdout.split("\n")) {
        const m = /^.*\/([a-z0-9-]+)\.clap\|(\d+(?:\.\d+)?)$/.exec(line.trim());
        if (m) out[m[1]!] = Number(m[2]);
      }
      return out;
    } catch {
      return {};
    }
  },
};
