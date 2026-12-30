import path from "node:path";
import { z } from "zod";
import { parsePatch } from "./patch.js";

/** A call as every guard, rule, ask and test knows it: by Claude Code's name for the tool and for its input. */
export interface CanonicalCall {
  name: string;
  input: Record<string, unknown>;
  /** The folder a shell line runs in, when it is not the session's. */
  cwd?: string;
}

const HOME = "/home/clot";

/** A path as the Clot's container has it. */
export const absolute = (file: string, cwd: string): string => path.posix.resolve(cwd, file.replace(/^~(?=\/|$)/, HOME));

const text = z.string();
const count = z.number().optional();
const flag = z.boolean().optional();

/** The inputs of OpenCode 2.7.0's tools. An input with a field that is not here is refused: it could mean what nobody judged. */
const INPUTS = {
  shell: z.strictObject({ command: text, workdir: text.optional(), timeout: count, background: flag, persistent: flag }),
  read: z.strictObject({ path: text, offset: count, limit: count }),
  write: z.strictObject({ path: text, content: text }),
  edit: z.strictObject({ path: text, oldString: text, newString: text, replaceAll: flag }),
  patch: z.strictObject({ patchText: text }),
  glob: z.strictObject({ pattern: text, path: text.optional(), hidden: flag, limit: count }),
  grep: z.strictObject({ pattern: text, path: text.optional(), include: text.optional(), literal: flag, caseSensitive: flag, limit: count }),
  webfetch: z.strictObject({ url: text }),
  websearch: z.strictObject({ query: text }),
  skill: z.strictObject({ id: text }),
  subagent: z.strictObject({ agent: text, description: text, prompt: text, model: text.optional(), sessionID: text.optional() }),
};

/** The daemon's own tools keep the names they have on Claude Code. */
const OWN = /^mcp__clots(?:_worker|_audit)?__[A-Za-z0-9_-]+$/;

const without = (record: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));

/** A word a shell takes as it stands. */
export const quoted = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`;

/**
 * A call of OpenCode's as Claude Code would have made it: one, or for a patch one for each file it touches and one for each it deletes.
 * Undefined for a tool or an input that is not known, which is refused. `cwd` is the session's folder in the Clot's container;
 * `skillName` gives the name a skill has on Claude Code.
 */
export function canonical(tool: string, input: unknown, cwd: string, skillName: (id: string) => string | undefined = (id) => id): CanonicalCall[] | undefined {
  if (OWN.test(tool)) return typeof input === "object" && input !== null && !Array.isArray(input) ? [{ name: tool, input: input as Record<string, unknown> }] : undefined;
  if (!Object.hasOwn(INPUTS, tool)) return undefined;
  const parsed = INPUTS[tool as keyof typeof INPUTS].safeParse(input);
  if (!parsed.success) return undefined;
  const at = (file: string) => absolute(file, cwd);
  const one = (name: string, fields: Record<string, unknown>, folder?: string): CanonicalCall[] => [{ name, input: without(fields), ...(folder === undefined ? {} : { cwd: folder }) }];
  const read = <K extends keyof typeof INPUTS>(_: K) => parsed.data as z.infer<(typeof INPUTS)[K]>;
  switch (tool as keyof typeof INPUTS) {
    case "shell": {
      const { command, workdir, timeout, background, persistent } = read("shell");
      return one("Bash", { command, timeout, run_in_background: background || persistent || undefined }, workdir === undefined ? undefined : at(workdir));
    }
    case "read": {
      const { path: file, offset, limit } = read("read");
      return one("Read", { file_path: at(file), offset, limit });
    }
    case "write": {
      const { path: file, content } = read("write");
      return one("Write", { file_path: at(file), content });
    }
    case "edit": {
      const { path: file, oldString, newString, replaceAll } = read("edit");
      return one("Edit", { file_path: at(file), old_string: oldString, new_string: newString, replace_all: replaceAll });
    }
    case "patch":
      try {
        return parsePatch(read("patch").patchText).flatMap((hunk) => {
          const file = at(hunk.path);
          const remove = { name: "Bash", input: { command: `rm ${quoted(file)}` } };
          if (hunk.type === "add") return [{ name: "Write", input: { file_path: file, content: hunk.contents } }];
          const edit = { name: "Edit", input: { file_path: file } };
          if (hunk.type === "delete") return [edit, remove];
          return hunk.movePath === undefined ? [edit] : [edit, { name: "Write", input: { file_path: at(hunk.movePath) } }, ...(at(hunk.movePath) === file ? [] : [remove])];
        });
      } catch {
        return undefined;
      }
    case "glob": {
      const { pattern, path: folder } = read("glob");
      return one("Glob", { pattern, path: at(folder ?? ".") });
    }
    case "grep": {
      const { pattern, path: file, include, caseSensitive } = read("grep");
      return one("Grep", { pattern, path: at(file ?? "."), glob: include, "-i": caseSensitive === false ? true : undefined });
    }
    case "webfetch":
      return one("WebFetch", read("webfetch"));
    case "websearch":
      return one("WebSearch", read("websearch"));
    case "skill": {
      const skill = skillName(read("skill").id);
      return skill === undefined ? undefined : one("Skill", { skill });
    }
    case "subagent": {
      const { agent, description, prompt, model, sessionID } = read("subagent");
      return one("Agent", { subagent_type: agent, description, prompt, model, resume: sessionID });
    }
  }
}
