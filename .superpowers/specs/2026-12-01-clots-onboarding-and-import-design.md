# Clots: onboarding, and importing your Claude Code setup

Date: 2026-12-01
Follow-up to the first Clot (`2026-11-30-clots-first-clot-design.md`) and the Stage 4a web UI. It builds the queued idea
`docs/claude-login-from-web-ui.md`, whose note is removed when Stage 1 ships.

## 1. What it delivers

Starting with Clots means a terminal step for each Clot (`docker exec … claude /login`). Nothing carries over from
Claude Code: the skills, plugins, rules and memories someone uses every day stay on their computer. This spec has three stages, built
in order, each with its own plan:

1. **Claude sign-in from the web UI.** One sign-in in the browser covers every Clot.
2. **The importer.** Skills, plugins, rules and project memories come over from the user's `~/.claude`. Plugins with a git
   marketplace keep updating. Settings' Skills page becomes **Skills and plugins**.
3. **The scripted onboarding chat.** On a fresh install the first Clot talks the user through setup with pre-written messages
   and widgets: sign-in, time zone, what Clots are for, a project Clot, the import, services and an inbox. No model writes these
   messages. The configurer at the services step is the only model call in the flow.

Existing installs do not get the chat. They import from Settings (section 4.6) and sign in from General (section 3.4).

## 2. What stays outside the chat

The web app is reachable only once the server runs, Tailscale is up and `.env` and `clots.config.json` exist, so those steps stay in
the README and `deploy/setup-pi.sh`. `.env` keeps `CLAUDE_CODE_OAUTH_TOKEN` (the daemon's own model calls on the host use it) and
`GITHUB_WEBHOOK_SECRET`. `CLOT_GITHUB_TOKEN` becomes optional in `.env`, because the chat can write it. `clots.config.json` may be the
example's minimal form with one Clot and no repository, which is the first Clot.

The README's sign-in step (`docker exec -it clot-<name> claude /login` and the restart) is removed and replaced by "open the web app;
your first Clot walks you through the rest".

## 3. Stage 1: Claude sign-in from the web UI

### 3.1 The login, driven by the daemon

`src/agent/claude-login.ts` signs a container in. The plan's first task checks what the CLI offers: a non-interactive login (a flag
or subcommand that prints a URL and reads a code) is used if it exists. Otherwise the daemon runs the interactive `/login` in the
container under a pty (`docker exec -it`, with the pty on the daemon's side) and parses what it prints. Either way:

- The daemon captures the sign-in URL and sends it to the UI. It never opens the URL itself.
- The user opens the URL, signs in to claude.ai and gets a code. The UI posts the code to the daemon, which writes it to the
  login's stdin.
- Success is checked by `hasOwnLogin(container)`, not by parsing text. On success the Clot joins `ownLogins` without a daemon
  restart, and new sessions get the login's environment from `sessionEnv`.
- A login that has printed no URL within 30 seconds, or no success within 10 minutes of the URL, is ended and reported as
  "Sign-in didn't finish. Try again." Only one login runs at a time. A second request gets the running login's URL.
- The code is never logged or stored. The parsed URL is checked to start with `https://claude.ai/` or `https://console.anthropic.com/`
  before it reaches the UI.

### 3.2 One login for every Clot

After a successful login, the daemon copies `/home/clot/.claude/.credentials.json` into every other Clot's home volume
(`<container>-home`, owned by the `clot` user, mode 600), and into each new Clot's home volume when `ClotCreator` creates one. The
login's Clot is the source. A Clot that already has its own login is overwritten too, so all Clots share one account.

The plan's spike tests refresh-token rotation first: sign in once, copy the credentials into two containers, and run turns in both
across a token refresh. If a refresh in one container invalidates the others, sharing is dropped. Each Clot then shows the same
Sign-in card in its own chat or Settings row, and the onboarding signs in the first Clot plus each Clot it creates. The spike's result
is recorded in this section.

### 3.3 The Sign-in card

The Sign-in card is an app-native chat card, not Claritee, because it carries a code. It shows "Sign in with Claude". Pressing it
starts the login and shows "Open Claude" (a link to the URL, new tab) and a "Paste the code" field with "Finish". While the login
runs it shows a spinner. When it ends it shows "Signed in as <account email>", or the error with "Try again". The card is also used
in Settings (3.4).

### 3.4 Settings

General gets a **Claude** row showing the sign-in state ("Signed in as …" or "Not signed in; the Clots use the token from .env")
with "Sign in" or "Sign in again". That button opens the Sign-in card in a dialog.

## 4. Stage 2: the importer

### 4.1 Reading `~/.claude` in the browser

The web app runs on the server and the browser on the user's computer, so the browser reads `~/.claude` through
`showDirectoryPicker()`. The user picks the folder, and the browser asks "Let this site view files?". The picker exists in Chrome
and Edge on desktop. Other browsers, and any phone, get "Open Clots on a computer in Chrome or Edge to import." and the step can be
skipped. The card gives the folder's place (`C:\Users\<you>\.claude` on Windows, `~/.claude` elsewhere) and how to show hidden folders on
macOS (Cmd+Shift+.). The live check (section 6) confirms Chrome lets a page pick that folder.

The scanner (`web/lib/import/scan.ts`) reads only these, lazily, through the directory handles:

- `CLAUDE.md`, `rules/**/*.md`
- `skills/*/` (each skill folder, all files), `agents/*.md`, `commands/**/*.md`
- `plugins/installed_plugins.json`, `plugins/known_marketplaces.json`; for each installed plugin, its install path's
  `.claude-plugin/plugin.json`, `.mcp.json` and `hooks/hooks.json`; for each `directory` marketplace, its `.git/config`
- `projects/*/`: the folder names, `memory/*.md`, and for the folder's newest `*.jsonl` its first 64 KB, enough for the first
  line that has a `cwd`. No other transcript content is read.

Installed plugins whose recorded paths are Windows or macOS paths are matched by their position under `plugins/` (the part after
`plugins/cache/…` or `plugins/marketplaces/…`), not by the absolute path, which the picker cannot open.

Limits: a skill folder over 5 MB, a single file over 1 MB, or more than 500 files in a skill is listed with the reason and cannot
be checked. Symbolic links are skipped. Paths are kept relative and checked again by the daemon (4.4).

### 4.2 What the scan finds

The scan produces a manifest. Each item is one of:

| Kind | From | Goes to |
|---|---|---|
| Plugin (updating) | an installed plugin whose marketplace source is `github` or `git`, or `directory` with a git remote in `.git/config` (pro-skills) | cloned on the server from the marketplace; updates (4.5) |
| Plugin (snapshot) | an installed plugin with no git source | its files uploaded; does not update, and its row says so |
| Service | an installed plugin that declares MCP servers (`mcpServers` in `plugin.json`, or `.mcp.json`) | the services step (5.4 step 7) or the Settings dialog's configurer (4.6); never imported as a plugin |
| Skill | `skills/<name>/` | the daemon-made plugin of its scope (4.3) |
| Agent, Command | `agents/*.md`, `commands/**/*.md` | the daemon-made plugin of its scope |
| Rule | `CLAUDE.md`, `rules/**/*.md` | a global memory (4.4), one file each |
| Project memory | `projects/<folder>/memory/*.md` of the matched project | the project Clot's memory folder (4.4) |

A plugin with both MCP servers and skills is a Service. The configurer gets its MCP servers, and its row in the checklist also
offers "Import its skills too", which imports it as a plugin with the MCP servers left out. A plugin's hooks are always left out
(4.3), and its row says "Its hooks are left out" when it has any. Plugins installed with `scope: "local"` or `"project"` are listed
under their `projectPath`'s project, and default to that project's Clot when one is matched.

**Matching a project.** The project folders are listed by the real path in their transcript's `cwd`, newest first, and only those
with a non-empty `memory/`. `memoryFolderName(path)` (in `packages/ui-api-schemas`, shared by web and daemon) turns an absolute path into Claude
Code's folder name: every character that is not a letter or digit becomes `-`. So `/workspace/repo/` becomes `-workspace-repo`
(trailing separators are dropped first) and `C:\Users\L T\Documents\clots` becomes `C--Users-L-T-Documents-clots`. A folder whose
name does not equal `memoryFolderName(cwd)` is listed by its folder name. The folder whose path ends in the repository's name
(case-insensitive) is preselected. "None" is always offered.

### 4.3 Plugins in the containers

The daemon keeps plugins under `data/plugins/`:

- `marketplaces/<marketplace>/`: a `git clone` of each git marketplace, at the commit the update check last took.
- `uploaded/<plugin>/`: snapshot plugins as uploaded.
- `made/<scope>/`: the daemon-made plugin per scope (`all`, or a Clot's slug), named `imported` (or `imported-<clot>`), holding the
  loose skills, agents and commands of that scope in a plugin layout.
- `plugins.json` records each imported plugin: name, marketplace, source (`git` with URL, or `snapshot`), scope (`all` or a Clot),
  the commit or upload time, and the last update check.

What a container gets is a **hook-free copy**: the plugin's folder without `hooks/`, and with `hooks` and `mcpServers` removed from
its `plugin.json`. A hook runs commands outside the tool lock, so it would get around the main session's read-only lock. The copy is
put root-owned at `/opt/clots/plugins/<name>/` the way the daemon's own plugin is installed (`pluginInstallSteps`), at each container
start and after an import, removal or update. The runner's `plugins` list for main sessions becomes the daemon's plugin plus every
`all` plugin plus the Clot's own. Workers get the same imported plugins, but not the daemon's plugin.

Two plugins may not have the same name. An import that would clash is refused for that row ("A plugin named … is already
imported").

### 4.4 Importing on the daemon

The web app posts the checked items to `POST /import` (schema in `packages/ui-api-schemas`): plugin references (marketplace source,
plugin name, scope), uploaded files for snapshot plugins and loose items (base64, at most 50 MB per request; several requests if
more), rules and project memories as text. The daemon checks every path again: relative, no `..`, no absolute path, a name pattern
for plugins and skills.

- **Git plugins** are cloned with `git clone --depth 1` into `marketplaces/`, over HTTPS only. The plugin's folder is found through the
  marketplace's `.claude-plugin/marketplace.json`. A clone that fails (private repository, no network) makes that row fail with
  the reason, and offers "Upload it instead" (a snapshot from the picked files).
- **Rules** become global memories `global-clot-<topic>.md`, `<topic>` being the file name in kebab case (`CLAUDE.md` becomes
  `claude-md`). They go through the global memory path as a change by the user, so they are applied at once and posted in the
  importing Clot's chat with `/memory undo`.
- **Project memories** are kept in `data/import/memory/<clot>/` until the Clot's container exists and has started, then copied into
  `/home/clot/.claude/projects/-workspace-repo/memory/` (for a Clot without a repository, `-workspace`). A file of the same name
  there is replaced. The copied `MEMORY.md` keeps its lines, and the daemon's block is renewed at the next global memory sync. The
  held copy is removed once written.
- **Services** are not imported here. They go to the configurer (5.4 step 7, 4.6).

Each import posts a summary in the importing Clot's chat: what was imported, to which Clots, and what failed. Imported plugins and
skills take effect at each Clot's next session start. A resumed session keeps the plugin list it started with, so the summary says
"Send /close in a Clot's chat to use them now".

### 4.5 Updates

Git plugins are checked at daemon start and every 24 hours: `git fetch --depth 1` and a compare with the recorded commit. A newer
commit is checked out, its hook-free copy rebuilt and put into the containers, and `plugins.json` updated. A failed check is logged,
retried at the next check, and shown on the plugin's row ("Couldn't check for updates: …"). An update never interrupts a turn. It is
used from the next session start.

### 4.6 Settings: Skills and plugins

The Skills page becomes **Skills and plugins**, with three sections:

- **Plugins.** Name, where it comes from (the marketplace's repository, or "Uploaded"), "Updates automatically" with the last check,
  or "Doesn't update", its scope ("All Clots" or the Clot's name), and Remove. Removing deletes the plugin's files and its copy in the
  containers. Clots stop seeing it at their next session start.
- **Skills.** Imported skills and taught skills together, each tagged "Imported" or "Taught", with scope and Delete as today.
- **Import from Claude Code.** A button that opens the import dialog: the picker card (4.1), the checklist (5.4 step 6) with a scope
  column offering "All Clots" and each Clot, and the services (5.4 step 7). This is how an existing install imports.

## 5. Stage 3: the scripted onboarding chat

### 5.1 When it runs

Onboarding runs when the daemon starts with no `onboarding:done` in `state` and the first Clot's chat is empty. A fresh install is
the only case. It is kept as a state machine in `src/onboarding/script.ts`, whose step and answers are stored under `onboarding:*`
in `state`. The machine resumes after a daemon restart at the step it was on, and re-posts that step's card if it was not answered.

### 5.2 How the messages are made

Each step is a message posted as the first Clot's own reply, written in advance, with no model call. Choices, names, the icon and
the checklist are Claritee widgets (`Options`, `Input`, `Checkbox`, `Table`, `Button`), checked by the Claritee linter in the tests,
and their answers come back through the existing widget-answer route, where the script, not a session, takes them. Three steps use
app-native cards instead, because they carry secrets or need browser APIs: the Sign-in card (3.3), the folder picker card (4.1), and
the key card (a password field that posts to the daemon's existing `.env` key route and is never shown in chat).

### 5.3 Locks during onboarding

- The composer is disabled throughout, with "Answer above, or skip setup" as its placeholder (names and repositories use `Input`
  widgets). It is enabled again when onboarding ends.
- Deleting the first Clot is refused by the daemon ("Finish setup first") and disabled in Manage Clots and the rail's menu with that
  tooltip.
- The chat header shows "Skip setup". It asks for confirmation ("You can do all of this later in Settings"), then sets
  `onboarding:done`, lifts the locks and posts "Setup skipped. Everything is in Settings when you want it."

### 5.4 The flow

The copy below is what the messages say.

1. **Welcome and sign-in.** "Hi, I'm your first Clot. Let's get you set up. First, sign me in to Claude so I can work on your plan."
   followed by the Sign-in card. A failed sign-in keeps the card. Skipping it is not offered here, but "Skip setup" stays available.
2. **Time zone.** "Your server says it's in {zone}. I'll use that for schedules and quiet hours." with `Options`: "That's right" /
   "Change". "Change" shows a `Select` of time zones. The answer is written to `timeZone` through the config store. `{zone}` is
   the server's zone (`Intl.DateTimeFormat().resolvedOptions().timeZone`), or the config's when that was set by hand.
3. **What for.** "What will you use Clots for? Pick one or both." with `Options` (multiple): "Organize my personal life" /
   "Automate tech projects". Nothing picked keeps "Next" disabled.
4. **The reply.**
   - Personal: "Great! I'm your home Clot. I'm here to make your life easier, and if I start handling too much, you can always
     create another Clot."
   - Projects: "Splendid. I'm only here to get a project Clot set up, and you can delete me after."
   - Both: "Both it is. I'll look after your personal life and set up a project Clot for your code."
5. **The project Clot** (Projects or Both).
   - If no GitHub token works (`repo-access.ts` check): "Your Clots need a GitHub account of their own to push branches and open pull
     requests. Create one, then a classic token with the repo and workflow scopes." with the steps as a list and the key card for
     `CLOT_GITHUB_TOKEN`. The step waits until the token reads the account.
   - "What should we call it?": `Input` for the name (the same rules as New Clot, errors shown inline) and the icon picker.
   - "Which repository? Invite {account} as a collaborator first.": `Input` for `owner/name` or URL, checked as New Clot does. An
     uninvited account gets the invitation instructions and "Check again".
   - The Clot is created by `ClotCreator.create` with no tools. Its build runs in the background, with the existing progress events,
     while the flow goes on. A failed build is posted with "Try again" and does not block the next steps. The import holds that Clot's
     memories until it starts (4.4).
6. **Import.** "Now let's bring over your Claude Code setup: skills, plugins, rules and memories. I'm going to ask to look into your
   Claude configuration folder (~/.claude). This is so we can import the configuration." followed by the folder picker card. After
   the scan, a `Table` of `Checkbox` rows, all checked by default except snapshot plugins, grouped by kind. Each row has its name, a
   one-line description from its manifest or `SKILL.md`, and notes (doesn't update, hooks left out). With a project Clot, each
   plugin, skill, agent and command row has a `Select`: "All Clots" (default) or the project Clot. Plugins installed for one
   project default to that project's Clot. Rule rows say "Global memory" with no choice. The project memory row shows the matched
   folder with a `Select` of the others and "None". "Import" posts to `POST /import`. "Skip" goes on.
7. **Services.** Only when the scan found Services. "These plugins connect to services. I'll set them up through Composio where it
   has the service, and as an MCP server otherwise." with one row per service: the service name, "Composio: {toolkit}" or "MCP
   server: {url or command}", and a `Checkbox`. "Set them up" sends the checked ones to the configurer, which already sets up Composio
   toolkits and is extended to write `mcpServers` entries. OAuth connections show connect buttons in the chat. Without a Composio key
   in `.env`, the Composio rows show the key card for it first, or can be unchecked. A configurer failure is posted per row with the
   reason.
8. **Inbox** (Personal or Both). "Want me to watch an email inbox? I can sort mail and draft replies." with `Options`: "Connect
   one", which opens the existing inbox dialog, or "Not now".
9. **Done.** Onboarding sets `onboarding:done` and lifts the locks.
   - Personal: "That's it. Ask me for anything, like replying to an email or filling in a form in my browser."
   - Projects: "Here you go: {project Clot} is ready to become a software factory. You can delete me in Manage Clots."
   - Both: "You're done. You have me for your personal life, and {project Clot} for your project. Ask either of us to do anything."

### 5.5 After onboarding

A project Clot made in step 5 gets the existing onboarding checklist in its own chat (webhook, tools, push branch). Onboarding never
runs again on that install. Settings covers everything it did: Claude in General, Skills and plugins, Integrations, Manage Clots and
the inbox.

## 6. Testing

- **Unit (daemon):** the login's URL capture, code write and timeouts against a fake pty; the credentials copy; `memoryFolderName`
  and project matching; manifest classification (git remote found in `.git/config`, MCP servers, hooks); the hook-free copy; path
  checks in `POST /import`; rules to global memories; held project memories written at the Clot's start; update checks against a
  local git repository; the script's transitions for each branch, a restart mid-step, skip, and the delete refusal.
- **Unit (web):** the scanner against an in-memory directory handle (bounded transcript read, size limits, links skipped).
- **e2e (fake daemon):** the whole chat for each branch, with `showDirectoryPicker` stubbed by an in-memory folder; Skills and
  plugins and its import dialog; the Claude row in General.
- **Live:** the refresh-token spike (3.2); one fresh local install run end to end in Chrome, importing this machine's `~/.claude`
  (pro-skills cloned from GitHub) and signing in.
