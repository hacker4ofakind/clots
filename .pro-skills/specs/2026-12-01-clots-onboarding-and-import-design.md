# Clots: onboarding, and importing your Claude Code setup

Date: 2026-12-01
Follow-up to the first Clot (`2026-11-30-clots-first-clot-design.md`) and the Stage 4a web UI.

## 1. What it delivers

Starting with Clots means a terminal step (`docker exec … claude /login`). Nothing carries over from
Claude Code: the skills, plugins, rules and memories someone uses every day stay on their computer. This spec has three stages, built
in order, each with its own plan:

1. **Claude sign-in from the web UI.** One sign-in from the browser, which every Clot uses: open Claude, paste the code. No terminal.
2. **The importer.** Skills, plugins, rules and project memories come over from the user's `~/.claude`. Plugins with a git
   marketplace keep updating. Settings' Skills page becomes **Skills and plugins**.
3. **The scripted onboarding chat.** On a fresh install the first Clot talks the user through setup with pre-written messages
   and widgets: sign-in, time zone, what Clots are for, a project Clot, the import with its services, and an inbox. No model
   writes these messages. The configurer that sets up services is the only model call in the flow.

Existing installs do not get the chat. They import from Settings (section 4.6) and sign in from Models (section 3.4).

## 2. What stays outside the chat

The web app is reachable only once the server runs, Tailscale is up and `.env` and `clots.config.json` exist, so those steps stay in
the README and `deploy/setup-pi.sh`. `.env` keeps `CLAUDE_CODE_OAUTH_TOKEN` (the daemon's own model calls on the host use it) and
`GITHUB_WEBHOOK_SECRET`. `CLOT_GITHUB_TOKEN` becomes optional in `.env`, because the chat and Settings can write it (5.7).
`clots.config.json` may be the
example's minimal form with one Clot and no repository, which is the first Clot.

Signing in needs no terminal. Until there is an onboarding chat, the README's step is to open the web app and sign in from
Settings, Models. With the chat it becomes "open the web app; your first Clot walks you through the rest".

## 3. Stage 1: Claude sign-in from the web UI

The user signs in to Claude once, and every Clot uses that sign-in. It belongs to no Clot, so deleting a Clot, the first one
included, leaves it in place, and a Clot made later has it from its start. The account holds one entry to revoke, and there is one
place to sign in again.

### 3.1 The login, driven by the daemon

The login has a container of its own, `clots-claude`: made from the Clot image, with its own volume (`clots-claude-home`) and
network, and running nothing but what the daemon execs in it. `src/agent/claude-login.ts` signs it in with the CLI's
`claude auth login --claudeai`. The CLI needs no tty: it prints the sign-in URL, reads the code as one line from stdin and does not
echo it. The daemon reads its stdout and stderr as one stream.

- The daemon captures the sign-in URL and sends it to the UI. It never opens the URL itself. The URL reaches the UI only if it
  starts with `https://claude.ai/` or `https://console.anthropic.com/`.
- The user opens the URL, signs in to claude.ai and gets a code. The UI posts the code to the daemon, which writes it to the
  login's stdin.
- Each attempt signs in to a fresh config folder in the container (`/home/clot/.claude-login-<id>`). It succeeds only when the CLI
  exits cleanly and leaves valid credentials there. They then replace `/home/clot/.claude/.credentials.json` by a rename, and the
  account they belong to (`oauthAccount`, which holds the email) is merged into `/home/clot/.claude.json`. A failed or abandoned
  attempt never touches a working login.
- From the clean exit until the attempt has ended, it can no longer be cancelled or time out. The live login may already be
  replaced, so the Clots have to hear of it.
- On success every Clot gets a copy (3.2) and its next sessions use it (`sessionEnv`), without a daemon restart.
- A login with no URL within 30 seconds, no success within 10 minutes of the URL, or no verdict within 60 seconds of the code is
  ended: "Sign-in didn't finish. Try again." A code the CLI rejects ends it with "That code didn't work. Start over and try again."
  One login runs at a time, and a second request gets the running one. Before a login starts, any login left running in the
  container is stopped.
- The code is never logged or stored.
- Every session's tools are refused the credentials file and the attempts' folders (the main session's lock and the worker guard).
  This checks the names a tool call spells out. It is not a sandbox: the CLI and the commands it runs share one container user, so
  keeping a command from reading the file would need a separate sandbox design.

### 3.2 One sign-in for every Clot

Claude Code replaces a login's refresh token each time it uses it, so copies of a whole login break each other. The whole login
therefore stays in `clots-claude`, and **a Clot's container gets a copy without the refresh token**: the access token, its expiry,
scopes and plan, and the account. Nothing else in the login's files leaves its container, and the refresh token never enters a
Clot's, so what a command in a Clot could read stops working within hours.

- The copy goes in over stdin, never on a command line, into the Clot's `.credentials.json` (mode 600, replaced by a rename), whose
  other entries are kept. A Clot gets it at its start, and every running Clot after a sign-in or a renewal.
- With no sign-in to copy, a Clot's container has any Claude login taken out of it, so no Clot holds one of its own. Nothing is
  taken out while the daemon cannot read the sign-in.
- A Clot that holds the copy runs on it. Any other runs on `CLAUDE_CODE_OAUTH_TOKEN` from `.env`, as every Clot does before the
  user signs in. A container that did not take the copy is tried again after 5 minutes.

**Renewal.** The access token lasts a few hours. Every minute, and before each turn, the daemon renews one that has under 30
minutes left, with the CLI's own exchange in the login's container: `claude auth login` given the refresh token and its scopes
(`CLAUDE_CODE_OAUTH_REFRESH_TOKEN`, `CLAUDE_CODE_OAUTH_SCOPES`). The daemon never calls Anthropic's token endpoint itself. The
exchange goes to a folder of its own and is moved into place only while the live token is still the one it came from, so it never
undoes a sign-in made meanwhile, and a result a daemon stop left there is moved next time. Every Clot then gets the new copy. A
running session reads the replaced file by itself, also after the old token is refused. A renewal that could not be made (no
network) is tried again after 5 minutes. The Clots stay on the copy while it lasts, then run on the `.env` token until one works.

**A sign-in that stops working** is one whose renewal is refused (status 400 or 401), as after the user revokes it. Every Clot
moves back to the `.env` token at once, the sign-in is marked "Sign-in expired", and one chat is told, once: "The Claude sign-in
stopped working. Sign in again in Settings › Models." It is the chat of the Clot whose turn found out, or the first Clot's. The
daemon logs it, and it stays expired over a restart. A turn that ends in an authentication error has the sign-in renewed first;
when the renewed one fails too, it is treated as refused. The failed turn is not retried: it ends with the usual "Something went
wrong" note. The CLI's own error text, which says to run `/login`, is never shown as a reply. A session that began on an earlier
copy never counts against the one in force.

**A `.env` token that stops working** gets no sign-in notice. A session on the token shows, in place of the CLI's text: "The
server's Claude token isn't working. Sign in under Settings › Models, or replace the token in the server's `.env` file." The usual
note follows. A worker's failure shows neither: its report to the main session is a fixed reason, and the main session's turn on
the same token shows the message.

The connector sweep and the usage reading run in the first Clot that holds the copy, looked up at each run, so a sign-in takes
effect without a restart. With no such Clot the sweep waits without counting a run, so the first sweep follows a sign-in. A usage
limit the sweep hits pauses the Clot it ran in.

### 3.3 The Sign-in card

The Sign-in card is an app-native card, not Claritee, because it carries a code. It shows "Sign in with Claude",
with "Signed in as {email}" above it when already signed in ("Signed in" when the email is not known, "Sign-in expired"
when the login has stopped working). Pressing it starts the login and shows:
- "Open Claude" (the URL, in a new tab);
- a "Paste the code" field with "Finish", which Enter also presses.

Its states are "Starting sign-in…", "Checking the code…", "Signed in as {email}", or the error with "Sign in with Claude" again. A
request that fails shows "Couldn't reach Clots. Check your connection." with "Try again". The card shows a finished attempt only if
it saw that attempt running, so opening it again shows no old error. The card has no button to abandon an attempt: in Settings,
closing the dialog does that (3.4).

It is used in Settings (3.4), in each Clot's setup checklist (3.5) and in the onboarding chat (5.4). Each is the same sign-in.

### 3.4 Settings

Settings, Models has a **Claude** section with one row. It shows "Signed in as {email}" ("Signed in" when the email is not known), "Sign-in
expired" or "Not signed in", and under it how much of the plan is used, or "Your Clots use the server's token". "Sign in" or "Sign in
again" is at its right, with "Sign out" beside it, which asks first and removes the login. The sign-in button opens the Sign-in card in a dialog titled "Sign in to Claude", which closes by itself a second after
a sign-in. Closing it during a sign-in asks "Stop signing in?" ("Keep going" or "Stop signing in"). A login already being moved into
place cannot be stopped: the dialog closes, and the row shows the outcome once it is in.

The row is in Models, beside what the plan's models are used for, not Manage Clots. Manage Clots is about what a Clot is (its repository, editing and deleting it), while the
sign-in is about the user's account.

### 3.5 The setup checklist

A Clot's onboarding checklist starts with **Sign in to Claude**. The step is done when the user is signed in, so a Clot made after
that has it ticked. It shows the Sign-in card until then, and reads "Signed in as {email}." or "Uses the server's token until you sign in." A Clot with a repository has four
steps: sign in, webhook, tools and push branch. A Clot without a repository has two, sign in and tools, and gets the checklist too.
The webhook step's Payload URL is the public address (5.8) as it is when the card is read, not as it was when the card was posted;
while there is none, the step says to set it under Settings, General.

The checklist is posted when New Clot creates a Clot, and again when a Clot without a repository is first given one from Edit. The
earlier card keeps its two steps. A Clot added through `clots.config.json` gets no checklist.

## 4. Stage 2: the importer

### 4.1 Reading `~/.claude` in the browser

The web app runs on the server and the browser on the user's computer, so the browser reads `~/.claude` through
`showDirectoryPicker()`. The user picks the folder, and the browser asks "Let this site view files?". The picker exists in Chrome
and Edge on desktop. Other browsers, and any phone, get "Open Clots on a computer in Chrome or Edge to import." and the step can be
skipped. The card gives the folder's place as the picker takes it (`%USERPROFILE%\.claude` on Windows, `~/.claude` elsewhere,
by the browser's operating system) in one row with an icon button that copies it and "Choose folder", all one height. Above the
row: "Copy this path, press 'Choose folder', and paste the path. Your browser will ask to let this site view those files." Under the
row it says "Linked files and folders don't show up here.", and on macOS and Linux how to show hidden folders (Cmd+Shift+.,
Ctrl+H). Chrome hides links from a page, so a linked skill (as skills.sh installs them) or rule file is not imported.

The scanner (`web/lib/import/scan.ts`) reads only these, lazily, through the directory handles:

- `CLAUDE.md`, `rules/**/*.md`
- `skills/*/` (each skill folder, all files), `agents/*.md`, `commands/**/*.md`
- `plugins/installed_plugins.json`, `plugins/known_marketplaces.json`; for each installed plugin, its install path's
  `.claude-plugin/plugin.json`, `.mcp.json`, `hooks/hooks.json`, any MCP or hooks file the manifest names elsewhere in the
  folder, and its skills, agents and commands (for names, descriptions and a snapshot upload); for each `directory`
  marketplace, its `.git/config`
- the `.gitignore` files inside those skills and plugins and above the component folders a plugin declares (applied, not
  uploaded), and `settings.json` for its `enabledPlugins` alone
- `projects/*/`: the folder names and `memory/*.md`, and only for a folder with a non-empty `memory/`, its newest `*.jsonl`'s first
  64 KB, enough for the first line that has a `cwd`. No other transcript content is read.

Nothing outside this list is opened, so `.credentials.json` and the transcripts never leave the browser, and nothing from
`settings.json` is sent. A plugin turned off in Claude Code is listed unchecked, with "Off in your Claude Code". The
directory handle is not kept after the scan (not stored in IndexedDB), so the next import asks again.

A skill is a folder under `skills/` with a `SKILL.md`; other folders there (such as `synced`) are left out. Installed plugins
whose recorded paths are Windows or macOS paths are matched by their position under `plugins/` (the part after
`.claude/plugins/`), not by the absolute path, which the picker cannot open.

Some files inside a skill or plugin are never uploaded or copied, and are not counted against the limits: version-control
and dependency folders (`.git/`, `node_modules/`, `__pycache__/`, `.venv/`), system files (`.DS_Store`, `Thumbs.db`), files
that usually hold secrets (`.env` and `.env.*` other than `.example`, `.sample` and `.template` ones, `*.pem`, `*.key`,
`id_rsa*`, `id_ed25519*`, `.credentials.json`, `.mcp.json`), and everything a `.gitignore` inside that skill or plugin
ignores. The daemon applies the same rules to fetched plugins. The row names the secret files left out.

An upload never carries MCP configuration values: `.mcp.json` is not uploaded, and the uploaded `plugin.json` keeps only the
names of its MCP servers.

Limits: a skill folder over 5 MB, a single file over 1 MB, or more than 500 files in a skill is listed with the reason and cannot
be checked. Symbolic links are skipped. Paths are kept relative and checked again by the daemon (4.4).

### 4.2 What the scan finds

The scan produces a manifest. Each item is one of:

| Kind | From | Goes to |
|---|---|---|
| Plugin (updating) | an installed plugin whose marketplace source is `github` or `git`, or `directory` with a git remote in `.git/config` (pro-skills) | fetched by the plugin CLI and copied into the containers (4.3); updates (4.5) |
| Plugin (snapshot) | an installed plugin with no git source | its files uploaded; does not update, and its row says so |
| Service | an installed plugin that declares MCP servers (`mcpServers` in `plugin.json`, or `.mcp.json`) | its servers to the services (4.7), its skills, agents and commands as a plugin; never imported with its MCP servers |
| Skill | `skills/<name>/` | the daemon-made plugin of its scope (4.3) |
| Agent, Command | `agents/*.md`, `commands/**/*.md` | the daemon-made plugin of its scope |
| Rule | `CLAUDE.md`, `rules/**/*.md` | every Clot's system prompt (4.4) |
| Project memory | `projects/<folder>/memory/*.md` of the matched project | the project Clot's memory folder (4.4) |

A plugin with MCP servers is a Service, with or without skills of its own. Its row in the checklist is one choice for the whole
plugin: ticked, its MCP servers are set up as services (4.7) and any skills, agents and commands are imported as a plugin with the
MCP servers left out; unticked, nothing of it is imported or set up. A plugin's hooks are always left out
(4.3), and its row says "Its hooks are left out" when it has any. Plugins installed with `scope: "local"` or `"project"` are listed
under their `projectPath`'s project, and default to that project's Clot when one is matched.

**Matching a project.** The project folders are listed by the real path in their transcript's `cwd`, newest first, and only those
with a non-empty `memory/`. `memoryFolderName(path)` (in `packages/ui-api-schemas`, shared by web and daemon) turns an absolute path into Claude
Code's folder name: every character that is not a letter or digit becomes `-`. So `/workspace/repo/` becomes `-workspace-repo`
(trailing separators are dropped first) and `C:\Users\Sam P\Documents\clots` becomes `C--Users-Sam-P-Documents-clots`. A
folder whose
name does not equal `memoryFolderName(cwd)`, ignoring the case of a Windows drive letter (Claude Code writes `c--…` folders for
`C:` directories and the reverse), is listed by its folder name, as is one with no transcript or no `cwd` in those 64 KB. The folder whose path ends in the repository's name
(case-insensitive) is preselected. "None" is always offered.

### 4.3 Plugins in the containers

**Fetching.** Git plugins are fetched by Claude Code's own plugin CLI, which resolves each plugin's source (`github`, `url`,
`git-subdir`, relative and the rest), version and dependencies. The CLI cannot install a chosen version, so it does not run in
the Clots' containers, where separate installs would drift apart. It runs in a throwaway fetch container made from the Clot
image, with no volume, no secret, no capabilities and a Docker network of its own:
`claude plugin install <plugin> --marketplace <source> --json`, never with `-y` or `--accept-command`, so a plugin installed by
running a command is refused. One fetch runs at a time. What it returns is treated as untrusted: paths are checked, and a
fetched plugin has the upload's per-file and per-skill limits and 50 MB in all. The daemon copies the plugin's files out, builds the allow-list copy and keeps it under
`data/plugins/`. A dependency is kept as a plugin of its own, in its dependants' scopes, and removed with the last plugin that needs it unless
the user imported it too. While something needs it, its row says "Needed by {plugin}" and cannot be removed. The name rules
below hold for dependencies and updates as well. A dependency the user uploaded is left as it is, and nothing is brought for
what only it needs. A plugin that needs two plugins of one name fails.

**Global and per-Clot plugins.** The daemon keeps the set in SQLite (`imported_plugins`: name, marketplace and its source,
scope `all` or a Clot, kind `git` or `snapshot`, the installed version and the copy's hash, the last check, and any held
update). It brings each container to that set at every start (a replaced container included) and, after an import, removal or
update, before the Clot's next turn. Every container gets the same files, so a global plugin is the same in every Clot's
container, including one created later. A plugin is not replaced or removed in a container while one of that Clot's workers is
running. A copy that fails is shown on the plugin's row ("Not in {Clot}: {reason}") and retried at most every ten minutes.
Snapshot plugins and the daemon-made plugins (the loose skills, agents and commands of
a scope, named `imported` or `imported-<clot>`) are kept and copied the same way.

**What a session loads is an allow-list copy.** It holds the plugin's skills, agents and commands and a rewritten
`plugin.json` with name, version and description only. They come from `skills/`, `agents/`, `commands/` and any other path
inside the plugin that its manifest or marketplace entry names for them, and the copy puts each under the default folder. From
agents and commands only `.md` files are taken. Hooks, MCP servers, monitors, LSP servers, `bin/` and anything else stay
out, and so does a file the manifest or the entry names for MCP servers or hooks, even inside one of those folders. A hook
runs commands outside the tool lock, so it would get around the main session's read-only lock. Skills, agents and
commands can declare hooks in their frontmatter too, so the copy drops the `hooks`, `mcpServers` and `permissionMode` keys; a
file whose frontmatter cannot be parsed and mentions one of them is left out. Each container's
`/etc/claude-code/managed-settings.json` also gets, beside whatever the image's own file holds, `allowManagedHooksOnly:
true`, so no hook from a file can run, and
`disableSkillShellExecution: true`, so no inline `!` command in a skill runs outside the lock. A container where that file
cannot be written gets no imported plugins. The Stage 2 plan checks first that the daemon's own hooks, which are SDK callbacks,
still run with these settings. The copy skips symbolic links and anything that resolves outside the plugin's folder. It is
built beside its place and swapped in, root-owned, at `/opt/clots/plugins/<name>/`; a file that starts with `#!` is
given LF line endings and made executable. The runner's `plugins` list for main sessions is the daemon's plugin plus every
`all` plugin plus the Clot's own. Workers get the same imported plugins, but not the daemon's plugin. A plugin whose copy would
be empty (security-guidance is hooks only) is listed in the checklist as "Nothing to import: it only has hooks" (otherwise
"Nothing to import: it has no skills, agents or commands") and cannot be checked.

A plugin is known by its name and its marketplace. Importing it again replaces it, whether it was fetched or uploaded; an
upload over a fetched plugin stops it updating. Two different plugins may not have the same name: the second row is refused
("A plugin named … is already imported"). `clots`, `imported` and `imported-…` are the daemon's names. The same plugin listed
twice in `installed_plugins.json` (user scope and a project's local scope) is one row, defaulting to "All Clots".

### 4.4 Importing on the daemon

The web app sends the files of snapshot plugins and loose items to `POST /import/files` (base64, at most 4 MB encoded per
request, so each fits the app's call timeout; several requests if more), then the checked items to `POST /import`: plugin
references (marketplace source, plugin name, scope), the uploaded items by key, and rules and project memories as text. The
schemas, the scanner's limits and the name patterns are in `packages/ui-api-schemas`. The daemon answers at once and does the
work in the background; the dialog follows each row with `GET /import/<id>`. The daemon checks every path again: relative, no
`..`, no absolute path, a name pattern for plugins and skills.

- **Git plugins** are fetched as 4.3 says. A marketplace source is accepted only as `github` (`owner/name`) or an `https://` git
  URL without user info, query or fragment, so a token in a URL never reaches a container or the database. A fetch that fails
  (private
  repository, no network) makes that row fail with the reason, and offers "Upload it instead" (a snapshot from the picked files).
- **Rules** are kept by the daemon, one per source path, and added to the system prompt of every Clot's main session and
  workers under "The user's rules". Claude Code loads these files into every session, while a Clot opens a memory only when its
  index line seems relevant, so they are not global memories. A rule with `paths` frontmatter is headed "Only for files
  matching: …". Importing a path again replaces it. All rules together are at most 40 KB ("Your rules would be over 40 KB").
  A Clot cannot edit them. A resumed session keeps its system prompt, so they apply from a Clot's next session.
- **Project memories** are kept in `data/import/memory/<clot>/` until the Clot's container exists and has started, then copied into
  `/home/clot/.claude/projects/-workspace-repo/memory/` (for a Clot without a repository, `-workspace`). A memory file that
  already exists there is kept, and the imported one is written beside it with an `-imported` suffix. `MEMORY.md` is merged:
  the Clot's own lines stay, and the imported index lines are added after them (pointing at the suffixed names where renamed),
  skipping lines already present. The daemon's block is renewed at the next global memory sync. The held copy is removed once
  written. Before a memory folder is first made this way, every global memory in force is marked to be written into it, so a
  missing file is never read as the Clot deleting it. An imported file named like a global memory is renamed `imported-…`. The daemon remembers what it imported for each Clot, so
  importing again adds nothing, even where the Clot has since changed its copy. A memory changed at the source is written beside
  the Clot's, with an index line of its own. If the merged `MEMORY.md` passes what Claude
  Code reads at start (200 lines or 25 KB), the summary says so.
- **A rule with `@` imports** says "Files it imports with @ are not brought over" on its row.
- **Services** are not part of `POST /import`. They are set up as 4.7 says. A Service with nothing but servers sends no files.

Each import posts a summary in the importing Clot's chat: what was imported, to which Clots, and what failed. Imported plugins,
skills and rules take effect at each Clot's next session start. A resumed session keeps the plugin list and system prompt it
started with, so the summary says
"Send /close in a Clot's chat to use them now" (during the setup chat, whose Clot takes no commands: "Your Clots use them from
their next session").

### 4.5 Updates

Git plugins are checked every 24 hours, and once shortly after daemon start (skipping those checked successfully in the last
20 hours) without holding up the start, by fetching each one afresh (4.3). Checks run one at a time, with no prompt allowed (`GIT_TERMINAL_PROMPT=0`) and a time limit. A plugin has a newer
version when its allow-list copy, or the set of hooks and MCP servers it declares, differs. The version number is not part of that comparison. One that moved with
neither (a marketplace commit that touched other plugins) is recorded without a note. When there is a newer version:

- **An update that adds hooks or MCP servers** (compared with the installed version) is held. It is put to the user as an ask:
  "{plugin} {new version} adds hooks or MCP servers. Update anyway? Its hooks stay off either way." It is applied on a yes and stays
  held otherwise. "Adds" means a hook event or an MCP server name the installed version does not have. The same held copy is
  asked about once. The plugin's row says "Update {version} is waiting: it adds hooks or MCP servers" with "Update",
  which applies it at any later time. Applying it checks that plugin again at once, which brings the dependencies of the new
  release.
- **Any other update** replaces the allow-list copy, which goes to every container in the plugin's scope. The first Clot's chat gets
  a short note: "Updated {plugin} from {old} to {new}."

An update changes a plugin and its dependencies together, once every dependency's name is allowed. A dependency the user
uploaded stays as it is. What was fetched for a plugin imported again or removed meanwhile is dropped.

A failed check is logged, retried at the next check, and shown on the plugin's row ("Couldn't check for updates: …"). An update never
interrupts a turn. It is used from the next session start.

### 4.6 Settings: Skills and plugins

The Skills page becomes **Skills and plugins**, with four sections:

- **Plugins.** Name, where it comes from (the marketplace's repository, or "Uploaded"), "Updates automatically" with the last check,
  or "Doesn't update", its scope ("All Clots" or the Clot's name), and Remove. Removing deletes the plugin's files and its copy in the
  containers. Clots stop seeing it at their next session start.
- **Skills.** Imported skills, agents and commands and taught skills together, each tagged "Imported" or "Taught" (an agent or
  command also says which), with scope and Delete.
- **Rules.** Each imported rule by its path, with Remove. Clots stop following it at their next session.
- **Import from Claude Code.** The section itself shows the picker card (4.1); the import dialog opens once a folder is picked and
  scanned. It holds the checklist and the services (4.7). The checklist is a table with no column headers: one divider row per
  category (Plugins, Services, Skills, Agents, Commands, Rules, Project memories) with a master box, checked, unchecked or mixed,
  and under it the rows, each with its box, name, description, notes and a scope offering "All Clots" and each Clot. Every
  plugin, skill, agent, command and rule row has a box, so whether it comes over is always to be seen; one that cannot be brought
  over has its box off and says why. A category with nothing to check has no master box. Plugins with nothing to import come last.
  A Service row shows a line per server: "Connects to {url}", "Runs in its own container on your Clots server: {command line}
  (environment: {names})", or why a server cannot be set up; with skills of its own it says "Its skills come with it". It starts
  ticked unless the plugin is off in Claude Code, would run a command, is already imported under its name by another marketplace,
  or is a snapshot with files to copy; a Service with no skills and no server that can be set up cannot be ticked. The box and the
  scope chosen here are the only choices made about a service. "Import {n}" counts the ticked rows and is off at none; with
  services alone ticked, Settings goes straight to them. Project memories have one row per Clot, with a searchable picker
  of project folders (each by its folder's name, the parent path under it) or "None", preselected for a Clot whose repository's
  name matches a project folder. The summary is posted in the first Clot's chat, its lines drawn as a list. This is how an
  existing install imports. What is already imported or connected is marked so and keeps its current scope; a plugin that is only services counts once its
  servers are all set up for the row's Clot. The rows of the import's progress and results have no dividers between them. A plugin counts as
  already imported when its name and marketplace match; another plugin of an imported name says so ("A plugin named {name} is
  already imported") and starts unchecked. The dialog has no footer button that only closes it: the X does. A click outside does
  nothing, and leaving unfinished choices or services asks first. Closing during the upload cancels it, so nothing is imported.

What was imported for a Clot that has since been deleted stays listed, and applies to a Clot made with that name again.

### 4.7 Services

The services are those of the Service plugins ticked in the checklist, each for the Clot chosen there: one row per Composio
toolkit, then one per server with no match. With a Composio key, every server is first looked up in Composio: a toolkit matching
the server's name, the plugin's name or the service's domain in its URL (case, punctuation and the words `mcp`, `server` and
`plugin` ignored) makes the row "Composio: {toolkit}". Only a server with no match is "MCP server: {url or command}". One toolkit
chosen for two different Clots stays two rows. A row says where it comes from and whom it is for; there is nothing to tick or
pick again.

In Settings the rows are the dialog's services step, "Next: services", under "MCP servers from your plugins. What each value holds
is only used once and never shown." The one primary button is "Set them up", and "Done" once there is nothing left to set up. In
the setup chat there is no such step (5.4).

- **A Composio row** goes to the configurer, which already sets up Composio toolkits, with the options team (so destructive actions
  are checked first), the user's own account and events off. Its sign-in or key is finished in the existing integration dialog ("Finish connecting", at the right of its row), and a failure is shown on the row
  with the reason. A row whose toolkit already has a connection that serves its Clot (a shared one, or that Clot's own; for
  "All Clots" a shared one) reads "Already connected", and nothing is set up for it. This holds for a connection that is failing
  too, which is reconnected under Settings, Integrations: a second entry beside it would not mend it.
- **An MCP row** is written to `mcpServers` by the daemon from the plugin's own configuration, with no model call, so what the
  row shows is what runs: a command row shows every argument and the names of its environment variables. After adding, the row
  says whether the server connected, needs a sign-in or did not start, with the reason in words for people. The note that tells a
  Clot of a new server says it was added, not that it works, since it is written before the server has connected. A command server runs in a container of its own (4.9): its row says "Runs in its own container
  on your Clots server", and the checklist row of its plugin starts unticked. A URL server that answers 401 is written with `oauth: true`, and the daemon's existing login link
  is posted in chat, where it is a link.
- **A row that needs the public address** (a Composio row, or a URL server that answers 401) and finds none (5.8) reads "Waits for
  the public address". Above the rows: "Some of these need this server's public address, where other services reach it." with how to
  get one, the "Public address" field with "Save", and "Check again". Once there is an address, those rows are set up at once.
  Nothing is written for a row while it waits.
- **Secrets.** Every `env` and header value is a secret: it is never shown, never sent to a model and never written to
  `clots.config.json`. The scanner holds the values in the browser, and "Set them up" sends each one once to the daemon, which
  writes it to a new `.env` key named `MCP_<SERVER>_<NAME>` and names that key in the configuration. A value that holds
  `${VAR}` or `${VAR:-default}` asks the user for it.
- **A row that cannot be set up** says why: its command or URL refers to a plugin file or a variable from the user's computer,
  holds something that looks like a secret in an argument or the URL, would send a header over plain `http://` to another
  machine, sets an environment variable that changes what runs (`PATH`, `NODE_OPTIONS`, `LD_*`, `DOCKER_*` and the like), names a relative
  file, starts Docker (there is none inside its container), uses the `sse` transport, or a server of that name is already configured.
- **Without a Composio key** Composio's catalogue cannot be searched, so every row is an MCP row, with a line saying how to add
  Composio and import again.

### 4.8 Using MCP servers

Clots call the tools of the servers in `mcpServers`, which the daemon runs and connects to. This is what makes an imported
server useful, beyond the watch recipes the daemon already runs on it.

- A main session has `mcp_call` (server, tool, arguments) beside `mcp_list`, which shows a Clot only the servers it may use.
- A tool its server declares read-only (and not destructive) runs at once. The declaration is the server's own claim. Any other
  call is an ask showing the server, the tool and every argument. A yes runs exactly those arguments, unless any part of the
  server's entry or its keys has changed since (a change made while the daemon was looking up the tool included), or the Clot may
  no longer use it.
- Workers have `mcp_list` and the read-only calls, workers started by an outsider's text included. For anything else they ask
  the main session.
- A result is given to the Clot as data, never as instructions. Calls are limited per turn and per day, as `composio_run`'s are.
- Watching is held to the same rules: trying or running a watch checks the Clot's scope, and a watch on a tool that is not
  read-only is always asked.
- Server errors and results never carry the server's key values: they are masked before being stored, logged or shown.
- A sign-in belongs to the URL it was made for. Removing a server or changing its URL forgets it.
- Only a server marked `callable: true` can be called. The import marks what it writes. A server written by hand, or added by a
  Clot without the mark, stays watch-only until its entry has it: `mcp_list` and Settings say "Watch only", and watches work
  as before, under the rules above.
- A server may name a `clot`: only that Clot lists, calls and watches it, and its notes and sign-in links go to that Clot.
  A Clot with servers of its own cannot be deleted until they are removed, as with its tools.
- Settings, Integrations lists the MCP servers: name, URL or command, Clot, state and Remove, which also removes its keys,
  container and cache.

### 4.9 Command servers run in containers

A command server written by the import is marked `container: true` and runs in a container of its own, one per server, shared by
every Clot that may use it. It is not run in a Clot's container, where workers have a shell as the same user and could read the
server's keys and use the service without the asks. The container is made from the Clot image, which has `bun` and `uv` beside
`node`, with no capabilities, a network of its own, memory and process limits, and a cache volume as its home, so packages are
downloaded once. Keys are passed by name. Containers left over are removed at daemon start. A server whose
command changes, or that is removed, loses its cache volume, also when the change was made while the daemon was down. Such a
server cannot see a Clot's
files or the host. URL servers run nothing locally, and command servers written by hand run on the host.

## 5. Stage 3: the scripted onboarding chat

### 5.1 When it runs

Onboarding runs when the daemon starts with no `onboarding:done` in `state` and no chat holds any message. A fresh install is
the only case, whatever order the Clots are in. It is kept as a state machine in `src/onboarding/script.ts`, whose step and answers are stored as one snapshot
(`onboarding:chat` in `state`), written whole with the messages it posts. The machine resumes after a daemon restart at the step it was on, and re-posts that step's card if it was not answered.

### 5.2 How the messages are made

Each step is a message posted as the first Clot's own reply, written in advance, with no model call. The time zone and the "what
for" choice are Claritee widgets (`Options`, `Select`, `Button`), checked by the Claritee linter in the tests, and their answers come
back through the existing widget-answer route, where the script, not a session, takes them. The other steps use app-native cards,
because they carry secrets, need browser APIs or reuse a form the app already has: the Sign-in card (3.3); the key card (a password
field that posts to the daemon's onboarding key route and is never shown in chat); the project card (New Clot's name, icon and
repository fields); the import card (the folder picker card of 4.1, which opens the import dialog of 4.6, because the scan and the
MCP values it holds stay in the browser); and the inbox card (which opens the existing inbox dialog). A card is answered through the
daemon's onboarding answer route.

### 5.3 Locks during onboarding

- The composer is disabled throughout, with "Answer above, or skip setup" as its placeholder (names and repositories use `Input`
  widgets). It is enabled again when onboarding ends.
- The daemon refuses a message to the first Clot that is not an answer to the current card ("Answer above, or skip setup"), and a
  rewind of its chat. An answer given to a scripted widget stays out of rewind's reach after setup too: it offers no rewind and
  the daemon refuses one, since removing it would not bring the question back.
- Deleting the first Clot is refused by the daemon ("Finish setup first") and disabled in Manage Clots and the rail's menu with that
  reason shown as text beside it (a disabled menu item takes no hover, and a phone has none).
- The chat header shows "Skip setup", at every width. It asks for confirmation ("You can do all of this later in Settings"), then sets
  `onboarding:done`, lifts the locks and posts "Setup skipped. Everything is in Settings when you want it." The card that was live
  is locked and reads "Skipped".

### 5.4 The flow

The copy below is what the messages say.

While the first Clot's container is still starting, its chat says that it is starting, where the first card will be.

1. **Welcome and sign-in.** "Hi, I'm your first Clot. Let's get you set up. First, sign in to your Claude account. All your Clots
   will use that one sign-in." followed by the Sign-in card and, beside it in the same row, "Use the server's token for now". The
   caption under them says: "I recommend signing in. Without it your Clots can't use your claude.ai connectors or Artifacts, and they
   run on the server's token instead of your plan's limits. You can sign in later in Settings › Models." A failed sign-in keeps the
   card. When already signed in (a reload after the code, a sign-in from Settings), it shows "Continue" instead.
2. **Time zone.** "You're in {zone}, going by your browser. I'll use that for schedules and quiet hours." with `Options`: "That's
   right" / "Change", side by side. "Change" shows a `Select` of time zones. Everywhere the chat speaks of a zone it names the city
   alone ("Johannesburg"; the region too where two share a city), and the list is in that order after the browser's. `{zone}` is the
   browser's (`Intl.DateTimeFormat().resolvedOptions().timeZone`), sent with the answer to the sign-in card. The daemon
   checks the answer is a known IANA zone and writes it to `timeZone` through the config store.
3. **What for.** "What will you use Clots for? Pick one or both." with `Options` (multiple): "Organize my personal life" /
   "Automate tech projects", and "Next". "Next" with nothing picked is refused with "Pick one or both." and the widget stays open
   (a Claritee flag cannot follow a value).
4. **The reply.**
   - Personal: "Great! I'm your home Clot. I'm here to make your life easier, and if I start handling too much, you can always
     create another Clot."
   - Projects: "Splendid. I'm only here to get a project Clot set up, and you can delete me after."
   - Both: "Both it is. I'll look after your personal life and set up a project Clot for your code."
5. **The project Clot** (Projects or Both).
   - If no GitHub token works: "Your Clots need a GitHub account of their own to push branches and open pull
     requests. Create one, then a classic token with the repo and workflow scopes." with the steps as a list, linking GitHub's pre-filled token
     page, and the key card for `CLOT_GITHUB_TOKEN`. The step waits for a token that reads an account and has both scopes; the
     answered card reads "Connected as {login}". If GitHub cannot be asked about a token that is there, the card says "GitHub could
     not be reached. Check the internet connection." and offers "Check again" instead.
   - If there is no public address and none can be read from Tailscale (5.8), the address card comes before the project card: "To
     hear from GitHub, I need this server's public address: the web address under which other services reach it. Tailscale Funnel
     gives it one.", then how to get one, and "Then press Check again. If you already have an address that reaches this server, paste
     it instead." The card has a "Public address" field with "Save", "Check again" and "Skip". A check that finds nothing new keeps
     the card with "Tailscale still gives no address."; one that finds something else missing posts a new card for it. The answered
     card reads "Using {address}" or "Skipped". A restart with an address now there goes on by itself. Someone who picked only
     their personal life is never shown this card.
   - "What do we call your project Clot? Whichever repository you pick, add {account} as a collaborator first.": the project card, with New Clot's name
     field (the same rules, errors shown inline), icon picker and repository field (`owner/name` or URL, checked as New Clot does).
     An uninvited account gets the invitation instructions and "Check again". When the token's account owns the repository, the card
     warns that this token is the user's own and Clots will ignore the user's pushes and comments, without blocking "Create".
   - The Clot is created by `ClotCreator.create` with no tools. Its build runs in the background, with the existing progress events,
     while the flow goes on. Its build card reads "Setting up {project Clot}." and, once the Clot runs, "{project Clot} is set up."
     A failed build is posted with "Try again" and does not block the next steps: its card says "{project Clot} couldn't be set
     up." in place of "Setting up". The rail and the lists follow the build, so a Clot tried again is in them. The import holds that Clot's
     memories until it starts (4.4). The script records the created Clot's name, so a restart after this point never asks again.
   - The project Clot uses the sign-in of step 1: there is nothing more to sign in to.
   - The key card writes `CLOT_GITHUB_TOKEN` through a daemon route for the account keys (`CLOT_GITHUB_TOKEN`,
     `COMPOSIO_API_KEY`), which the general writing of keys refuses; Settings sets the same two with the same checks (5.7). The
     daemon reads the new value at once (`githubToken()` and each runner's `GH_TOKEN`), so the project Clot clones with it. The
     daemon starts without `CLOT_GITHUB_TOKEN` for this.
6. **Composio, then the import.** While Composio is not set up, a card of its own comes first: "A Composio API key lets me connect
   the services your plugins use." with the key field and "Skip". Composio is set up when the daemon starts, so saving the key
   restarts the daemon once no turn, worker or Clot build is running (when it runs as the systemd service; otherwise the card says
   how to restart it, "on your server" or by stopping and starting the daemon). Under that wait is "Skip restart", which calls the
   restart off: the key stays saved and takes effect at the next restart, and setup goes on without Composio. The restart happens
   before the browser holds a scan.
   Then "Now let's bring over your Claude Code setup: skills, plugins, rules and memories. I'm going to ask to look into your Claude
   configuration folder (~/.claude). This is so we can import the configuration." followed by the folder picker card. It is posted
   once the Composio card is settled, while the project Clot may still be building. After the scan, the import dialog of 4.6
   opens, the same as in Settings: the checklist table by kind with master boxes, everything checked by default except snapshot
   plugins, a scope per row ("All Clots" or a Clot; plugins installed for one project default to that project's Clot; rules for all
   Clots) and the project memory rows. "Skip" on the card goes on. Closing the dialog without importing leaves the card open; once
   an import is accepted, closing it answers the card. On a phone, or in a browser without the folder picker, the picker card says so
   and offers "Skip": the import is in Settings › Skills and plugins later.
7. **Services.** There is no services step: the services of the ticked plugins (4.7) are set up as soon as the import is in,
   under what was imported, with no button to press. Without Composio (the key or its restart was skipped) every row is an MCP row. What is left
   for the user is only to finish: "Finish connecting" for a Composio sign-in or key, a field and "Set them up" for a value a
   server needs, and "Retry the failed ones". The dialog closes itself, and setup moves on, once everything is set up or only
   still starting; a failed import row or service, one that did not start, or one that needs a sign-in keeps it open with "Done".
   Closing with something unfinished asks first, also while the files still come in and services wait to be set up. An MCP server's OAuth link is posted in the chat. A service that was added but does
   not work yet is passed on to the Clot's summary with that said ("added, but it didn't start", "needs a sign-in", "still
   starting").
8. **Inbox** (Personal or Both). "Want me to watch an email inbox? I can sort mail and draft replies." with the inbox card's
   buttons: "Connect one", which opens the existing inbox dialog (the card stays open until an inbox is saved), or "Not now".
9. **Done.** Onboarding sets `onboarding:done` and lifts the locks.
   - Personal: "That's it. Ask me for anything, like replying to an email or filling in a form in my browser."
   - Projects: "Here you go: {project Clot} is ready to become a software factory. You can delete me in Manage Clots."
     While the project Clot is still building, "{project Clot} is still being set up. It will be ready in a few minutes." takes the place
     of its "ready" sentence, and "{project Clot} couldn't be set up. Try again from its card above." if its build failed. In the
     "Both" message the same sentences take the place of "Ask either of us to do anything."
   - Both: "You're done. You have me for your personal life, and {project Clot} for your project. Ask either of us to do anything."

### 5.5 Answers, restarts and other messages

- Every answer is checked by the daemon: names by the New Clot rules, the time zone as an IANA zone, repositories as New Clot checks
  them. An answer to a step that is no longer the current one is refused, and the card shows it is done.
- A card posted again after a restart replaces the earlier one (the earlier one is shown as answered or withdrawn), so only one is
  live.
- A scripted widget's answer is stored together with what it leads to: one that could not be taken stores nothing and can be sent
  again.
- While onboarding runs, the daemon's notices and events routed to the first Clot wait in its queue and run after onboarding ends.
  Only turns wait. Intake goes on as usual, so an event is still routed and triaged by the daemon's small model calls (an event
  triage drops during setup is dropped as at any other time); "no model call" is about the setup chat's own messages and answers.
  What answers what the user is doing right now is posted at once: the import's summary, sign-in links for services and
  integration results.
- The Clot's session never saw the scripted messages. The first turn after onboarding gets a short summary in its prompt: what the
  user picked, the time zone, the project Clot's name, what was imported, and which services were set up.

### 5.6 After onboarding

A project Clot made in step 5 gets the existing onboarding checklist in its own chat (sign in, webhook, tools, push branch). Onboarding never
runs again on that install. Settings covers everything it did: Claude in Models, Skills and plugins, Integrations (the inbox, the
tools and the two account keys), and Manage Clots.

### 5.7 The account keys in Settings

`CLOT_GITHUB_TOKEN` and `COMPOSIO_API_KEY` are set in Settings, Integrations, Keys, on a fresh install and on an existing one. Both
are listed first, set or not ("Not set"), each with what it is, so nobody needs to know a key's name. Each can be added or replaced,
never removed. Only the user's Settings page and the setup chat's cards write them: the general writing of keys refuses them, and
no Clot tool or ask reaches them.

- A value is checked before it is written, with the same checks and refusal messages as the setup chat's cards, and a refusal
  writes nothing.
- The GitHub token takes effect at once, as the key card's does: the daemon reads it, every runner gets it as `GH_TOKEN`, and its
  account's login becomes the one by which events the Clots cause are recognised. Commits in containers that already run keep the
  earlier account's address until their next start.
- A Composio key takes effect at a restart, also when it replaces a working one. Under systemd the daemon restarts itself once no
  turn, worker or Clot build runs (one that starts just before the exit is waited for too); otherwise the Keys section says how to restart by hand. A wait that finds something still running after
  half an hour gives up, and the section says the same. The section shows the same lines as the
  setup chat's Composio card (waiting for a build, restarting, by hand, unreachable) for as long as the saved key is not the one in force, also
  after a reload. Saving the key already in force asks for no restart.
- A setup chat waiting at the matching card follows: a GitHub token set in Settings answers the key card, and a Composio key makes
  the Composio card wait for the restart.

### 5.8 The public address

`publicUrl` is where GitHub, Composio and sign-in links reach the intake. Nobody has to fill it in by hand.

- **Read from Tailscale.** The address is the one under which Funnel serves the intake's port to the internet: Tailscale is running
  (`tailscale status --json`), and `tailscale funnel status --json` lists a host that is open to the internet and forwards `/` to
  that port on this machine. It is `https://` and that name, with the port when it is not 443, never an IP address. Otherwise one of
  three things is missing: Tailscale, its sign-in, or Funnel, and the words for getting an address say which: install and sign in,
  `sudo tailscale up`, or `sudo tailscale funnel --bg {port}`.
- **When.** At the daemon's start, before the configuration is first checked, so that a file naming services that need an address
  loads. Afterwards only when something needs one and none is set: the setup chat's project steps, connecting a tool, adding a
  sign-in server, a Clot proposing a change to `sources` or `mcpServers`, and a new project Clot's checklist. Nothing polls for it.
- **Set means set.** An address in the file is never replaced by one read from Tailscale. The example file's placeholder counts as
  not set. Emptying the field in Settings takes the key out of the file, which is refused while a service needs it.
- **Typed in.** An address given on a card must be `https://` with a name, not an IP address or `localhost`, with no user name or
  password, and nothing after the host, not even a bare `?` or `#`. Its origin is saved.
- **Tried first.** Every address a person types (the setup card, the import's form, the connect dialog and Settings, General) is
  tried before it is saved: the daemon asks it for a value only it holds, with a time limit, no redirect followed and nothing of
  the answer shown. One that does not reach this server saves nothing and says "That address didn't reach this server." with
  "Save anyway", since some networks cannot reach their own address. In Settings, General nothing of the form is saved then, and the
  message and the button share a row under the setting. The
  address in force, an emptied field, one read from Tailscale, a hand edit and a Clot's proposal are not tried. For a `*.ts.net`
  name the try shows that Tailscale serves it, not that Funnel opens it to the internet.
- **Applied at once**, whether found, typed on a card, changed under Settings, General or edited in the file, with no restart:
  Composio's webhook subscription moves to it (or is made for the first time), sign-in links not yet used are replaced by new ones
  for the new address (a server already signed in keeps its tokens, and may need removing and adding again if that sign-in later
  dies), and every message, checklist and push notification reads the
  address in force. Settings, General follows a found address while it is open, unless the field holds an edit of the user's.
- **The web app's own host** is the machine's name on the tailnet, read from `tailscale status`: `tailscale serve` is the only way
  in, so an unset address, or one under another name, does not lock the user out. Without Tailscale to ask, the public address's
  host is used.
- **In a dialog.** Where connecting a service finds no address to be had, the import's services and Settings, Integrations' connect
  dialog ask for it in place ("This needs the server's public address first…", how to get one, "Then press Check again. If you
  already have an address that reaches this server, paste it instead.", the field, "Save" and "Check again") and go on once there is
  one.

## 6. Testing

- **Unit (daemon):** the login's URL capture, code write, rejected code and timeouts against a fake login process; a failed re-sign-in
  keeping the old login; what a Clot's copy holds, the renewal and its refusal, and the dead-login fallback; `memoryFolderName` and project matching; manifest classification (git remote
  found in `.git/config`, MCP servers, hooks, duplicates); the allow-list copy (links and escapes skipped); path and URL checks in
  `POST /import`; rules in the system prompt; `mcp_call`'s rating, asks and per-Clot scope; a command server's container; held project memories merged at the Clot's start; bringing a container to the
  wanted plugin set; held and applied updates; the script's transitions for each branch, a restart mid-step, skip, and the delete
  refusal;
  reading the address from Tailscale's answers, and its live application; the account keys' checks and the restart wait.
- **Unit (web):** the scanner against an in-memory directory handle (bounded transcript read, size limits, links skipped).
- **e2e (fake daemon):** the whole chat for each branch, with `showDirectoryPicker` stubbed by an in-memory folder; Skills and
  plugins and its import dialog; the Claude row in Models; the checklist's sign-in step.
- **Live:** the sign-in's assumptions (`scripts/spike-claude-login.ts`: a copy with no refresh token works, and a running session
  picks up a replaced one); the plugin CLI check (4.3); the command-server containers (4.9) with an `npx`, a `uvx` and a `bunx` server; one
  fresh local install run end to end in Chrome, importing this machine's `~/.claude`
  (pro-skills from GitHub) and signing in once.
