import { createHash } from "node:crypto";
import path from "node:path";
import { globMatch } from "@clots/ui-api-schemas";
import { stringify } from "yaml";
import { MEMORY_ROOT } from "../agent/container.js";
import { slugOf } from "../clot-name.js";
import { frontmatterOf } from "../import/plugin-copy.js";
import { absolute } from "./canonical.js";
import type { Collected } from "./clot-tools.js";
import { EFFORTS, modelsOf, roleOfModel, type Plan, type WorkerRole } from "../models.js";
import { engineModel, PROVIDERS, type EngineModel } from "./models.js";
import type { ToolOutput } from "./protocol.js";

export type FolderKind = "main" | "workers";
export const engineFolder = (clot: string, kind: FolderKind): string => `/engine/clots/${slugOf(clot)}/${kind}`;

/** What a Clot's container is asked for. */
export interface FolderSource {
  collect(clot: string, roots: { root: string; prefix: string }[]): Promise<Collected[]>;
  text(clot: string, file: string): Promise<{ path: string; text?: string }>;
}

export interface FoldersOptions {
  source: FolderSource;
  /** Puts a folder of the engine in place whole, in the stead of the one before, and has OpenCode read it again. */
  write(folder: string, files: Record<string, string>): Promise<void>;
  /** The imported plugins in the Clot's container. */
  pluginDirs(clot: string): string[];
  /** The person's rules, as one block; "" when there are none. */
  userRules(clot: string): string;
  /** Whether a file may be read into the instructions, a skill or a typed message: a verdict as on a `Read` call. */
  mayRead(clot: string, file: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Whose models the Clot's sessions run on. */
  plan(clot: string): Plan;
  /** The model that stands for each of Claude's ranks, which an agent's file names. Read at each sync. */
  models(clot: string, kind: FolderKind): Record<WorkerRole, EngineModel>;
  /** A lower window for the models of workers, to try compaction by hand. */
  workerWindow?: number;
  /** Makes a plugin's data folder in the Clot's container, before a text that names it is given out. */
  makeFolder?(clot: string, folder: string): Promise<void>;
  /** Told of what could not be taken over, for the import page. */
  warn?(clot: string, warnings: string[]): void;
}

/** What a session of a Clot can load, by the ID it has in the engine. */
export interface SkillEntry {
  /** Its name on Claude Code, which rules and records know it by. */
  name: string;
  folder: string;
  /** The file it is in. A command can be loaded as a skill can, as on Claude Code. */
  file: string;
  command?: true;
  text: string;
  plugin?: PluginPlace;
}

/** Where a plugin is in the Clot's container, and the folder it may keep data in. */
interface PluginPlace {
  root: string;
  data: string;
}

/** Of the session a text is for. */
export interface ForSession {
  id: string;
  effort: string;
}

/**
 * Claude Code's variables in a text, as it fills them in (seen in CLI 2.1.335): a plugin's folders in the plugin's own texts, a skill's
 * folder in a skill, the session in all but an agent. What is not known for a text stays as written, and so does `$NAME` without braces.
 */
function filled(text: string, o: { plugin?: PluginPlace; skill?: string; session?: ForSession; project?: string }): string {
  const values: Record<string, string | undefined> = {
    CLAUDE_PLUGIN_ROOT: o.plugin?.root,
    CLAUDE_PLUGIN_DATA: o.plugin?.data,
    CLAUDE_SKILL_DIR: o.skill,
    CLAUDE_SESSION_ID: o.session?.id,
    CLAUDE_EFFORT: o.session?.effort,
    CLAUDE_PROJECT_DIR: o.project,
  };
  return text.replace(/\$\{(CLAUDE_[A-Z_]+)\}/g, (whole, name: string) => values[name] ?? whole);
}

interface Loaded {
  digest: string;
  skills: Map<string, SkillEntry>;
  /** The calls an agent is held to, by Claude Code's names; undefined for one without a limit. */
  agents: Map<string, AgentTools | undefined>;
  commands: Map<string, SkillEntry>;
}

/** OpenCode 2.7.0's own agents that can run as a subagent. */
const BUILT_IN_AGENTS = new Set(["build", "plan", "general", "explore"]);

const PLUGIN_ROOT = "/opt/clots/plugin";
const REPO = "/workspace/repo";
const FRONT = /^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;
const bodyOf = (text: string): string => text.replace(FRONT, "").trim();
const fields = (text: string): Record<string, unknown> => ((value) => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}))(frontmatterOf(text));
const line = (value: unknown, most = 1_000): string | undefined => (typeof value === "string" && value.trim() !== "" ? value.replace(/\s+/g, " ").trim().slice(0, most) : undefined);

/** OpenCode names a skill or an agent by its file: a colon is not for a path. */
export const engineId = (name: string): string => name.replaceAll(":", ".");

/** The note every session and subagent of a Clot gets: its own process sits in the engine, its files do not. */
export const whereNote = (cwd: string): string =>
  `Your files are in a container of your own, which only your tools reach: every path you give a tool, and every command, is there. Your working directory is ${cwd}, and relative paths start in it. Your home folder is /home/clot. A folder under /engine that you are told of is not yours and holds nothing for you: never name it.`;

/** The lines of a file that may hold an import: not those inside a code block, nor what stands in backticks. */
const IMPORT = /(^|\s)@((?:~|\.{1,2})?\/?[A-Za-z0-9_][^\s`,;:!?()[\]{}'"<>]*|(?:~|\.{1,2})\/[^\s`,;:!?()[\]{}'"<>]+|\/[^\s`,;:!?()[\]{}'"<>]+)/g;

/**
 * What of a Clot goes into the engine: a folder for its main sessions and one for its workers, with nothing in them but what is written
 * here. The texts come from the Clot's container; what they say about running anything is not taken over.
 */
export class EngineFolders {
  private loaded = new Map<string, Loaded>();
  private queue = new Map<string, Promise<unknown>>();

  constructor(private o: FoldersOptions) {}

  /**
   * Brings a folder to what the Clot has now, and gives the instructions a new session starts with. Called before a turn and never
   * during one of the same kind.
   */
  sync(clot: string, kind: FolderKind = "main", cwd = REPO, prompt = ""): Promise<{ path: string; instructions: string }> {
    const at = engineFolder(clot, kind);
    const run = (this.queue.get(at) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      await this.load(clot, kind, cwd);
      return { path: at, instructions: await this.instructions(clot, cwd, prompt) };
    });
    this.queue.set(at, run);
    return run;
  }

  private async load(clot: string, kind: FolderKind, cwd: string): Promise<void> {
    const at = engineFolder(clot, kind);
    const roots = [
      { root: PLUGIN_ROOT, prefix: "clots:" },
      ...this.o.pluginDirs(clot).map((root) => ({ root, prefix: `${path.posix.basename(root)}:` })),
      { root: "/home/clot/.claude", prefix: "" },
      // The main clone's, for workers too: a branch must not change what a session can load.
      { root: `${REPO}/.claude`, prefix: "" },
    ];
    const items = await this.o.source.collect(clot, roots);
    const next: Loaded = { digest: "", skills: new Map(), agents: new Map(), commands: new Map() };
    const files: Record<string, string> = { "AGENTS.md": `${whereNote(kind === "main" ? cwd : "the one your task names")}\n`, "opencode.json": `${JSON.stringify(this.settings(clot, kind), null, 2)}\n` };
    const warnings: string[] = [];
    const plugins = new Map(roots.filter((root) => root.prefix !== "").map(({ root, prefix }) => [prefix, { root, data: `/home/clot/.claude/plugins/data/${prefix.slice(0, -1)}-inline` }]));
    /** A skill, or a command as one, unless one before it has the name. */
    const offer = async (id: string, entry: SkillEntry, front: Record<string, unknown>, real = entry.file) => {
      if (next.skills.has(id)) return;
      next.skills.set(id, entry);
      // What its file says of itself is text of the file: the rules on it hold for that too.
      const may = async (file: string) => (await this.o.mayRead(clot, file)).ok;
      const said = (await may(entry.file)) && (real === entry.file || (await may(real))) ? line(front.description) : undefined;
      // The model may load one that says otherwise only when it is told to by name.
      const hidden = front["disable-model-invocation"] === true;
      files[`.opencode/skills/${id}/SKILL.md`] = markdown({ name: id, description: said ?? entry.name, ...(hidden ? { "disable-model-invocation": true } : {}) }, "Loaded by the daemon.");
    };
    const commands: (() => Promise<void>)[] = [];
    for (const item of items) {
      const name = `${item.prefix}${item.name}`;
      const id = engineId(name);
      const front = fields(item.text);
      const plugin = plugins.get(item.prefix);
      if (item.kind === "skill") await offer(id, { name, folder: item.folder, file: `${item.folder}/SKILL.md`, text: bodyOf(item.text), ...(plugin ? { plugin } : {}) }, front, item.real);
      else if (item.kind === "agent") {
        if (next.agents.has(id)) continue;
        // Its text becomes the agent's prompt: the rules on its file hold for that too.
        if ("refused" in (await this.read(clot, `${item.folder}/${item.name}.md`))) continue;
        const model = this.agentModel(clot, kind, front.model, front.effort);
        if (model === null) warnings.push(`The agent ${name} asks for the model ${line(front.model, 60)}, which is not known here: it runs on the session's.`);
        const partly = (toolList(front.tools) ?? []).filter((one) => one.includes("("));
        if (partly.length > 0) warnings.push(`The agent ${name} names ${partly.join(", ")}: as on Claude Code, it has the whole tool, under the Clot's own limits.`);
        next.agents.set(id, toolsOf(front.tools, front.disallowedTools));
        files[`.opencode/agents/${id}.md`] = markdown({ name: id, description: line(front.description) ?? name, mode: "subagent", ...(model ? { model: { providerID: model.providerID, model: model.id, ...(model.variant === "" ? {} : { variant: model.variant }) } } : {}) }, filled(bodyOf(item.text), { plugin, ...(plugin ? { project: kind === "main" ? cwd : "." } : {}) }));
        if (plugin && item.text.includes("${CLAUDE_PLUGIN_DATA}")) await this.o.makeFolder?.(clot, plugin.data).catch(() => undefined);
      } else if (!next.commands.has(name)) {
        const entry: SkillEntry = { name, folder: item.folder, file: `${item.folder}/${item.name}.md`, command: true, text: bodyOf(item.text), ...(plugin ? { plugin } : {}) };
        next.commands.set(name, entry);
        // A skill of the same name goes first, wherever it stands.
        commands.push(() => offer(id, entry, front, item.real));
      }
    }
    for (const add of commands) await add();
    next.digest = createHash("sha256").update(JSON.stringify(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)))).digest("hex");
    if (this.loaded.get(at)?.digest !== next.digest) await this.o.write(at, files);
    this.loaded.set(at, next);
    this.o.warn?.(clot, warnings);
  }

  /** The engine is a new one, or its folders may be gone: they are written again. */
  forget(): void {
    for (const loaded of this.loaded.values()) loaded.digest = "";
  }

  private settings(clot: string, kind: FolderKind): Record<string, unknown> {
    const window = kind === "workers" ? this.o.workerWindow : undefined;
    const plan = this.o.plan(clot);
    const ids = modelsOf(plan).map((model) => engineModel({ model, effort: "low" }).id);
    return {
      // The daemon replaces a main session before it is full; nothing replaces a worker.
      compaction: { auto: kind === "workers" },
      // With none named, OpenCode asks the person to choose one, which nobody here can: the turn then hangs, or the search is
      // cancelled. A ChatGPT plan brings none of its own, so there the tool is off.
      websearch: plan === "claude" ? { provider: PROVIDERS.claude } : false,
      ...(window === undefined ? {} : { providers: { [PROVIDERS[plan]]: { models: Object.fromEntries(ids.map((id) => [id, { limit: { context: window } }])) } } }),
    };
  }

  /** The model an agent's file names, as the one of the same rank here; null for one that is not known, undefined for the session's. */
  private agentModel(clot: string, kind: FolderKind, named: unknown, effort: unknown): EngineModel | null | undefined {
    const name = line(named)?.toLowerCase();
    if (name === undefined || name === "inherit") return undefined;
    const rank = (["opus", "sonnet", "haiku"] as const).find((one) => name === one || name.startsWith(`claude-${one}-`));
    if (!rank) return null;
    const model = this.o.models(clot, kind)[roleOfModel(rank)];
    // An effort of the file's own is one of Claude's, for Claude.
    return this.o.plan(clot) === "claude" && EFFORTS.some((one) => one === effort) ? { ...model, variant: effort as string } : model;
  }

  /** In today's order: the Clot's prompt with the roster, the person's rules, the repository's instructions, the memory index, where files are. */
  private async instructions(clot: string, cwd: string, prompt: string): Promise<string> {
    const project = (await this.project(clot, `${cwd}/CLAUDE.md`)) ?? (await this.project(clot, `${cwd}/AGENTS.md`));
    const index = await this.read(clot, `${MEMORY_ROOT}/MEMORY.md`);
    const memory = "text" in index && index.text.trim() ? index.text.trim().split("\n").slice(0, 200).join("\n").slice(0, 25_000) : "It is empty.";
    return [
      prompt.trim(),
      this.o.userRules(clot).trim(),
      project ? `## The project's instructions\nFrom ${project.file}. They apply to all work in this repository.\n\n${project.text}` : "",
      `## Your memory\nYour memory is the folder ${MEMORY_ROOT}: read an entry there when its line below bears on what you do. This is its index, MEMORY.md, as it was when this session began:\n\n${memory}`,
      `## Where you are\n${whereNote(cwd)}`,
    ]
      .filter((part) => part !== "")
      .join("\n\n");
  }

  /** A file's text when its rules allow it, by its name and by where its links lead. */
  private async read(clot: string, file: string): Promise<{ text: string; path: string } | { refused: string } | { missing: true }> {
    const named = await this.o.mayRead(clot, file);
    if (!named.ok) return { refused: named.reason };
    const { text, path: real } = await this.o.source.text(clot, file).catch(() => ({ text: undefined, path: file }));
    if (text === undefined) return { missing: true };
    const there = real === file ? named : await this.o.mayRead(clot, real);
    return there.ok ? { text, path: real } : { refused: there.reason };
  }

  private async project(clot: string, file: string): Promise<{ file: string; text: string } | undefined> {
    const text = await this.withImports(clot, file, new Set(), 0);
    return text === undefined || text.trim() === "" ? undefined : { file, text: text.trim() };
  }

  /** A file with the files it imports by `@path` put after it, five deep, as Claude Code reads its own. */
  private async withImports(clot: string, file: string, seen: Set<string>, depth: number): Promise<string | undefined> {
    if (seen.has(file)) return undefined;
    seen.add(file);
    const held = await this.read(clot, file);
    if (!("text" in held)) return undefined;
    const { text, path: real } = held;
    if (seen.has(`real:${real}`)) return undefined;
    seen.add(`real:${real}`);
    const out = [text];
    if (depth < 5) {
      const prose = text.replace(/^(```|~~~)[\s\S]*?^\1/gm, "").replace(/`[^`\n]*`/g, "");
      for (const match of prose.matchAll(IMPORT)) {
        const named = absolute(match[2]!.replace(/[.]+$/, ""), path.posix.dirname(file));
        const imported = await this.withImports(clot, named, seen, depth + 1);
        if (imported !== undefined) out.push(`From ${named}:\n\n${imported}`);
      }
    }
    return out.join("\n\n");
  }

  /** The name a skill has on Claude Code. */
  skillName(clot: string, kind: FolderKind, id: string): string | undefined {
    return this.loaded.get(engineFolder(clot, kind))?.skills.get(id)?.name;
  }

  /** A skill's or a command's text as it is now, for a session. What the rules keep back says so. */
  private async textOf(clot: string, entry: SkillEntry, cwd: string, session: ForSession | undefined): Promise<{ text: string } | { refused: string }> {
    // As it is now: an extension may have changed since the folder was written.
    const now = await this.read(clot, entry.file);
    if ("refused" in now) return now;
    // Reached through a link, it is not the one that was offered.
    const text = "text" in now && now.path === entry.file ? bodyOf(now.text) : entry.text;
    if (entry.plugin && text.includes("${CLAUDE_PLUGIN_DATA}")) await this.o.makeFolder?.(clot, entry.plugin.data).catch(() => undefined);
    return { text: filled(text, { plugin: entry.plugin, ...(entry.command ? {} : { skill: entry.folder }), session, project: cwd }) };
  }

  /** What loading a skill gives: its text, with the folder it has in the Clot's container, where its scripts run. */
  async skill(clot: string, kind: FolderKind, id: string, cwd = REPO, session?: ForSession): Promise<ToolOutput> {
    const skill = this.loaded.get(engineFolder(clot, kind))?.skills.get(id);
    if (!skill) return { error: `Unable to load skill ${id}` };
    const now = await this.textOf(clot, skill, cwd, session);
    if ("refused" in now) return { error: now.refused };
    // OpenCode's tool takes an ID alone.
    const open = /\$ARGUMENTS|\$\d/.test(now.text) ? ["", "No arguments are passed here: where this text stands for some ($ARGUMENTS, $0), use what you were asked for."] : [];
    const content = [`<skill_content name="${skill.name}">`, `# Skill: ${skill.name}`, "", now.text, ...open, "", `Base directory for this skill: ${skill.folder}`, "Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.", "</skill_content>"].join("\n");
    return { output: { directory: skill.folder, content }, content, metadata: { name: skill.name, directory: skill.folder } };
  }

  /** The calls an agent of this Clot is held to: `{}` when it has no limit of its own, undefined for an agent that is not known. */
  agentTools(clot: string, kind: FolderKind, agent: string): Partial<AgentTools> | undefined {
    const agents = this.loaded.get(engineFolder(clot, kind))?.agents;
    if (agents?.has(agent)) return agents.get(agent) ?? {};
    return BUILT_IN_AGENTS.has(agent) ? {} : undefined;
  }

  /**
   * A chat message the person typed, as the session gets it: a command of theirs written out, with its arguments and nothing run, and
   * the files it mentions by `@path` after it. In any other message both stay as written.
   */
  async typed(clot: string, kind: FolderKind, message: string, cwd: string, session?: ForSession): Promise<string> {
    const called = /^\/([A-Za-z0-9][A-Za-z0-9._:-]*)(?:\s+([\s\S]*))?$/.exec(message.trim());
    const loaded = this.loaded.get(engineFolder(clot, kind));
    const command = called && loaded?.commands.get(called[1]!);
    const skill = called && !command ? [...(loaded?.skills.values() ?? [])].find((one) => one.name === called[1]) : undefined;
    let text = message;
    if (called && command) {
      // Its file under the rules as they are now, as a skill's is.
      const now = await this.textOf(clot, command, cwd, session);
      text = "refused" in now ? `${message}\n\nThe command's file is not shown. ${now.refused}` : fill(now.text, called[2] ?? "");
    } else if (called && skill) {
      const now = /\$ARGUMENTS|\$\d/.test(skill.text) ? await this.textOf(clot, skill, cwd, session) : undefined;
      // One that has a place for its arguments gets them there; the tool that loads a skill takes none.
      text = now && "text" in now ? `Base directory for this skill: ${skill.folder}\n\n${fill(now.text, called[2] ?? "")}` : `Use the skill ${engineId(skill.name)}.${called[2] ? ` ${called[2]}` : ""}`;
    }
    const notes: string[] = [];
    const seen = new Set<string>();
    // What the person wrote, not what a command's file says.
    for (const match of (called && (command || skill) ? (called[2] ?? "") : message).matchAll(IMPORT)) {
      const named = match[2]!.replace(/[.]+$/, "");
      const file = absolute(named, cwd);
      if (seen.has(file) || seen.size >= 20) continue;
      seen.add(file);
      const held = await this.read(clot, file);
      if ("missing" in held) continue;
      notes.push(`<file path="${file}">\n${"text" in held ? held.text.slice(0, 100_000) : `Not shown. ${held.refused}`}\n</file>`);
    }
    return notes.length === 0 ? text : `${text}\n\n${notes.join("\n\n")}`;
  }
}

export const markdown = (front: Record<string, unknown>, body: string): string => `---\n${stringify(front, { lineWidth: 0 })}---\n${body}\n`;

/**
 * A command's text with its arguments, the first of which is `$0`; a place for one that was not given stays as written. A shell block in
 * it stays text: nothing here or in the engine runs it.
 */
export function fill(command: string, args: string): string {
  const words = [...args.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[3]!);
  let used = false;
  const text = command.replace(/\$ARGUMENTS(?:\[(\d+)\])?|\$(\d+)/g, (whole, index?: string, place?: string) => {
    const word = index === undefined && place === undefined ? args : words[Number(index ?? place)];
    used ||= word !== undefined;
    return word ?? whole;
  });
  return used || args.trim() === "" ? text : `${text}\n\nARGUMENTS: ${args}`;
}

/** What an agent's file says of the calls it may make. */
export interface AgentTools {
  /** Only these; absent for all but `not`. */
  only?: Set<string>;
  not: Set<string>;
}

/** Whether a list of an agent's file names a tool: by its name, by a pattern with `*`, or by its whole MCP server. */
export const namesTool = (list: Set<string>, tool: string): boolean =>
  [...list].some((one) => one === tool || (one.startsWith("mcp__") && !one.slice(5).includes("__") && tool.startsWith(`${one}__`)) || (one.includes("*") && globMatch(one, tool, { sep: "" })));

/** The entries of a list of tools. A comma inside brackets is part of a scope. */
const toolList = (value: unknown): string[] | undefined => (typeof value === "string" ? value.split(/,(?![^(]*\))/) : Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : undefined)?.map((one) => one.trim()).filter((one) => one !== "");

/**
 * Reads an agent's `tools` and `disallowedTools`; undefined when they hold it to nothing. Claude Code does not hold an agent to a part of
 * a tool: one allowed in part (`Bash(git:*)`) is allowed, and one disallowed in part is not there. So it is here, where the agent's calls
 * are under the session's own lock and rules in any case.
 */
export function toolsOf(allowed: unknown, disallowed?: unknown): AgentTools | undefined {
  const mine = toolList(allowed);
  // The tool's old name on Claude Code.
  const name = (one: string) => one.replace(/\([\s\S]*$/, "").replace(/^Task$/, "Agent");
  const not = new Set((toolList(disallowed) ?? []).map(name));
  if (mine === undefined || mine.includes("*")) return not.size === 0 ? undefined : { not };
  return { only: new Set(mine.map(name)), not };
}
