/**
 * A fake importer for the end-to-end tests: the import, plugin, rule, skill and service routes of the daemon, all in memory.
 * The test's controls (fake-daemon.mts) reset it, make a row fail, offer a held update, and read what was posted:
 * POST /import/reset, /import/knobs {failRow?, composio?}, /import/posted.
 */
import { NEEDS_ADDRESS } from "@clots/ui-api-schemas";
import { ApiError, ApiResult, type UiApi } from "@clots/daemon/ui-api/server.js";

interface Row {
  key: string;
  name: string;
  state: "pending" | "working" | "done" | "failed";
  reason?: string;
  canUpload?: boolean;
}

interface Item {
  key: string;
  kind: string;
  name?: string;
  path?: string;
  clot?: string | null;
}

const initialPlugins = () => [
  { name: "pro-skills", scope: "all", kind: "git", origin: "hacker4ofakind/pro-skills", version: "0.1.0", checkedAt: Date.UTC(2026, 11, 2, 9), marketplace: "pro-skills-dev" },
  { name: "supabase", scope: "clot", clot: "Truecast", kind: "git", origin: "anthropics/claude-plugins-official", version: "1.0.0", held: { version: "1.1.0" }, marketplace: "claude-plugins-official" },
];
const initialRules = () => [{ path: "CLAUDE.md", firstLine: "# How I work" }];
const initialSkills = () => [
  { scope: "all", source: "taught", type: "skill", name: "book-a-room", description: "Books a meeting room." },
  { scope: "all", source: "imported", type: "skill", name: "tidy", description: "Tidy up a messy file." },
  { scope: "clot", clot: "Truecast", source: "imported", type: "command", name: "ship", description: "Ship the current work." },
];
const initialServers = () => [{ name: "context7", url: "https://mcp.context7.com/mcp", clot: "Truecast", status: "connected", container: false, callable: true }];

export function registerFakeImport(api: UiApi, hasAddress: () => Promise<boolean> = async () => true) {
  let plugins: Record<string, unknown>[] = initialPlugins();
  let rules = initialRules();
  let skills: Record<string, unknown>[] = initialSkills();
  let servers: Record<string, unknown>[] = initialServers();
  let failRow: string | undefined;
  let composio = true;
  const jobs = new Map<string, { rows: Row[]; polls: number }>();
  const posted: { path: string; body: unknown }[] = [];
  const record = (path: string, body: unknown) => void posted.push({ path, body });

  api.route(
    "POST",
    "/import/files",
    (req) => {
      record("/import/files", req.body);
      return { ok: true };
    },
    { maxBytes: 26 * 1024 * 1024 },
  );
  api.route(
    "POST",
    "/import",
    (req) => {
      record("/import", req.body);
      const body = req.body as { importId: string; items: Item[] };
      const rows: Row[] = body.items.map((item) => {
        const name = item.name ?? item.path ?? `Memories for ${item.clot}`;
        // A fetch that fails: the plugin can be uploaded instead. Sent as its files, it comes over.
        if (item.kind === "git-plugin" && name === failRow) return { key: item.key, name, state: "failed", reason: "The repository could not be downloaded. It may be private or no longer exist.", canUpload: true };
        return { key: item.key, name, state: "done" };
      });
      jobs.set(body.importId, { rows, polls: 0 });
      return new ApiResult(201, { ok: true });
    },
    { maxBytes: 26 * 1024 * 1024 },
  );
  api.route("GET", "/import/:id", (req) => {
    const job = jobs.get(req.params.id!);
    if (!job) throw new ApiError(404, "That import is no longer known.");
    job.polls++;
    if (job.polls < 2) return { state: "running", rows: job.rows.map((row) => ({ key: row.key, name: row.name, state: "working" })) };
    return { state: "done", rows: job.rows };
  });

  api.route("GET", "/plugins", () => ({ plugins }));
  api.route("DELETE", "/plugins/:name", (req) => {
    plugins = plugins.filter((p) => p.name !== req.params.name);
    return { ok: true };
  });
  api.route("POST", "/plugins/:name/update", (req) => {
    record(`/plugins/${req.params.name}/update`, req.body);
    plugins = plugins.map((p) => (p.name === req.params.name ? { ...p, version: "1.1.0", held: undefined } : p));
    return { ok: true };
  });
  api.route("GET", "/rules", () => ({ rules }));
  api.route("DELETE", "/rules", (req) => {
    rules = rules.filter((r) => r.path !== req.query.get("path"));
    return { ok: true };
  });
  api.route("GET", "/skills", () => ({ skills }));
  api.route("DELETE", "/skills/imported/:type", (req) => {
    skills = skills.filter((s) => !(s.source === "imported" && s.type === req.params.type && s.name === req.query.get("name")));
    return { ok: true };
  });

  api.route("POST", "/import/services/match", (req) => {
    record("/import/services/match", req.body);
    const { servers: asked } = req.body as { servers: { id: string; name: string }[] };
    const matches = composio ? Object.fromEntries(asked.filter((s) => s.name === "supabase").map((s) => [s.id, { slug: "supabase", name: "Supabase" }])) : {};
    return { composio, matches, configured: servers.map((s) => s.name) };
  });
  api.route("POST", "/import/services/mcp", async (req) => {
    record("/import/services/mcp", req.body);
    const { server, clot } = req.body as { server: { name: string; url?: string; command?: string; args: string[] }; clot: string | null };
    // A server with "signin" in its address asks for a sign-in, which needs the public address.
    if (server.url?.includes("signin") && !(await hasAddress())) throw new ApiError(409, NEEDS_ADDRESS, { needsAddress: true });
    servers = [...servers, { name: server.name, ...(server.url ? { url: server.url } : { command: [server.command, ...server.args] }), clot, status: "connected", container: !server.url, callable: true }];
    return { ok: true, name: server.name, oauth: false, status: "connected" };
  });
  api.route("DELETE", "/integrations/mcp/:name", (req) => {
    record(`/integrations/mcp/${req.params.name}`, {});
    servers = servers.filter((s) => s.name !== req.params.name);
    return { ok: true };
  });

  return {
    mcpServers: () => servers,
    knobs(k: { failRow?: string; composio?: boolean }) {
      failRow = k.failRow;
      if (k.composio !== undefined) composio = k.composio;
    },
    posted: () => posted,
    reset() {
      plugins = initialPlugins();
      rules = initialRules();
      skills = initialSkills();
      servers = initialServers();
      failRow = undefined;
      composio = true;
      jobs.clear();
      posted.length = 0;
    },
  };
}
