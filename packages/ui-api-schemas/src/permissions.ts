import { z } from "zod";

/**
 * Ask and deny rules: the language, shared by the daemon (which enforces them), the Clots' permission tools and the web form. A rule is
 * `Tool` or `Tool(specifier)`. Built-in tools' rules are Claude Code's own and it matches them ("native"); the other forms cover what
 * Claude Code cannot see, and the daemon matches those.
 */

export const PERMISSION_ACTIONS = ["ask", "deny"] as const;
export type PermissionAction = (typeof PERMISSION_ACTIONS)[number];

export interface PermissionEntry {
  rule: string;
  action: PermissionAction;
  /** The Clot whose rule this is; without one every Clot is bound by it. */
  clot?: string;
  note?: string;
}

export type RuleForm = "native" | "clots" | "composio" | "mcp" | "connector" | "browser" | "delete";

export interface ParsedRule {
  tool: string;
  spec?: string;
  form: RuleForm;
}

export const PERMISSION_NOTE_MAX = 200;
const RULE_MAX = 500;
/** Where `~` leads in a Clot's container. */
export const CLOT_HOME = "/home/clot";

/** Whether a tool, or the tool a rule names, is one of a claude.ai connector, which no session has any more. */
export const isConnectorTool = (name: string): boolean => name.startsWith("mcp__claude_ai_");
/** Why a new rule about one is not taken. Rules made before are kept, and match nothing. */
export const CONNECTOR_RULE = "claude.ai connectors are no longer supported, so a rule about one would cover nothing.";

/** A rule's text as it is compared and stored: trimmed, with single spaces. */
export const normaliseRule = (text: string): string => text.trim().replace(/\s+/g, " ");

/**
 * Whether `value` fits a glob: `**` is any run of characters, `*` any run without `sep` (any run at all when `sep` is ""), and every
 * other character is itself.
 */
export function globMatch(pattern: string, value: string, o: { sep: string; caseless?: boolean }): boolean {
  if (o.caseless) {
    pattern = pattern.toLowerCase();
    value = value.toLowerCase();
  }
  type Token = { char: string } | { star: boolean };
  const tokens: Token[] = [];
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] !== "*") tokens.push({ char: pattern[i]! });
    else {
      let end = i;
      while (pattern[end + 1] === "*") end++;
      // `star` says whether it crosses the separator.
      tokens.push({ star: end > i || o.sep === "" });
      i = end;
    }
  }
  // Worked through one token at a time over every position, so that many stars cannot make it run away.
  let reached = new Uint8Array(value.length + 1);
  reached[0] = 1;
  for (const token of tokens) {
    const next = new Uint8Array(value.length + 1);
    if ("char" in token) {
      for (let i = 0; i < value.length; i++) if (reached[i] && value[i] === token.char) next[i + 1] = 1;
    } else {
      let open = false;
      for (let i = 0; i <= value.length; i++) {
        if (open && !token.star && value[i - 1] === o.sep) open = false;
        if (reached[i]) open = true;
        if (open) next[i] = 1;
      }
    }
    reached = next;
  }
  return reached[value.length] === 1;
}

/** A host name as hosts are compared: lowercased, no trailing dot, each label in punycode. A `*` label stays as it is. */
export function normaliseHost(host: string): string {
  return host
    .toLowerCase()
    .replace(/\.+$/, "")
    .split(".")
    .map((label) => {
      if (/^[\x21-\x7e]*$/.test(label)) return label;
      try {
        // `*` is allowed in a URL's host, so a label such as "*münchen" converts too.
        return new URL(`http://${label}.invalid`).hostname.replace(/\.invalid$/, "");
      } catch {
        return label;
      }
    })
    .join(".");
}

function matchHost(pattern: string, host: string): boolean {
  const wanted = normaliseHost(pattern);
  const value = normaliseHost(host);
  // `*.x` also matches `x`.
  const bare = /^\*+\.(.+)$/.exec(wanted)?.[1];
  return globMatch(wanted, value, { sep: "." }) || (bare !== undefined && globMatch(bare, value, { sep: "." }));
}

/** A path pattern with `~` expanded. */
export const expandHome = (path: string): string => (path === "~" ? CLOT_HOME : path.startsWith("~/") ? `${CLOT_HOME}${path.slice(1)}` : path);

function matchPath(pattern: string, path: string): boolean {
  const wanted = expandHome(pattern);
  // A pattern for everything under a folder covers the folder too: deleting it deletes what is under it.
  return globMatch(wanted, path, { sep: "/" }) || (wanted.endsWith("/**") && globMatch(wanted.slice(0, -3), path, { sep: "/" }));
}

/**
 * Each daemon-matched form: how its specifier is checked, and how it is matched against what a call acts on (a daemon tool's short name,
 * a Composio slug, "server:tool", an MCP tool's full name, a host, an absolute path).
 */
const FORMS: Record<Exclude<RuleForm, "native">, { check(spec: string): string | undefined; match(pattern: string, value: string): boolean }> = {
  clots: {
    check: (spec) => (/^[A-Za-z0-9_*]+$/.test(spec) ? undefined : "Clots takes a tool's name, such as Clots(email_send)."),
    match: (pattern, value) => globMatch(pattern, value, { sep: "", caseless: true }),
  },
  composio: {
    check: (spec) => (/^[A-Za-z0-9_*]+$/.test(spec) ? undefined : "Composio takes a tool's slug, such as Composio(LINEAR_DELETE_*)."),
    match: (pattern, value) => globMatch(pattern, value, { sep: "", caseless: true }),
  },
  mcp: {
    check: (spec) => (/^[A-Za-z0-9_*.-]+:[^\s:()]+$/.test(spec) ? undefined : "Mcp takes a server and a tool, such as Mcp(elevenlabs:*)."),
    match: (pattern, value) => {
      const [server = "", tool = ""] = pattern.split(":");
      const at = value.indexOf(":");
      return globMatch(server, value.slice(0, at), { sep: "", caseless: true }) && globMatch(tool, value.slice(at + 1), { sep: "", caseless: true });
    },
  },
  connector: {
    check: () => undefined,
    match: (pattern, value) => globMatch(pattern, value, { sep: "", caseless: true }),
  },
  browser: {
    check: (spec) => (/^[^\s/:?#@()\\]+$/.test(spec) ? undefined : "Browser takes a host, such as Browser(*.chase.com)."),
    match: matchHost,
  },
  delete: {
    check: (spec) => (/^(\/|~|\*\*)/.test(spec) ? undefined : "Delete takes a path that starts with /, ~ or **, such as Delete(~/exports/**)."),
    match: matchPath,
  },
};

const NAMED_FORMS: Record<string, RuleForm> = { Clots: "clots", Composio: "composio", Mcp: "mcp", Browser: "browser", Delete: "delete" };
/** The names a rule's tool is most likely to be: one written in another case would silently match nothing. */
const KNOWN_TOOLS = [...Object.keys(NAMED_FORMS), "Bash", "Read", "Edit", "Write", "WebFetch", "WebSearch", "Glob", "Grep", "Agent", "Skill", "NotebookEdit", "Monitor"];

export function parseRule(input: string): ParsedRule | { error: string } {
  const text = normaliseRule(input);
  if (text === "") return { error: "A rule is needed, such as Bash(npm publish:*)." };
  if (text.length > RULE_MAX) return { error: `A rule has at most ${RULE_MAX} characters.` };
  const found = /^(mcp__[A-Za-z0-9_.*-]+|[A-Za-z_][A-Za-z0-9_]*)(?:\(([\s\S]*)\))?$/.exec(text);
  if (!found) return { error: "A rule is Tool or Tool(specifier), such as Bash(npm publish:*)." };
  const tool = found[1]!;
  const spec = found[2]?.trim();
  if (spec === "") return { error: `Say what ${tool} may not do between the brackets, or leave the brackets out.` };
  if (tool.startsWith("mcp__")) {
    if (!/^mcp__.+__.+$/.test(tool)) return { error: "A tool's full name is written mcp__server__tool, such as mcp__clots__email_send." };
    return spec === undefined ? { tool, form: "connector" } : { error: "A tool's full name takes no specifier." };
  }
  const form = Object.hasOwn(NAMED_FORMS, tool) ? NAMED_FORMS[tool] : undefined;
  if (form === undefined || form === "native") {
    const meant = KNOWN_TOOLS.find((known) => known !== tool && known.toLowerCase() === tool.toLowerCase());
    if (meant !== undefined) return { error: `Write ${meant} with that capitalisation.` };
    return { tool, form: "native", ...(spec === undefined ? {} : { spec }) };
  }
  if (spec === undefined) return { error: `${tool} takes a specifier, such as ${tool}(...).` };
  const problem = FORMS[form].check(spec);
  return problem === undefined ? { tool, spec, form } : { error: problem };
}

/** Whether a daemon-matched rule covers what a call acts on. A native rule is Claude Code's to match: never true. */
export function matchesRule(rule: ParsedRule, value: string): boolean {
  if (rule.form === "native") return false;
  return FORMS[rule.form].match(rule.form === "connector" ? rule.tool : rule.spec!, value);
}

/** A rule's identity: the same rule cannot be listed twice in one scope. */
export const ruleKey = (e: { rule: string; clot?: string }): string => `${e.clot ?? "*"}\n${normaliseRule(e.rule)}`;

export const PermissionEntrySchema = z.strictObject({
  rule: z
    .string()
    .transform(normaliseRule)
    .superRefine((rule, ctx) => {
      const parsed = parseRule(rule);
      if ("error" in parsed) ctx.addIssue({ code: "custom", message: parsed.error });
    }),
  action: z.enum(PERMISSION_ACTIONS),
  clot: z.string().min(1).max(100).optional(),
  note: z.string().max(PERMISSION_NOTE_MAX).optional(),
});

export const PermissionsSchema = z.array(PermissionEntrySchema).superRefine((list, ctx) => {
  const seen = new Set<string>();
  list.forEach((entry, i) => {
    const key = ruleKey(entry);
    if (seen.has(key)) ctx.addIssue({ code: "custom", message: `${entry.rule} is listed twice for ${entry.clot ?? "all Clots"}.`, path: [i, "rule"] });
    seen.add(key);
  });
});

/** A rule the configuration file holds that is not applied, and why. */
export const skippedRuleSchema = z.object({ rule: z.string(), clot: z.string().optional(), error: z.string() });
export type SkippedRule = z.infer<typeof skippedRuleSchema>;

/** GET and PUT /permissions. `version` names the list as it was read: a save against another is refused. */
export const permissionsViewSchema = z.object({
  rules: z.array(z.object({ rule: z.string(), action: z.enum(PERMISSION_ACTIONS), clot: z.string().optional(), note: z.string().optional() })),
  skipped: z.array(skippedRuleSchema),
  clots: z.array(z.string()),
  version: z.string(),
  /** Clots left out of a rule every Clot has, by an approved change. */
  exclusions: z.array(z.object({ rule: z.string(), clot: z.string() })).optional(),
});
export type PermissionsView = z.infer<typeof permissionsViewSchema>;

export const savePermissionsSchema = z.strictObject({ rules: PermissionsSchema, version: z.string().min(1).max(128) });
export type SavePermissions = z.infer<typeof savePermissionsSchema>;
