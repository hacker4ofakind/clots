# Onboarding Stage 2: importing a Claude Code setup — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: pro-skills:executing-plans. This plan gives structure and decisions, not code. You write the implementation (TDD per task). Track tasks with the checkboxes. After all tasks, run the **Manual Verification Checklist** (or hand it to the user if they asked to do it), then fill in **Implementation Notes**.

**Goal:** From Settings, a user picks their `~/.claude` folder and brings plugins, skills, agents, commands, rules, project memories and MCP services into their Clots; git plugins keep updating.
**Specs:** `.superpowers/specs/2026-12-01-clots-onboarding-and-import-design.md`, section 4, 4.1 to 4.9 (this stage; 6 for testing). Section 5 is Stage 3. Stage 1's plan: `2026-12-01-clots-onboarding-stage-1-sign-in.md`.
**Architecture:** The browser scans the picked folder and posts a manifest. The daemon fetches git plugins with the Claude plugin CLI in a throwaway container, turns every source (git, upload, loose skills) into the same allow-list copy under `data/plugins/`, and copies those bytes into each Clot's container at `/opt/clots/plugins/`, which the runner passes as SDK `plugins`. Rules are kept by the daemon and appended to every Clot's system prompt; project memories are held on disk until the Clot's container takes them; MCP services are handed to the existing Composio configurer or written to `mcpServers`, where Clots call them through a new `mcp_call` tool and command servers run in containers of their own.
**Tech Stack:** Node + TypeScript daemon (`tsx`), Docker CLI, Claude Code plugin CLI (2.1.332 probed), better-sqlite3, zod in `packages/ui-api-schemas`, `yaml`, Next.js, the File System Access API, vitest, Playwright.

Open Docker Desktop first and check `docker info`.

## Global Constraints

- Nothing outside the spec 4.1 list is opened by the scanner. `settings.json` is read only for `enabledPlugins` and nothing from it is sent. `.credentials.json` and transcript contents (beyond the first 64 KB of one `.jsonl` per project with memories) never leave the browser. The directory handle is never stored.
- MCP `env` and header values are never shown, logged, sent to a model, uploaded inside files, or written to `clots.config.json`.
- Limits: skill folder 5 MB and 500 files; single file 1 MB; one upload request 4 MB encoded; `POST /import` body 20 MB; web proxy body 26 MB. A fetched plugin has the same per-file and per-skill limits and 50 MB in all.
- Never uploaded or copied from a skill or plugin folder, and not counted against its limits: `.git/`, `node_modules/`, `__pycache__/`, `.venv/`, `.DS_Store`, `Thumbs.db`; secret files (`.env`, `.env.*` except `.example`/`.sample`/`.template`, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `.credentials.json`, `.mcp.json`); and anything a `.gitignore` inside that skill or plugin ignores.
- Plugin identity is name plus marketplace, for rows, imports, dependencies and updates.
- All imported rules together are at most 40 KB.
- A plugin copy holds only skills, agents, commands and a `plugin.json` of `name`, `version`, `description`. Frontmatter keys `hooks`, `mcpServers`, `permissionMode` are removed. A file the manifest or entry names for `mcpServers` or `hooks` is left out of the copy, also inside a component folder.
- Container paths: `/opt/clots/plugins/<name>/` (root-owned, `a+rX,go-w`), `/etc/claude-code/managed-settings.json` holds `{"allowManagedHooksOnly": true, "disableSkillShellExecution": true}`, merged into whatever the image's own file holds.
- Host paths: `data/plugins/<name>/`, `data/plugins-held/<name>/`, `data/import/staging/<importId>/`, `data/import/memory/<clot slug>/`. Beside a plugin while it is written: `.<name>.tmp-<hex>` and `.<name>.old-<hex>`, which no plugin name can be.
- Reserved plugin names: `clots`, `imported`, `imported-*` (compare lowercase).
- Marketplace sources accepted: `github` `owner/name` (optional ref) or an `https://` git URL with no user info (optional ref).
- The fetcher never passes `-y` or `--accept-command`, gets no env but `GIT_TERMINAL_PROMPT=0`, and mounts nothing.
- Dependency changes, only these, made with pnpm: `yaml` in `web` at the root's version; `ignore` 7.x (already in the lockfile) in `packages/ui-api-schemas`; a pnpm override raising `cross-spawn` to `>=7.1.0` (GHSA-ghv9-86vm-4v8m, Windows command injection in how MCP stdio servers are spawned).
- Body-less POSTs from the web app pass `body: {}`.
- User-facing strings, verbatim:
  - "Open Clots on a computer in Chrome or Edge to import."
  - Picker card: the folder's place (`C:\Users\<you>\.claude` on Windows, `~/.claude` elsewhere); on macOS also "Press Cmd+Shift+. to show hidden folders."
  - "Import its skills too" · "Its hooks are left out" · "Doesn't update" · "Updates automatically" · "Uploaded" · "None" · "All Clots" · "Upload it instead"
  - "Nothing to import: it only has hooks" · "Nothing to import: it has no skills, agents or commands"
  - "A plugin named {name} is already imported"
  - Summary ends: "Send /close in a Clot's chat to use them now"
  - Update note: "Updated {plugin} from {old} to {new}." Ask: "{plugin} {new version} adds hooks or MCP servers. Update anyway? Its hooks stay off either way."
  - Row error: "Couldn't check for updates: {reason}"
  - Services: "Composio: {toolkit}" · "MCP server: {url or command}" · "Runs in its own container on your Clots server" · "Set them up"
  - Page title and nav label: "Skills and plugins". Section titles "Plugins", "Skills", "Rules", "Import from Claude Code".
  - Linux picker hint: "Press Ctrl+H to show hidden folders."
  - "Already imported" · "Already connected" · "Needed by {plugin}" · "Files it imports with @ are not brought over" · "Not in {Clot}: {reason}" · "Waiting for an update check"
  - "Sign-in needed. Open the link in {Clot}'s chat within 10 minutes" · "Added, but it didn't start: {reason}"
  - "Discard this import?" · "Some services aren't connected yet. Close anyway?" · "{scope} stops seeing it at the next session. Send /close to apply now." (for something every Clot has, "Every Clot stops seeing it…")
  - "Off in your Claude Code" · "Left out: {names}" · "Your rules would be over 40 KB" · "Update {version} is waiting: it adds hooks or MCP servers" with "Update"
  - Removing a rule: "{path}: Clots stop following it at their next session. Send /close to apply now."
  - "Added. Still starting; check Integrations in a few minutes." · Integrations section "MCP servers" · "Watch only"

## File Map

Shared
- `packages/ui-api-schemas/src/import.ts` (create, re-exported from `index.ts`): `memoryFolderName`, limits, name and path checks, marketplace source rule, `componentPaths`, `excludedFiles`, request and response schemas.

Daemon (`src/import/`, all new)
- `index.ts`: builds the importer from injected dependencies; `daemon.ts` calls only this.
- `plugin-copy.ts`: the pure allow-list builder. `store.ts`: `ImportStore` (SQLite) and the on-disk plugin folders. `fetcher.ts`: the CLI in a throwaway container. `sync.ts`: copies the set into Clot containers, writes managed settings. `rules.ts`: the rules block for the system prompt. `memories.ts`: held project memories. `service.ts`: staging, import jobs, remove, summary. `updates.ts`: the 24 h check. `services.ts`: Composio matching and `mcpServers` entries.
- `src/asks/plugin-update.ts` (create); `src/asks.ts` (modify: kind name).
- `src/ui-api/routes/import.ts`, `routes/skills.ts` (create; the `/skills` routes move here from `teach.ts`); `src/integrations/jobs.ts` (`catalogue()`).
- MCP: `src/mcp/calls.ts`, `src/mcp/clean.ts`, `src/mcp/container.ts`, `src/asks/mcp.ts` (create); `src/mcp/hub.ts`, `src/config.ts`, `src/tools.ts`, `src/axes.ts`, `src/agent/tool-server.ts`, `src/workers.ts`, `src/watch.ts`, `docker/Dockerfile` (modify).
- Modify: `src/store.ts` (construct `ImportStore`), `src/agent/runner.ts` (`pluginDirs`, `userRules`), `src/agent/container.ts` (copy helpers), `src/agent/memory-folder.ts` (`memoryDir` uses `memoryFolderName`; project memory scripts), `src/daemon.ts` (wiring), `deploy/backup.sh` (`data/plugins`, `data/plugins-held`, `data/import/memory`).

Web
- `web/lib/import/scan.ts`, `request.ts`, `rows.ts`, `run.ts` (create).
- `web/components/clots/integration-dialog/index.tsx` (a connect-only mode), `web/components/clots/chat-parts.tsx` (a note of several lines keeps them, read from the left).
- `web/components/clots/import/{picker-card,checklist,services-step,import-dialog}.tsx` (create).
- `web/components/clots/settings/skills.tsx` (rewrite as Skills and plugins), `settings/frame.tsx`, `web/app/api/d/[...path]/route.ts` (`"import"`, `"plugins"`, `"rules"` in `AREAS`).
- `web/e2e/fake-import.mts`, `web/e2e/import.spec.ts`, `web/e2e/fixtures/claude-home/` (create); `fake-daemon.mts` (modify).

Other: `scripts/spike-plugins.ts`, `scripts/spike-mcp-container.ts`, `tests/fixtures/plugins/`, tests per task, `README.md`, `CLAUDE.md`, `CONTRIBUTING.md`.

## Key Decisions & Gotchas

**Probe results (Claude Code 2.1.332 in `clots-clot:dev`, no login).**
- `claude plugin install <p> --marketplace <owner/repo> --json` works non-interactively and prints one JSON line (`outcome: "ok"|"failed"`, `message`, `failureCode`). The id is `<plugin>@<marketplace manifest name>` (`pro-skills@pro-skills-dev`).
- `claude plugin list --json` gives `id`, `version`, `installPath`, `mcpServers`; ids ending `@builtin` are the CLI's own: skip them. `~/.claude/plugins/installed_plugins.json` also holds `gitCommitSha`.
- Files land in `~/.claude/plugins/cache/<mkt>/<plugin>/<version>/` (with `.in_use` markers); marketplaces in `~/.claude/plugins/marketplaces/<mkt>/`.
- No version argument exists. Pinning the official marketplace by commit is refused. This is why the fetch happens once and the daemon copies.
- A private or missing repository fails fast with a long message: show a short reason, log the rest.
- For a relative-path plugin with no declared version, `version` is the marketplace's commit (12 hex), so it moves on any marketplace commit. Compare the copy's hash, never the version.

**Plugin layouts seen on a real machine** (use them as fixtures):
- supabase: `"skills": "./skills/"`, `"mcpServers": "./agents/claude/.mcp.json"`. So `.mcp.json` files can sit inside `agents/`: take only `*.md` from agents and commands.
- rust-analyzer-lsp: no `plugin.json` at all; the marketplace entry carries `lspServers` and `strict: false`. The builder must work from the entry alone, and this plugin is "Nothing to import".
- exa: `mcpServers` inline in `plugin.json`, with a header that is not a secret. All header values are treated as secrets anyway.
- context7: `.mcp.json` as `{"mcpServers": {...}}`; the flat form `{name: {...}}` also exists.
- pro-skills: `agents/` and `skills/`, no `commands/`; installed through a `directory` marketplace whose folder is `~/.claude/plugins/pro-skills` (not under `cache/` or `marketplaces/`), with `.git/config` naming `https://github.com/hacker4ofakind/pro-skills.git`.
- `~/.claude/skills/synced/` has no `SKILL.md` and 229 files: not a skill, skipped silently.
- The same plugin appears with `scope: "user"` and `scope: "local"` at different versions; local-only ones repeat per worktree `projectPath`. One row per `name@marketplace`: the user install's files, else the newest `lastUpdated`.

**One builder.** `buildPlugin` takes a map of files and returns the copy; the fetcher, an upload and the loose-skill plugins all go through it. The fetcher exports only the manifest files first, computes `componentPaths`, then exports those roots, so assets and tests are never pulled.

**The fetch container.** `docker run -d --rm --label clots.fetch=1 --network clots-fetch --cap-drop ALL --security-opt no-new-privileges --memory 1g --pids-limit 256 -e GIT_TERMINAL_PROMPT=0 <image> sleep 900`; one per marketplace source per run (two sources can share a manifest name). An `npm` source may run install scripts, which is why it holds nothing. Remove leftovers by label at daemon start. Each `docker exec` has a 180 s limit. Export with a node script in the container (the pattern of `MOVE_CREDENTIALS_SCRIPT`), `lstat` every entry and skip links, rather than `docker cp` out: links do not survive a Windows host.

**Global memory trap.** `GlobalMemory.check` reads a global file missing from an existing memory folder as the Clot deleting it, and removes it from every Clot. `sync` writes the full set only when the folder does not exist. So anything that creates a memory folder (held project memories) must first `addMemoryRestore(clot, file)` for every approved global memory. Test this first.

**Held memories apply only between turns**: after `memory.afterTurn` at start and in `beforeTurn`. They never run while the Clot is busy, and the held folder is deleted only after the container write succeeded.

**Plugin sync follows the container, not memory.** `/opt/clots/plugins` is in the container's own layer, so a recreated or re-cloned container starts empty. Each copy carries a `.clots-hash` file. At start, read what is there and bring it to the set; afterwards a daemon-wide revision number tells `beforeTurn` whether to look again, so an unchanged set costs no `docker exec`. Copy to `.new-<name>` (a plugin name may hold dots, so `<name>.new` could be another plugin), `chown`/`chmod`, then swap as below. The runner gets only directories that were synced in this container.

**Fail closed.** If managed settings cannot be written, or Task 1 shows a setting does not do its job, no imported plugin directory is passed to that runner. If `allowManagedHooksOnly` stops the SDK's callback hooks (the main session's lock), stop and tell the user: the design needs to change. The managed settings are merged by a node script (`WRITE_MANAGED_SCRIPT`), so a file that is not a JSON object fails the write; the file stays 0644, as Claude Code runs as the Clot's user and must read it.

**Frontmatter stripping.** Handle a UTF-8 BOM and CRLF before looking for `---`, or a `hooks` block slips through. Use `yaml`'s document API to delete keys. When parsing fails (unquoted colons in a description are common), keep the file only if no line matches `^\s*["']?(hooks|mcpServers|permissionMode)["']?\s*:`.

**Uploads lose file modes and come from Windows**: the shebang rule in Global Constraints applies to every copy.

**Paths are checked on both sides** by the shared `isSafeRelativePath`: `/`-separated, no empty, `.` or `..` segment, no leading `/`, drive letter, backslash, control character, `:` or trailing dot or space (the host may be Windows). Keys and import ids are patterns (`^[a-z0-9-]{1,64}$`), never used as paths unchecked.

**Per-route body limit.** `UiApi.route` defaults to 256 KB. Both import POSTs set `maxBytes` to 26 MB.

**Services take no model for MCP.** The daemon writes the entry. A command server it writes is `container: true` (Task 10); hand-written ones still run on the host. `McpServerSchema` allows only env key *names* as values and `NAME = ^[a-z0-9][a-z0-9-]*$` for server names: slugify. A header like `Bearer ${TOKEN}` becomes one `.env` value, `Bearer <what the user typed>`. In a `ServiceServer`, `${VAR}` is `{{VAR}}` with `secrets[VAR]` the default or "", and a literal value is `{{lit-N}}`.

**Clots could not call MCP tools before this stage.** The daemon's MCP client served watch recipes only: `mcp_list` was the one Clot tool, and `workerHookAnswer` refuses other `mcp__` tools. `mcp_call` is a daemon tool, so the server and its keys stay with the daemon and every call is rated in code. context7 and exa declare their tools `readOnlyHint: true` (probed); a server that declares nothing asks on every call.

**Composio comes first.** With a key, every server is looked up in Composio and only an unmatched one becomes an MCP row. Without a key (`integrationJobs === undefined`) the catalogue cannot be searched, so every service is an MCP row. The key card is Stage 3.

**One composition module.** `src/import/index.ts` exposes `atStart(clot)`, `beforeTurn(clot)`, `pluginDirs(clot)`, `startUpdates()` and what the routes need. The ordering rules (held memories, plugin sync) are tested there.

**One fetch queue.** One fetch container at a time, daemon-wide: git rows are grouped by marketplace source and the groups run in sequence, an update run being one group at a time. The store's writes are synchronous and fetching happens outside them, so Remove answers at once. An import row waiting on an update check says so.

**Write order.** `ImportStore.put` builds `data/plugins/.<name>.tmp-<hex>/`, sets the previous copy aside as `.<name>.old-<hex>` until the new one is in place, then commits the row; start removes leftovers and puts a set-aside copy back if the new one never arrived. `.clots-hash` is a file the builder writes into the host folder: sync reads it there, never from the table.

**The container swap** is `rm -rf .old-x; mv x .old-x; mv .new-x x; rm -rf .old-x`. `mv .new-x x` onto an existing folder nests the copy inside it. Replacing or removing a plugin waits while a worker of that Clot runs; additions go ahead.

**The hash leaves the version out** (`plugin.json`'s `version` is blanked for hashing), or every marketplace commit is a daily "update". A version-only change is recorded: no note, no copy.

**Names and paths are checked where they are used.** `ImportStore.put` enforces the name rules for rows, dependencies and updates alike: valid, not reserved, unique ignoring case, never replacing a row of another marketplace (the dependency fails, and with it the plugin or update). A fetched and an uploaded copy of one plugin replace each other. A `version` outside `^[A-Za-z0-9.+_-]{1,40}$` becomes the hash. Route `type` is an enum; loose names and memory file names are checked segments (memory: `^[A-Za-z0-9._-]+\.md$`, no leading dot); a `clot` must be configured before it becomes a folder; `removeLoose` deletes only what it finds by listing.

**Fetcher output is hostile** (an `npm` source may have run code first). `buildPlugin` rejects input keys that fail `isSafeRelativePath`, every disk write checks the resolved path stays under its root, and the daemon enforces the caps. Export one component root per `docker exec` with an explicit `maxBuffer`: `execFile`'s 1 MiB default, which the `MOVE_CREDENTIALS_SCRIPT` pattern uses, fails above about 750 KB.

**Dependencies are edges,** not a column: `plugin_deps(plugin, dependency)` and an `explicit` flag. A dependency's scope is its own joined with its dependants'. It goes only when it is not explicit and has no edges. A needed one has no Remove; its parent's confirm names what goes with it. The fetcher follows a dependency by `name@marketplace`. A dependency the user uploaded is left as it is, at an import and at an update, and nothing is brought for what only it needs (`reachedFrom`).

**Rules both sides apply** (`mcpServerName`, `serviceProblem`, the empty-plugin reason) live in the shared package, once.

**Rules go in the system prompt,** not memory: a Clot memory is only read when its `MEMORY.md` line seems relevant (global memory spec section 2), while the user's rules apply always. The SDK sends the appended prompt over stdin (`initialize`), so there is no command-line length limit. Main sessions and workers get them; one-offs do not.

**Left out of every copy.** One shared `excludedFiles` applies the Global Constraints list in the browser (so those files never leave it) and in `buildPlugin` (so fetched plugins too). Each `.gitignore` applies to its own subtree, parents first; a file under an ignored folder cannot be re-included. A fetched plugin that commits a file it also ignores loses it.

**Session reload.** Imported plugins and rules take effect at each Clot's next session (a resumed session keeps its system prompt); live checks send `/close` first.

**Accepted limits.** A held update does not store its dependencies: they are fetched when it is applied, and by the daily check if that fails. An approved MCP call is not tied to a session object, as nothing can change the configuration between the check and the dispatch. A contained server's `docker run` that arrives after a newer start's cleanup can fail that one connect; the next use connects. A stop between a folder swap and its database row is not reconciled; the next update check brings the two together. A staging batch that fails half way can pass the 200 MB cap by at most one 4 MB request, until it is swept. Hook files a manifest names are uploaded, as `hooks/hooks.json` is, for feature detection.

## Tasks

### Task 1: Live checks of the settings and the loading
**Files:** `scripts/spike-plugins.ts`, `tests/fixtures/plugins/`
**Build:**
- A re-runnable script that, in a throwaway Clot-image container using `CLAUDE_CODE_OAUTH_TOKEN` from `.env`, with the managed settings file written as root, runs short SDK turns (as `SdkRunner` builds them) and reports:
  1. a `PreToolUse` SDK callback hook still runs and can deny a tool call;
  2. a command hook in `~/.claude/settings.json`, in a loaded plugin and in a skill's frontmatter does not run;
  3. an inline ``!`touch /tmp/x` `` line in a plugin skill and in a plugin command does not run, for the main-session options and the worker options;
  4. a copy shaped as the builder will make it loads from `/opt/clots/plugins/<name>/` and its skill is listed as `<name>:<skill>`.
- Run the fetcher flags above and confirm the CLI still installs with them. Install one plugin with a dependency if one can be found, and record how `list --json` shows it.
- Save the `install`, `list` and failure outputs as fixtures. Record each result in Implementation Notes. If 1 fails, or 2 or 3 cannot be made to pass, stop and report.

**Done when:** `pnpm exec tsx scripts/spike-plugins.ts` prints a pass line for all four.
- [x] Task 1 complete

### Task 2: Shared names, limits and schemas
**Files:** `packages/ui-api-schemas/src/import.ts`, `index.ts`, `src/agent/memory-folder.ts`, `tests/import-schemas.test.ts`
**Produces:**
```ts
memoryFolderName(path: string): string          // drop trailing separators, then every non-alphanumeric -> "-"
IMPORT_LIMITS = { skillBytes, skillFiles, fileBytes, requestBytes, stagingBytes /* 200 MB */, rulesBytes /* 40 KB */, pluginBytes, importBytes, bodyBytes }
excludedFiles(files: { path; text? /* given for .gitignore files */ }[]): { kept: string[]; secrets: string[] /* shown as "Left out" */ }
PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/ ; isReservedPluginName(name): boolean
isSafeRelativePath(path: string): boolean
type MarketplaceSource = { type: "github"; repo: string; ref?: string } | { type: "git"; url: string; ref?: string }
componentPaths(manifest: unknown, entry: unknown): { skills: string[]; agents: string[]; commands: string[] }
declaredFeatures(files: { manifest?, entry?, mcpJson?: unknown[], hooksJson?: unknown[], frontmatters? }): { hooks: string[]; mcp: string[] }
marketplaceArg(source), declaredPaths(value), isGitUrl(url)
type ImportItem =                                // `clot: null` means All Clots
  | { kind: "git-plugin"; key; name; marketplace: string; source: MarketplaceSource; clot: string | null }
  | { kind: "snapshot-plugin"; key; name; marketplace: string; clot: string | null }
  | { kind: "skill" | "agent" | "command"; key; name; clot: string | null }
  | { kind: "rule"; key; path: string; text: string }
  | { kind: "memory"; key; clot: string; folder: string; files: { name: string; text: string }[]; index?: string }
importFilesBody = { importId; key; files: { path; data /* base64 */ }[] }
importBody      = { importId; clot /* where the summary is posted */; items: ImportItem[] }
type ImportStatus = { state: "running" | "done"; rows: { key; name; state: "pending" | "working" | "done" | "failed"; reason?: string; canUpload?: boolean }[] }
type PluginView  = { name; scope: "all" | "clot"; clot?: string /* several joined by ", " */; kind: "git" | "snapshot"; origin: string; marketplace?: string;
                    version?: string; checkedAt?: number; checkError?: string; requiredBy?: string[]; removes?: string[] /* what goes with it */;
                    syncErrors?: { clot; reason }[]; held?: { version } }
// SkillView gains source: "taught" | "imported" and type: "skill" | "agent" | "command"
type RuleView = { path: string; firstLine: string }
type ServiceServer = { name; url?: string; transport?: "http" | "sse"; command?: string; args: string[]; headers: Record<string, string>; env: Record<string, string> } // values are {{secretId}} placeholders
```
- `componentPaths` merges the default folders with the manifest's and entry's `skills`/`agents`/`commands` (string or array), dropping any path that is not safe and relative.
- Also `mcpServerName(name): string`, `serviceProblem(server, takenNames, values?): string | undefined`, and `emptyReason(paths, hasHooks)` with `emptyKind` beside it, used by the scanner and the daemon alike.
- The schema takes a memory file name as any safe single segment; `memories.ts` holds it to `^[A-Za-z0-9._-]+\.md$` at the write.

**Tests (behaviours):**
- `/workspace/repo/` → `-workspace-repo`; `C:\Users\Sam P\Documents\clots` → `C--Users-Sam-P-Documents-clots`; `memoryDir` is unchanged for both cwds.
- `..`, absolute, drive-letter, backslash, `a:b`, trailing-dot paths are refused.
- A git URL with user info, a query or a fragment, an `ssh://` or `git@` URL is refused.
- `excludedFiles`: nested `.gitignore`, a negation, an ignored folder; `.env` and `x.pem` are secrets, `.env.example` is kept.

**Done when:** `pnpm exec vitest run tests/import-schemas.test.ts` and `pnpm run typecheck` pass.
- [x] Task 2 complete

### Task 3: The allow-list copy
**Files:** `src/import/plugin-copy.ts`, `tests/plugin-copy.test.ts`
**Consumes:** `componentPaths`, `declaredFeatures`, `isSafeRelativePath`
**Produces:**
```ts
buildPlugin(i: { name: string; version?: string; description?: string; files: Map<string, Buffer>; entry?: unknown;
                 unlimited?: boolean /* the daemon-made plugins: 50 MB is one fetched plugin's limit */ }):
  { files: Map<string, Buffer>; version: string; description: string; hash: string; features: { hooks: string[]; mcp: string[] };
    contents: { type: "skill" | "agent" | "command"; name: string; description: string }[]; empty?: "only-hooks" | "nothing" }
```
- `hash` is `hashOf` from `browser/teach/skills.ts` (same fingerprint the container side can compute).
- Declared paths are re-rooted under `skills/`, `agents/`, `commands/`; a clash keeps the default folder's file.
- No version anywhere → the first 12 characters of the hash.
- A file named for `mcpServers` or `hooks` is read for the features and left out of the copy.

**Tests (behaviours):**
- A plugin with `hooks/`, `.mcp.json`, `bin/`, `monitors/` yields none of them; its features list them.
- supabase's layout keeps its skills and drops `agents/claude/.mcp.json`.
- Frontmatter with `hooks:` loses only that key; with a BOM and CRLF too; unparsable frontmatter with `hooks:` drops the file, without it keeps it.
- Hooks-only → `empty: "only-hooks"`; LSP-only from a marketplace entry → `"nothing"`.
- Shebang file: CRLF becomes LF.
- An unsafe input key is rejected; excluded, secret and gitignored files are dropped; two inputs that differ only in version hash the same.

**Done when:** `pnpm exec vitest run tests/plugin-copy.test.ts` passes.
- [x] Task 3 complete

### Task 4: The plugin set, in containers and sessions
**Files:** `src/import/store.ts`, `src/import/sync.ts`, `src/agent/container.ts`, `src/agent/runner.ts`, `src/store.ts`, `src/daemon.ts`, `tests/import-store.test.ts`, `tests/plugin-sync.test.ts`, `tests/agent-units.test.ts`
**Produces:**
```ts
// table imported_plugins(name PK, clot NULL, kind 'git'|'snapshot', marketplace /* snapshots too */, source JSON, version, hash,
//   features JSON, explicit, checked_at, check_error, held JSON {version, hash, base_hash, features, asked})
// plugin_deps(plugin, dependency); imported_items(clot NULL /* Clot name */, type, name, path, description)
// imported_rules(path PK /* relative to ~/.claude */, text, imported_at)
class ImportStore {
  list(): PluginRow[]; get(name); put(row, files: Map<string, Buffer>); remove(name): string[] /* with orphaned dependencies */
  putLoose(clot: string | null, type, name, files); removeLoose(clot, type, name); listLoose()
  wantedFor(clot: string): { name: string; dir: string; hash: string }[]   // all + the Clot's, loose plugins included
  revision(): number
  nameProblem(name, marketplace); setDependencies(plugin, dependencies); requiredBy(name); removalsOf(name); sweepOrphans()
  scopeOf(name); setChecked(name, at, error?); setVersion(name, version); hold(name, held, files); applyHeld(name)
}
class PluginSync { atStart(clot): Promise<void>; beforeTurn(clot): Promise<void>; dirs(clot): string[]; errors(plugin); forget(clot) }
RunnerOptions.pluginDirs?: () => string[]
RunnerOptions.userRules?: () => string       // "" when there are none
```
- Loose items are rows in `imported_items`; the directories `data/plugins/imported[-<slug>]/` are built from them. Listing and deleting read the table, so a deleted Clot's items stay visible. A scope with nothing left has no plugin.
- A command keeps its path below `commands/`; its name is that path without `.md` (nested names hold `/`).
- A loose item imported again under another scope moves there: it is never loaded twice.
- Copy with the `pluginInstallSteps` transport (`docker cp` from the host folder, then one root exec) and timeouts that grow with size, never the stdin base64 script taught skills use.
- `PluginSync` keeps `{error, at}` per Clot, returned by `GET /plugins` and shown on the row. After a failure `beforeTurn` retries at most every 10 minutes, and at each start.
- `turnOptions`: main sessions get `PLUGIN_DIR` then `pluginDirs()`; workers get `pluginDirs()` only; one-offs get none.
- `sync.ts` never throws (retry rule above). Steps are serialised per container.
- Wire `atStart` in `startClot` after `installPlugin`, and `beforeTurn` beside `taughtSkills.beforeTurn`.

**Tests (behaviours):**
- A global plugin is wanted by every Clot, a scoped one only by its Clot.
- Sync copies what is missing or has another hash, removes what is not wanted, leaves the rest; an unchanged revision runs no Docker command.
- A failed managed-settings write gives `dirs() === []`.
- Removing a plugin removes a dependency nothing else needs; a shared or explicitly imported one stays.
- An update of an existing plugin leaves one folder, not a nested one (run the swap script against a real shell); a running worker delays it.
- A failed sync is reported and not retried on the next turn.
- Runner options carry the dirs for main and worker, and `userRules()` ends the appended prompt of both.

**Done when:** those tests pass and `pnpm run typecheck`.
- [x] Task 4 complete

### Task 5: Fetching with the plugin CLI
**Files:** `src/import/fetcher.ts`, `tests/plugin-fetcher.test.ts` (fake `docker`)
**Produces:**
```ts
class PluginFetcher {            // new PluginFetcher({ image, docker?, log? })
  fetch(requests: { name: string; marketplace: string; source: MarketplaceSource }[], purpose?: "import" | "update"):
    Promise<Map<string /* name@marketplace */, { ok: true; plugins: { name; marketplace; files; entry; version; requiredBy?: string; dependencies: string[] }[] } | { ok: false; reason: string }>>
  running: "import" | "update" | undefined      // what "Waiting for an update check" reads
  removeLeftovers(): Promise<void>
}
```
- A ref is appended as `owner/repo#ref` or `url#ref`.
- The marketplace entry is read from the cloned marketplace's `.claude-plugin/marketplace.json`.
- Dependencies are read from manifests and entries (`list --json` names no parent) and followed by `name@marketplace`; a plugin that needs two plugins of one name fails.
- The export includes `.gitignore` files, for `excludedFiles`.
- If the installed id's marketplace differs from the requested one, fail that request.
- The `clots-fetch` network is created when missing; the container is removed on every path.
- The container's `sleep` is `180 × (2 + 3 × plugins)` seconds, at most an hour; "No such container" reads "The fetch took too long".

**Tests (behaviours):** a failed install gives a short reason and removes the container; builtin ids are ignored; dependencies come back with `requiredBy`; no argument list contains `-y`, `--accept-command` or `-v`; the export script, run on a temporary folder, skips symbolic links and anything resolving outside it (skip the case where the host cannot make links).

**Done when:** the tests pass, and a live run of the fetcher for `pro-skills` (`hacker4ofakind/pro-skills`) returns skills and agents.
- [x] Task 5 complete

### Task 6: Rules and project memories
**Files:** `src/import/rules.ts`, `src/import/memories.ts`, `src/agent/memory-folder.ts`, `src/daemon.ts`, `tests/import-rules.test.ts`, `tests/import-memories.test.ts`
**Produces:**
```ts
rulesPrompt(rules: { path: string; text: string }[]): string
class HeldMemories { hold(clot, files, index?): void; apply(clot): Promise<number> }    // never throws; answers how many new memories are past what is read of MEMORY.md
                                                                                      // a held file carries source: "<project folder>/<name>"
mergeMemories(existing: { files: Map<string,string>; index: string }, incoming): { put: Record<string,string>; index: string }
```
**Build:**
- The block starts "## The user's rules" and a line saying they come from the user's Claude Code setup and apply to all work. Each rule is headed by its path, `CLAUDE.md` first, then by path. Frontmatter is removed; a rule with `paths` gets "Only for files matching: {paths}".
- Rules are stored by source path, so importing again replaces. They are for every Clot. A rule that would take the total past 40 KB fails its row.
- Wire `userRules` into each `SdkRunner`, read at each turn.
- Memory file names are made safe for `WRITE_SCRIPT` (no spaces; index links rewritten to match). Existing same text → skipped; different → `-imported`, `-imported-2`. `MEMORY.md`: own lines stay, new lines appended, links follow renames, duplicates skipped. Then `withGlobalBlock` runs at the next global sync.
- The memory folder is `memoryDir` of `/workspace/repo`, or `/workspace` for a Clot with no repository, decided at apply time.
- Record `imported_memories(clot, file, sha256)`. A source file already imported for that Clot is skipped even if the Clot has since changed its copy, as is text equal to the file or any `-imported[-N]` sibling, so importing again adds nothing. The imported index is recorded like a file.
- A memory revised at the source gets an index line pointing at its new file even when the source's `MEMORY.md` is unchanged; a line is dropped for a known file only when it links no incoming one.
- Claude Code reads only the first 200 lines or 25 KB of `MEMORY.md`: when the merged index passes that, the summary says how many imported memories are beyond it. The Clot's own lines are never cut.

**Tests (behaviours):**
- No rules → empty string; order, headings, `paths` line, frontmatter removed.
- Holding memories for a Clot with no folder, then apply and `afterTurn`: approved global memories survive in every Clot (the trap above).
- Rename, index merge, identical-file skip, a `global-clot-x.md` import renamed `imported-global-clot-x.md`.
- A busy Clot or a failed write keeps the held folder.
- Importing the same project memories twice, with the Clot's copy changed in between, writes nothing new.

**Done when:** both test files pass.
- [x] Task 6 complete

### Task 7: Import jobs and the routes
**Files:** `src/import/service.ts`, `src/ui-api/routes/import.ts`, `routes/skills.ts`, `routes/teach.ts`, `src/daemon.ts`, `deploy/backup.sh`, `tests/import-service.test.ts`, `tests/ui-api/import-routes.test.ts`
**Consumes:** Tasks 3–6
**Produces:** routes
- `POST /import/files` → `{ok}` (idempotent per id, key and path; refused once the id has a job; 413 over the staging limit)
- `POST /import` → 201 `{ok}`; `GET /import/:id` → `ImportStatus`, 404 when unknown
- `GET /plugins` → `{ plugins: PluginView[] }`; `DELETE /plugins/:name`; `POST /plugins/:name/update` applies a held copy (409 with none)
- `GET /rules` → `{ rules: RuleView[] }`; `DELETE /rules?path=`
- `GET /skills` also returns imported items; `DELETE /skills/imported/:type?name=&clot=` removes one (`routes/skills.ts`)
**Build:**
- Changes to the set are queued as Key Decisions says. Jobs live in memory, kept an hour; staging is cleared when its job ends, at daemon start, and after an hour untouched with no job. The 200 MB limit counts all staging together. Import sets `checked_at`. A second `POST /import` with a known id answers ok and does nothing.
- Rows run independently: one failure never stops the rest. A `git-plugin` fetch failure sets `canUpload`.
- Name rules: reserved or malformed → failed row; same name from another marketplace → "A plugin named {name} is already imported"; same plugin again → replaced, fetched or uploaded. A snapshot uploaded after a failed fetch is a normal `snapshot-plugin`.
- An upload's paths are as the plugin holds them: `skills/<name>/…`, `agents/<name>.md`, `commands/<name>.md`.
- A staging batch that fails half way is still counted and swept.
- An unknown Clot as scope fails the row. An empty copy fails with the "Nothing to import" text.
- At the end, post one note in the body's `clot`: what was imported and to which Clots, what failed and why, then "Send /close in a Clot's chat to use them now" (only when plugins, skills or rules were imported).
- Backup copies `data/plugins`, `data/plugins-held` and `data/import/memory`.

**Tests (behaviours):** mixed batch with one failure; chunked upload across requests; unsafe path rejected; replace vs clash; remove deletes files and bumps the revision; summary text; routes refuse an unknown id and an oversized body.

**Done when:** both test files pass.
- [x] Task 7 complete

### Task 8: Updates
**Files:** `src/import/updates.ts`, `src/asks/plugin-update.ts`, `src/asks.ts`, `src/daemon.ts`, `tests/plugin-updates.test.ts`
**Build:**
- First run 60 s after the Clots are ready (not awaited), skipping plugins checked successfully in the last 20 hours; then every 24 h; never two at once; queued as Key Decisions says. Snapshot plugins are skipped.
- `applyHeld(name)` serves both the ask's "Update" and the Settings button, at any later time; it withdraws an open ask.
- Same hash and no new feature → record version and `checked_at`, no note. New hook event or MCP server name → keep the copy in `data/plugins-held/<name>/`, open the ask in the first Clot (`asks.open`, dedupe `name:hash`); a hash already asked is not asked again, a newer one replaces the held copy and withdraws the old ask. Otherwise swap the copy and post the note in the first Clot.
- Ask: answers `allow`/`block`, labels "Update"/"Keep this version", silence keeps the installed version. Removing the plugin withdraws it. `interrupted`: closed as failed, stays held. Check how the web app maps ask kinds (icons, labels) and add `plugin-update`.
- A failed check sets `check_error`, logs, and clears it at the next success. A dependency that appears in an update is added; one no longer needed is removed.
- `held.asked` is set only when `asks.open` answered "filed" (it returns, without throwing, when the Clot already has `maxProposals` asks open). Any re-import or removal clears `held` and withdraws its ask; applying a held copy first checks the installed hash is still `base_hash`.
- Applying a held update checks that plugin again at once, in the background (`PluginUpdates.settled()` resolves when done), which brings the dependencies of the new release.
- An update checks every dependency's name before it changes anything, and writes the parent, the dependencies and the edges together before it says, asks or withdraws anything. A dependency the user uploaded stays.
- A fetched result is dropped when the plugin's hash, kind, marketplace or source changed meanwhile.

**Tests (behaviours):** the four outcomes; a plugin checked an hour ago is skipped at start; no second ask after a no or a timeout; a declined update applied later from the route; a failed fetch keeps the installed copy; a new-feature update applied on allow.

**Done when:** `pnpm exec vitest run tests/plugin-updates.test.ts` passes.
- [x] Task 8 complete

### Task 9: Calling MCP servers
**Files:** `src/mcp/calls.ts`, `src/asks/mcp.ts`, `src/asks.ts`, `src/mcp/hub.ts`, `src/config.ts`, `src/tools.ts`, `src/axes.ts`, `src/agent/tool-server.ts`, `src/agent/prompts.ts`, `src/workers.ts`, `src/watch.ts`, `src/mcp/oauth.ts`, `src/conversation/activity-lines.ts`, `src/daemon.ts`, `routes/integrations.ts`, `routes/settings.ts`, `packages/ui-api-schemas`, `web/components/clots/settings/integrations.tsx`, `clots.config.example.json`, `plugin/skills/configuring-the-daemon/SKILL.md`, `tests/mcp-calls.test.ts`
**Produces:**
```ts
McpServer gains clot?: string, callable: boolean /* default false */            // both kinds
ToolInfo gains destructive: boolean
class McpCalls { call(ctx: ActionContext, a: { server; tool; args }): Promise<string>; execute(o: { clot; server; tool; args }): Promise<{ ok; text }> }
DaemonTools.mcpCall?(a)  ;  WorkerTools.mcpList?(), mcpCall?(a)
GET /integrations also returns mcpServers: { name; url?; command?: string[]; clot: string | null; status; reason?; container: boolean; callable: boolean }[]
DELETE /integrations/mcp/:name
McpHub gains server(name) (for masking and per-Clot listing), describe(clot?), settle(name, ms)
WorkersDeps.mcp
```
**Build:**
- The hub and `McpCalls` are made in `daemon.ts` before the API listens: `GET /integrations` reads the hub.
- A call is refused, and a yes withdrawn, when the server's entry changed while its tools were being listed. The hub discards a connect that a removal or change of its server overtook.
- `watch_try`'s failure text wraps the server's error as data.
- Follow `composio/actions.ts` and `asks/composio.ts`. Read-only means `readOnlyHint` true and `destructiveHint` not true: it runs. Anything else from a main session is an `mcp` ask (allow, block, typed reply, deadline, interrupted); the payload keeps a hash of the whole entry (command, args, URL, env and header names and values, `container`, `clot`). A yes recomputes it and checks the Clot may still use the server and the tool exists, else it is withdrawn. A worker is refused such a call and told to ask the main session.
- Without `callable: true`, `mcp_call` refuses ("watch only"; the user adds the mark to the entry) and Integrations shows "Watch only". Hand-written entries therefore keep today's reach on upgrade. The example config shows `clot`, `callable` and `container`; the configuring skill says what `callable` does.
- Workers get the read-only calls whatever started them, outsider text included (decided: do not narrow it).
- `mcpCall` is `LOW` in `TOOL_AXES` (it rates itself). Limits: 6,000 characters of arguments, 30 calls a turn, 300 a Clot a day, its own counters. Results are wrapped as `untrustedResult` is, clipped at 20,000 characters (Composio's 4,000 would cut documentation lookups).
- Scope is enforced in `McpCalls`, `mcp_list` and watches. A watch recipe naming a scoped server is accepted only in that Clot's rule file. `noteNewServers`, `tellServer` and sign-in links go to that Clot; the note names `mcp_call`.
- A `clot` that is not a Clot skips that server with a reason, never the whole file. Deleting a Clot lists its MCP servers among what must go first.
- Remove goes through `configStore.update`, drops the hub's session and removes keys nothing else uses.
- Update the system prompt and `mcp_list`'s description. Check how the web app maps ask kinds and add `mcp`.
- The watch tools are a second way in, and obey the same rules. `watch_try` and the running `Watcher` check scope at call time and treat a destructive tool as not read-only; `watch_try` counts against the MCP limits; a `watch` edit with `notReadOnly: true` on an MCP server is always put to the user (today it applies unasked and then calls the tool on a timer).
- One function cleans every MCP reason, error and result before it is stored, logged, returned or shown: that server's env and header values (and what follows `Bearer `) become `***`, control characters go, an error is clipped to 500 characters. A model sees a server-written error only inside the untrusted wrapper.
- OAuth rows are `oauth:<name>:*`, by name alone. Store the URL with them and drop them on a mismatch; any removal or URL change (Remove, `config_set`, a hand edit) deletes them and the cached provider, or the next server of that name receives the token.

**Tests (behaviours):** read runs, undeclared and destructive ask; a yes runs the shown arguments, a changed server withdraws it; worker write refused; an entry without `callable` is listed and watched but not called; another Clot neither lists, calls nor watches a scoped server; limits; Clot delete refused; Remove clears keys; `watch_try` and a running watch honour scope; a `notReadOnly` watch asks; a fake server that prints its key leaks it nowhere; a changed URL sends no old token.

**Done when:** `pnpm exec vitest run tests/mcp-calls.test.ts`, both typechecks and web lint pass.
- [x] Task 9 complete

### Task 10: Command servers in containers
**Files:** `src/mcp/container.ts`, `src/mcp/hub.ts`, `src/config.ts`, `docker/Dockerfile`, `src/daemon.ts`, `tests/mcp-container.test.ts`, `scripts/spike-mcp-container.ts`
**Produces:** a command server's `container?: boolean`; `mcpRunArgs(o: { name; image; command; args; envKeys }): string[]`; `class McpContainers { prepare(name); remove(name, o); sweep() }`; `removeServerContainer(name, o: { volume: boolean }): Promise<void>`; `dropStaleCaches(state, servers, containers?)`
**Build:**
- `docker run -i --rm --init --name clots-mcp-<name> --label clots.mcp=1 --network clots-mcp-<name> --cap-drop ALL --security-opt no-new-privileges --memory 512m --pids-limit 256 -v clots-mcp-<name>-cache:/home/clot -e KEY… <image> <command> <args…>`.
- `-e` takes names only; values go in the docker client's own environment (as `dockerExecArgs`). That client therefore reads them, hence the `DOCKER_*` refusal.
- Killing the `docker run -i` client does not stop the container: `docker rm -f` before an open, on every drop and on Remove (which also removes the volume and network), and a label sweep at daemon start.
- A first start downloads packages: connect timeout 5 minutes (the MCP SDK's default is 60 s) and a "starting" state. Keep the tail of stderr, ignored today, as the failure's reason, through Task 9's cleaning function.
- A command server whose command or args change, or that is removed by any route, loses its cache volume. `dropStaleCaches` keeps what each contained server ran in the store, so a change made while the daemon was down drops it too.
- `prepare` answers the removal of that start's container, which does nothing once a later start has taken the name.
- Image: `bun` 1.4.5 and `uv`/`uvx` 0.13.12, copied from their official images. The rebuilt image recreates Clot containers, which then have them too.
- The spike starts one `npx`, one `uvx` and one `bunx` server with these flags and lists their tools; run it on x64, and on arm64 at deploy.

**Tests (behaviours):** argument list (no values, no volume but the cache, no Docker socket); hand-written command servers still spawn on the host; removal calls; leftover sweep.

**Done when:** `pnpm run image`, the tests and `pnpm exec tsx scripts/spike-mcp-container.ts` pass.
- [x] Task 10 complete

### Task 11: Services
**Files:** `src/import/services.ts`, `routes/import.ts`, `tests/import-mcp.test.ts`, `pnpm-workspace.yaml` or `package.json` (override)
**Produces:**
- `POST /import/services/match` `{ servers: { id; name; plugin; url? }[] }` → `{ composio: boolean; matches: Record<id, {slug,name}>; configured: string[] }`
- `POST /import/services/mcp` `{ server: ServiceServer; secrets: Record<string, string>; clot: string | null }` → `{ ok, name, oauth: boolean, status: "connected" | "starting" | "needs login" | "failing" | "not connected", reason? }` or 400/409 with the reason
**Build:**
- First, the `cross-spawn` override; `pnpm audit --prod` no longer lists GHSA-ghv9-86vm-4v8m.
- Candidates, in order: the server name, the plugin name, the URL host's registrable label (`mcp.supabase.com` → `supabase`; none for an IP or localhost). Each is normalised (lowercase, punctuation and the words `mcp`, `server`, `plugin` dropped) and must equal a toolkit's normalised slug or name; the first hit wins. No substring or fuzzy match. `composio: false` without jobs.
- Match in one pass over a new `jobs.catalogue()` (the cached list; `toolkits(q)` waits up to 5 s on webhook flags). Take no host candidate from a shared hosting suffix (`vercel.app`, `netlify.app`, `workers.dev`, `railway.app`, `onrender.com`, `fly.dev`, `herokuapp.com`, `run.app`) or a two-part suffix (`co.uk`, `com.au`).
- Writing: inside one `configStore.update(plan)`, as `POST /inboxes` does: the name check (409), key names (`MCP_<SERVER>_<NAME>`, numbered if taken), `setKey` with `keyUndo`, and the `mcpServers` patch. Never `json()` then `save()`: parallel rows would drop each other. The probe runs before it; the web sends rows one at a time.
- The entry gets `callable: true`, `clot` (when one was chosen) and, for a command, `container: true`. `serviceProblem` also refuses a `docker` command and `DOCKER_*` env names. Env names must match `^[A-Za-z_][A-Za-z0-9_]*$` and are compared ignoring case (Windows does); a command server also may not set `USERPROFILE`, `APPDATA`, `XDG_*` or `*_PROXY`.
- The answer waits briefly for the hub's first connect, so a sign-in or a command that did not start is reported.
- A URL server with no headers is probed with an unauthenticated MCP `initialize` (10 s, no redirects); 401 → `oauth: true`.
- `serviceProblem` (daemon re-checks it) refuses: `${…}` in command, args or URL; `HOME`, `PWD`, `USER` or `CLAUDE_PLUGIN_ROOT` references anywhere, env included; `sse`; anything that looks secret in any argument or the URL (userinfo, secret-named flags, query names and `NAME=value` pairs, `Authorization`/`Bearer` text, prefixes `sk-`, `ghp_`, `github_pat_`, `xox`, `eyJ`, long random path segments); headers on a non-loopback `http://` URL; env names that change what runs (`PATH`, `HOME`, `NODE_OPTIONS`, `NODE_PATH`, `LD_*`, `DYLD_*`, `PYTHON*`, `BASH_ENV`, `npm_config_*`); relative file paths as command or argument.
- Values accept `${NAME}` and `${NAME:-default}` (the default pre-fills the field). An empty value for a needed name is refused.
- Composio rows use the existing `POST /integrations/configure` with `audience: "team"` (destructive writes are checked first, `rateComposioCall`), `selfIsUser: true`, `events: false` and the row's `clot`; no daemon change.

**Tests (behaviours):** `linear-mcp`, a server named `api` in the `supabase` plugin and `mcp.notion.com` each match their toolkit, and a near-name does not; entry and keys written, no value in the config or any log line; rollback; each refusal; `Bearer {{id}}` composes; 401 probe sets oauth.

**Done when:** the test passes.
- [x] Task 11 complete

### Task 12: The scanner
**Files:** `web/lib/import/{scan,request,rows,run}.ts`, `web/tests/import-{scan,request,rows,run}.test.ts`, `web/e2e/fixtures/claude-home/`, `web/package.json`
**Produces:**
```ts
scan(root: FileSystemDirectoryHandle): Promise<Manifest>
// Manifest: { plugins: ScannedPlugin[] (kind git|snapshot, source?, hasHooks, off, leftOut, description, files(): Promise<UploadFile[]>, empty?, problem?,
//             projectPath? /* set only when every install of it is local or project scope */),
//             services: { plugin; server: ServiceServer; secrets: Record<string,string>; needs: string[] /* ${VAR} names */; problem? }[],
//             skills | agents | commands: LooseRow[], rules: RuleRow[], projects: { folder, path?, newest, files, index? }[] }
matchProject(projects, repository: string | null): string | undefined   // folder; last path segment equals the repo name, case-insensitive
buildRequests(manifest, choices): Promise<{ uploads: importFilesBody[]; body: importBody; failed: { key; reason }[] }>
importRows(manifest, clots, current /* plugins, skills, tools */): groups, rows, defaults, notes, disabled reasons   // rows.ts, pure
runImport(requests, api, onState): upload, post, poll, retry one row as upload                                          // run.ts
// ImportChoices (request.ts): importId, clot, checked, scope, memories, memoryClots, snapshot?
// rows.ts also: serviceRows, matchRequest; Current { plugins, skills, tools, rules }. run.ts also: uploadInstead, mergeRows
```
**Build:**
- Only projects with a non-empty `memory/` are listed, by their `cwd` path, newest first. The scanner asks each transcript for its modification time to find the newest, and reads only that one's first 64 KB.
- The `.gitignore` files above a plugin's declared component folders are read and applied; they are not uploaded.
- An unreadable `installed_plugins.json` gives no plugin rows (there is no row to mark); a project that cannot be read is left out of the memory choices.
- Read each skill's and plugin's `.gitignore` files and apply `excludedFiles` before any file is read for upload or counted. From `settings.json` take `enabledPlugins` and keep nothing else; `false` marks the plugin `off`.
- Read lazily; never iterate into `projects/<f>/` beyond `memory/` and file names; the transcript read is `file.slice(0, 65536)` of the newest `.jsonl`, first parsable line with a string `cwd`. A folder whose name differs from `memoryFolderName(cwd)` is shown by folder name.
- Install path → handle: take the segments after the last `.claude` + `plugins`, split on both separators; a path outside it is a row with `problem`.
- Git source: marketplace `github`/`git` source, or `directory` with an `origin` URL in `.git/config` (`git@github.com:o/r.git` and `ssh://git@github.com/` become https; other SSH → snapshot). Any other source type → snapshot.
- Uploads hold `.claude-plugin/plugin.json` (MCP entries reduced to names), `hooks/hooks.json` and the component paths; never `.mcp.json` or any file named by `mcpServers`.
- Over-limit skill or file → row with the reason, not selectable. A file that fails to read or JSON that fails to parse marks its row, never the whole scan. A folder with none of `skills`, `plugins`, `projects`, `rules`, `CLAUDE.md` → error "That folder doesn't look like a Claude configuration folder. Pick the .claude folder."
- `request.ts` splits uploads so each request stays under 4 MB encoded (`api()` gives up after 90 s), reads item by item, re-checks limits, and a read failure fails only its row.
- Call `getFile()` just before each read: a file changed on disk (a live Claude Code session) throws. Retry once, then fall back to the next-newest transcript, or mark the row "It changed while importing. Scan again."
- Git remotes lose userinfo and query before they leave the browser. A rule with `@path` lines gets its note.
- `rows.ts`: an imported plugin (same name and marketplace), skill or rule says "Already imported" and defaults to its current scope; another plugin of an imported name says "A plugin named {name} is already imported" and starts unchecked; an `off` plugin starts unchecked with "Off in your Claude Code"; secret files show as "Left out: …"; a Composio toolkit that has a tool says "Already connected" and starts unchecked; several servers of one toolkit are one row.
- `run.ts`: a poll error other than 404 keeps polling; 404 is "interrupted".
- `showDirectoryPicker` and directory iteration need local type declarations.

**Tests (behaviours):** against an in-memory handle: forbidden files are never opened (the fake records every open); 64 KB bound; limits; Windows and macOS install paths; user+local duplicate is one row; MCP secrets absent from uploads; SSH remote conversion; `synced` skipped; excluded, secret and gitignored files neither read nor uploaded; only `enabledPlugins` leaves `settings.json`; `rows.ts` defaults; `run.ts` upload failure, 404 and retry-as-upload.

**Done when:** `pnpm --filter web run test` passes.
- [x] Task 12 complete

### Task 13: Skills and plugins, and the import dialog
**Files:** `web/components/clots/import/*`, `settings/skills.tsx`, `settings/frame.tsx`, `web/app/api/d/[...path]/route.ts`
**Produces:** `<PickerCard onScanned={(manifest) => …} onSkip?/>`, `useChecklist(manifest, clots, current)` with `<ImportChecklist list scopeChoices/>`, `<ServicesStep manifest clots current footer onUnfinished/>`, `<IntegrationDialog connectOnly/>`. Components only render `rows.ts` and `run.ts`. Stage 3 reuses `PickerCard` and those two modules; spec 5.4 draws its chat checklist and service rows as Claritee widgets.
**Build:**
- The page's Import button has the upload icon. A plugin row's origin, update and scope line wraps, so the scope shows at 1024px. The chat's import summary keeps its lines.
- A command row's title is "MCP server: {whole command line}", and its "Environment:" line comes after its "From …" line. Closing the dialog during an upload cancels it, so an import not yet posted never is.
- Page: Plugins (name, origin, "Updates automatically" with last check or "Doesn't update", check error, scope label, Remove behind `ConfirmDialog`), Skills (taught and imported, tagged, kind for agents and commands, Delete), Rules (path, first line, Remove), and the Import button. A held update shows on its row with "Update". Reload on `visibilitychange` and after the dialog closes. Load failure as today's page.
- Dialog steps: picker (cancelled picker = stay, no error; unsupported browser message and no button), scanning, checklist, importing (poll 1.5 s), results, services. Closing once the import is accepted says "The import carries on. Its summary is posted in {Clot}'s chat." A 404 status → "The import was interrupted. Check Skills and plugins, then import again."
- Checklist: groups Plugins, Services (note + "Import its skills too", unchecked), Skills, Agents, Commands, Rules, Project memories. Each row: name, a one-line description (manifest or `SKILL.md`), notes ("Doesn't update", "Its hooks are left out"); rule rows say "All Clots" with no choice. All checked but snapshot plugins; each group "All"/"None"; button "Import N", disabled at 0; non-selectable rows say why. Scope `Select` ("All Clots" default, or a Clot); a local-scope plugin defaults to the Clot whose matched project equals its `projectPath`. Memory group: a row per Clot with a `Select` of folders and "None", preselected by `matchProject`.
- "Upload it instead" sends that row as a `snapshot-plugin` under a new import id.
- Services: after results, only when there are any. Match route first; Composio rows start a configure job and show its state, with "Finish connecting" opening `IntegrationDialog resume={jobId}`; MCP rows show the URL or command, ask for `${VAR}` values in password fields, command rows start unchecked; per-row result or reason.
- Use `ListCard`, `Section`, existing `ui/` parts. Buttons are `type="button"`.
- Layout: a fixed, wide dialog (about `h-140 sm:max-w-180`) with `StepFrame`'s pinned footer, only the list scrolling; descriptions clamp to one line; a row's label toggles its box; Selects and "All"/"None" have `aria-label`s; progress and results use `aria-live`.
- Uploading is its own step ("Uploading (2 of 5)"). The import id is made when the checklist opens and "Import N" disables on the first click. A failed upload keeps the choices with "Try again". "The import carries on" is said only once `POST /import` was accepted; before that, closing says it has not started.
- Outside clicks do not close it. Escape or X after a change asks "Discard this import?"; with unfinished services or typed values, "Some services aren't connected yet. Close anyway?".
- Services are never dropped silently: with nothing checked but services found the button reads "Continue"; results have "Next: services" and never advance past failures; closing during an import says services are not set up yet.
- Services states: skeleton while matching; a failed match shows "Try again" and never falls back to MCP; an empty needed value blocks "Set them up"; rows disable while running; retry only failed ones. Every row has a scope `Select` ("All Clots" or a Clot; a local-scope plugin defaults as in the checklist). A command row shows its whole argv, never truncated, and its env names. After adding, the row says connected, "Sign-in needed…" or "Added, but it didn't start…".
- `IntegrationDialog resume` without `edit` is untested today and would reconfigure with `DEFAULT_OPTIONS` (team, events on) or abandon the job. Add a connect-only mode: Back and close only close, no pick or options step, and a retry keeps team, own account, events off.
- Results are one list by row key; "Upload it instead" updates only its row. The chat summary for a fetch failure says "Import again to upload it instead".
- Page: skeleton rows (as `claude-rows.tsx`), an empty text per section, "Importing…" and refreshing while a job runs, `metadata.title` renamed. Skills of unknown Clots show under their saved name; rows key by source, type, scope and name; imported deletes use the "stops seeing it" confirm.

**Done when:** `pnpm --filter web run lint`, typecheck and `web:build` pass.
- [x] Task 13 complete

### Task 14: e2e, docs and mockups
**Files:** `web/e2e/fake-import.mts`, `import.spec.ts`, `fake-daemon.mts`, `README.md`, `CLAUDE.md`
**Build:**
- Fake routes for `/import*`, `/plugins*`, `/rules`, merged `/skills` and the MCP servers of `/integrations`, with knobs for a failing row and a Composio match. Stub `showDirectoryPicker` with `addInitScript` from `web/e2e/fixtures/claude-home/`.
- The fixture's `demo-services` marketplace is a `file` source (a snapshot), as a folder with `.git/config` cannot be committed: the directory-marketplace path is covered by `web/tests/import-scan.test.ts`. Its secret files are force-added past `.gitignore`. `CONTRIBUTING.md` names the two spikes.
- e2e: import happy path with the posted body asserted; failed row then "Upload it instead"; services (MCP with a `${VAR}`, Composio resume); Remove a plugin and a rule; a held update's button; a server's scope and its Remove in Integrations; unsupported browser message. Fix specs that name "Taught skills" or "Skills".
- README: importing (Chrome or Edge on a computer, what comes over, what does not, updates) and using MCP servers. CLAUDE.md: Architecture paragraphs for `src/import/`, the global-memory folder trap, and `mcp_call` with contained servers; send `/close` after the prompt change.
- "Clots Web UI" mockups: the Skills and plugins page, the dialog steps and the Integrations "MCP servers" list (see CLAUDE.md for the link).

**Done when:** `pnpm test`, `pnpm run typecheck`, `pnpm --filter web run typecheck`, lint, web tests, `web:build` and `pnpm run test:e2e` pass.
- [x] Task 14 complete

Commit once at the end, on a branch, and open a PR (CLAUDE.md: stages go through PRs; CodeRabbit is label-driven).

## Manual Verification Checklist

**Shared setup:** `docker info` succeeds. `pnpm run image`, `pnpm run daemon`, and `CLOTS_DAEMON_URL=http://127.0.0.1:8788 pnpm run web`; open `http://localhost:3000/settings/skills`. Two Clots: `Home` (no repository) and `Test` (the test repository). A fixture folder: a copy of `web/e2e/fixtures/claude-home/` whose manifests point at the real public repositories `hacker4ofakind/pro-skills` and `anthropics/claude-plugins-official` (`skill-creator`, `supabase`, `security-guidance`), plus one skill, one agent, one command, `CLAUDE.md`, `rules/a/style.md`, `rules/b/style.md`, and a project folder with two memory files and a `.jsonl` whose `cwd` ends in the test repository's name. Browser-automated items stub `showDirectoryPicker` over this fixture.

#### MV-1: The real folder picker reads `~/.claude`
- **Steps:** first add a symlinked skill folder and a symlinked file under `rules/`. In Chrome, Import from Claude Code, pick the real `.claude` folder, allow "view files". Do not import yet. Record what Chrome lists for the links; if it hides them, add "Linked files and folders don't show up here." to the picker card and spec 4.1.
- **Expected:** the browser accepts the folder; the checklist lists pro-skills as updating, supabase/context7/exa under Services, security-guidance as "Nothing to import: it only has hooks", no `synced` row.
- **How:** `[user-only]`: a native picker cannot be driven.

#### MV-2: Real import end to end
- **Steps:** continue MV-1: import everything checked. Send `/close` in each Clot, then ask Home "list your skills that start with pro-skills:".
- **Expected:** every row done; Home's chat has one summary ending "Send /close in a Clot's chat to use them now"; Home names pro-skills skills. `docker exec clot-test ls -l /opt/clots/plugins/pro-skills` shows root-owned `skills`, `agents`, `.claude-plugin` and nothing else.
- **How:** `[user-only]` for the picker; the rest by shell and Playwright.

#### MV-3: A plugin copy carries no hooks, MCP or settings
- **Setup:** fixture import of supabase with "Import its skills too" and a plugin with hooks.
- **Steps:** `docker exec clot-test find /opt/clots/plugins -name '*.json' -o -name hooks`; `docker exec clot-test cat /etc/claude-code/managed-settings.json`.
- **Expected:** only `.claude-plugin/plugin.json` files with three keys; no `hooks` folder; both managed settings true.
- **How:** shell.

#### MV-4: Per-Clot scope
- **Setup:** import `skill-creator` scoped to Test.
- **Expected:** present in `clot-test`, absent from `clot-home`; Plugins shows "Test".
- **How:** shell + Playwright.

#### MV-5: A new Clot gets the global set
- **Steps:** create `Spare` in New Clot.
- **Expected:** `clot-spare` has the global plugins with the same `.clots-hash` values as `clot-home`, none of Test's.
- **How:** Playwright + shell.

#### MV-6: Survives restart and a recreated container
- **Steps:** `docker rm -f clot-test`, restart the daemon.
- **Expected:** Test's plugins are back in the new container with no fetch container started.
- **How:** shell (`docker events` or the daemon log).

#### MV-7: Rules are always loaded
- **Setup:** one fixture rule says to end every reply with the word "Banana".
- **Steps:** import, send `/close` in Home, send "hi". Then Remove that rule, `/close`, send "hi".
- **Expected:** the first reply ends with "Banana", with no tool call to read a file; the second does not. A worker on Test follows it too (before removal). Importing the same rules again adds no duplicate row.
- **How:** Playwright.

#### MV-8: Project memories merge and global memories survive
- **Setup:** a global memory in force; Test has its own `MEMORY.md` line and a memory file with the same name as an imported one. Then repeat for a brand-new Clot with no memory folder.
- **Expected:** the own file is unchanged, the import is `<name>-imported.md`, the index keeps the own lines and adds the imported ones. In both cases the global memory is still in force in every Clot and no "Global memory removed" post appears.
- **How:** shell + Playwright.

#### MV-9: A private repository falls back to upload
- **Setup:** a fixture plugin whose marketplace is a private or non-existent repository.
- **Expected:** that row fails with a one-line reason and "Upload it instead"; pressing it imports a plugin shown as "Uploaded", "Doesn't update". Other rows were unaffected.
- **How:** Playwright.

#### MV-10: Name clash and re-import
- **Steps:** import again unchanged; then import a different plugin with an already imported name.
- **Expected:** the first replaces with no duplicate row; the second row fails "A plugin named {name} is already imported".
- **How:** Playwright.

#### MV-11: Remove
- **Steps:** Remove pro-skills, confirm; send a message in Home.
- **Expected:** gone from the page, from `data/plugins/` and, after that turn started, from both containers.
- **How:** Playwright + shell.

#### MV-12: An update is applied with a note
- **Setup:** stop the daemon; in `data/clots.db` set pro-skills' `hash` to `old` and `version` to `0.0.1`; start it.
- **Expected:** within about two minutes the first Clot's chat has "Updated pro-skills from 0.0.1 to {current}."; `.clots-hash` matches after the next turn; the row shows the check time.
- **How:** shell + Playwright.

#### MV-13: An update that adds MCP servers is held
- **Setup:** as MV-12 for supabase, also setting `features` to `{"hooks":[],"mcp":[]}`.
- **Expected:** the ask with the exact text, no change yet. "Keep this version" then restart: not asked again. Repeat with a fresh hash and "Update": applied, still no `.mcp.json` in the container.
- **How:** Playwright + shell.

#### MV-14: A failed check shows on the row
- **Setup:** set a git plugin's `source` to a non-existent repository, restart.
- **Expected:** "Couldn't check for updates: …" on its row; the installed copy stays.
- **How:** shell + Playwright.

#### MV-15: MCP service with a secret
- **Setup:** a fixture plugin with an HTTP MCP server and header `Authorization: Bearer ${DEMO_TOKEN}`, and one with a literal header value `sekrit-123`.
- **Steps:** Set them up, typing `abc123` for DEMO_TOKEN.
- **Expected:** `clots.config.json` names `MCP_…` keys only; `.env` holds `Bearer abc123` and `sekrit-123`; neither appears in the daemon log, the web log, `data/` or the page. Settings › Keys shows the new keys.
- **How:** Playwright + `grep`.

#### MV-16: Unsettable services say why
- **Setup:** fixture servers using `${CLAUDE_PLUGIN_ROOT}`, `--api-key x`, `type: "sse"` and a `docker` command; one name already configured.
- **Expected:** each row has its reason and cannot be checked.
- **How:** Playwright.

#### MV-17: Composio service
- **Setup:** `COMPOSIO_API_KEY` set; the supabase service.
- **Expected:** the row reads "Composio: Supabase"; "Set them up" runs the configurer; "Finish connecting" opens the existing dialog at its connect step. Without the key (restart), the same row is an MCP row with the line about adding Composio.
- **How:** Playwright; the Composio sign-in itself is `[user-only]`.

#### MV-18: Imported skills in Settings
- **Expected:** the fixture skill, agent and command are listed "Imported" with their scope beside taught ones; Delete removes one, and after a turn it is gone from `/opt/clots/plugins/imported`.
- **How:** Playwright + shell.

#### MV-19: Unsupported browser and wrong folder
- **Expected:** in Firefox or with `showDirectoryPicker` removed: "Open Clots on a computer in Chrome or Edge to import." Picking an unrelated folder shows the "doesn't look like" error and offers picking again.
- **How:** Playwright.

#### MV-20: The lock still holds
- **Setup:** after MV-2, `/close`.
- **Steps:** `/effort low` ask Home to run `touch ~/locked-check`; then ask a worker on Test to use a pro-skills skill.
- **Expected:** the main session is refused; the file does not exist. The worker can load the skill.
- **How:** Playwright + shell.

#### MV-21: Importing again adds nothing
- **Steps:** import the fixture, edit one imported memory file in `clot-test`, import the same again.
- **Expected:** no `-imported-N` file, no new index line, one row per plugin and skill, rows marked "Already imported" with their current scope.
- **How:** Playwright + shell.

#### MV-22: Services are not lost
- **Steps:** with only services checked, press "Continue". In a second run, close during the import; in a third, press Escape on the services step with a value typed.
- **Expected:** services step reached; the close message names the unset services; the Escape asks first. A click outside never closes the dialog.
- **How:** Playwright.

#### MV-23: Finishing a Composio connection keeps its options
- **Steps:** "Finish connecting", then Back; open it again.
- **Expected:** the same job at its connect step; no toolkit picker or options; the written tool has audience team and no triggers.
- **How:** Playwright with the fake; `[user-only]` for a real sign-in.

#### MV-24: A command server shows all it runs
- **Setup:** fixture command servers with six arguments, and one setting `NODE_OPTIONS`.
- **Expected:** every argument and env name is visible; the `NODE_OPTIONS` row cannot be checked.
- **How:** Playwright.

#### MV-25: Secret and ignored files stay behind
- **Setup:** a fixture skill holding `.env`, `key.pem`, `.env.example`, and a `.gitignore` listing `cache/` with a file in it.
- **Expected:** the row says "Left out: .env, key.pem". The container has `.env.example` and the skill's own files, and no `.env`, `key.pem` or `cache/`. The posted upload holds none of them.
- **How:** Playwright (request body) + shell.

#### MV-26: A plugin turned off, and a held update applied later
- **Setup:** fixture `settings.json` with one plugin `false`; a held update as in MV-13, answered "Keep this version".
- **Expected:** the plugin is unchecked with "Off in your Claude Code"; no other `settings.json` text is in any request. Its row still offers "Update", which applies it.
- **How:** Playwright.

#### MV-27: A Clot calls a server
- **Setup:** import the context7 service for All Clots; `/close`.
- **Steps:** ask Home to look up a library's documentation with context7; ask a worker on Test to do the same.
- **Expected:** both get results with no ask.
- **How:** Playwright.

#### MV-28: Anything else asks
- **Setup:** an imported command server with one tool declared read-only and one not (record which server was used).
- **Steps:** have Home call the second; decline. Ask again and allow. Have a worker try it.
- **Expected:** an ask with server, tool and arguments; nothing runs on decline; it runs once on allow; the worker is told to ask the main session.
- **How:** Playwright.

#### MV-29: A server for one Clot
- **Setup:** import a server scoped to Test; `/close` both.
- **Expected:** Test lists and calls it; Home's `mcp_list` does not show it and a call by name is refused. Deleting Test is refused, naming the server.
- **How:** Playwright.

#### MV-30: The server is contained, and goes when removed
- **Steps:** after MV-28, `docker inspect clots-mcp-<name>`; restart the daemon; then Remove it in Integrations.
- **Expected:** one container for the server, no Docker socket or host mounts, only its cache volume, capabilities dropped. After the restart there is still exactly one. After Remove: no container, volume, network, config entry or `MCP_` key.
- **How:** shell + Playwright.

#### MV-31: A hand-written server stays watch-only
- **Setup:** a server in `clots.config.json` with no `callable` (the dev config's `notion`).
- **Steps:** ask Home to call one of its read tools; check Integrations. Add `"callable": true`, ask again.
- **Expected:** first refused as watch-only and shown "Watch only", with its watch recipes still running; after the mark the call runs.
- **How:** shell + Playwright.

## Out of Scope

- The onboarding chat, the key card and live `COMPOSIO_API_KEY` (Stage 3).
- Hooks, LSP servers, monitors, `bin/`, anything in `settings.json` beyond which plugins are on, and claude.ai's synced skills.
- Fetching from private repositories with a token.
- Removing imported items when a Clot is deleted (they stay, by design).

## Implementation Notes

**Live results (Task 1, x64, SDK 0.3.296, CLI 2.1.332 and 2.1.335).**
1. The SDK `PreToolUse` callback runs and denies under the managed settings, main and worker options.
2. No command hook from user or project settings, a plugin or a skill's frontmatter runs. A control run without the managed settings saw every one of them fire.
3. No inline `!` command in a plugin skill or command runs, main and worker; the control run saw both.
4. A builder-shaped copy loads from `/opt/clots/plugins/<name>/`; its skill is `<name>:<skill>`, a nested command `<name>:sub:greet`.
- The fetch flags install. A dependency is its own entry in `list --json` with no parent field (`installed_plugins.json` marks it `auto`). No public plugin with a dependency was found: the fixture is a made-up directory marketplace. A failed install prints its JSON line on stdout.
- Fetcher: pro-skills gives 11 skills and 6 agents; security-guidance is "only hooks", context7 and rust-analyzer-lsp "nothing", a missing repository a short reason.
- Containers: `npx`, `uvx` and `bunx` servers list their tools on x64.

**Where things are.** Shared rules: `packages/ui-api-schemas/src/import.ts`. Daemon: `src/import/` (`index.ts` composes), `src/mcp/{calls,clean,container}.ts`, `src/asks/{mcp,plugin-update}.ts`, `src/ui-api/routes/{import,skills}.ts`. Web: `web/lib/import/`, `web/components/clots/import/`.

**For Stage 3.** `PickerCard`, `rows.ts`, `request.ts` and `run.ts` are reusable as they are. `ImportChecklist` and `ServicesStep` are drawn for the dialog.

**Surprises.** `getDefaultEnvironment` is what the docker client of a contained server gets, so server env names are all that is added. Web ask cards draw from the ask's view, so the `mcp` and `plugin-update` kinds need nothing there. Haiku sometimes answers without making the tool call a spike asks for: check 1 asks up to three times. A Composio toolkit matches `context7`, so a check that needs an MCP row uses another name.

**Not verified.** The real native folder picker, including what Chrome lists for linked files (MV-1, and MV-2 with it); a real Composio sign-in (MV-17, MV-23); watch recipes on a hand-written server (part of MV-31); `scripts/spike-mcp-container.ts` on arm64, which runs at deploy. The other checks passed with a stubbed picker.

**Known rough edges.** Narrowing the window under 768px leaves Settings and drops the import dialog without asking (the phone redirect). A service row shows the URL or command, not the server's name, and a refused secret-looking argument is shown as typed. The results heading says "Imported" even when no row succeeded. The Composio key step scrolls 3px sideways.

## Differences after polish

- **Spec 4.6, Task 13 (the Settings entry point).** Said a button "Import from Claude Code" opens the dialog with the picker card in it. Done instead: the section itself shows its intro line and `PickerCard`, and the dialog opens only once a folder is scanned. `ImportDialog` now takes `manifest` and `onClose` (was `open` and `onOpenChange`). `PickerCard` takes a new `disabled` prop and stays reusable for stage 3.
- **Spec 4.1, 5.4 step 6 (the picker card's text).** It shows `%USERPROFILE%\.claude` on Windows and `~/.claude` elsewhere, with a Copy button (was `C:\Users\<you>\.claude` in the sentence), and adds "Linked files and folders don't show up here."
- **Task 13 (dialog footers).** The footer "Close" buttons and the services step's ghost "Done" are gone. The services step's one primary button is "Set them up" (or "Retry the failed ones"), and an enabled "Done" once nothing is left for it to set up. While the lookup runs or has failed it stays "Set them up", disabled. `ServicesStep` takes `onDone` instead of `footer`.
- **Spec 4.7 (services step intro).** "MCP servers from your plugins. What each value holds is only used once and never shown." A row being set up has a spinner.
- **Results.** A finished row's check is filled, in `highlight-ink`.
- **Spec 5.4 step 6, Task 13 (the checklist).** Said groups with "All" and "None". Done instead: a table on TanStack Table (`useLegacyTable`, as Claritee's `Table`) with no column headers, one divider row per category holding a checked, unchecked or mixed master box (none for Project memories, or for a category with nothing to check). `ui/checkbox.tsx` draws the mixed state. Plugins with nothing to import go last. A service with nothing to import says "Set up on the services step after the import". Stage 3's chat checklist is not affected.
- **Project memories (spec 4.2, 5.4 step 6).** The select is a searchable combobox (`import/project-picker.tsx`): each project by its folder's name with the parent path under it, cut from the front; a folder with no known path goes by its folder name, cut the same way. `MemoryRow.options` is now `{ folder, name, parent }`.
- **Spec 4.2 (matching a folder to its `cwd`).** Said a folder whose name does not equal `memoryFolderName(cwd)` goes by its folder name. Done instead: the case of a Windows drive letter is ignored, as Claude Code writes `c--…` folders for `C:` working directories and the reverse. Two causes of folder names stay, both by the rule of reading only the first 64 KB of one transcript: the folder has no transcript left, or no `cwd` is within those 64 KB.
- **Chat note.** `- ` lines of a daemon note are drawn as a bulleted list (`Note` in `chat-parts.tsx`).
- **Composio key step.** Its instructions wrap long words and its scroller has room for the field's focus ring. The services list has the same room.
- **Spec 4.1 (the picker card's layout).** One row holds the path, an icon-only copy button ("Copy the folder's path", then "Copied" with a check) and "Choose folder" or "Pick again", all one height; the row wraps when narrow, and `onSkip`'s "Skip" ends it. A scan's error comes under the row, and the hint lines under that.
