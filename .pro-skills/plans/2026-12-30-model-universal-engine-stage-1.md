# Model-Universal Engine, Stage 1 (Engine) Implementation Plan

> **Execution workflow** — Use `pro-skills:executing-plans` for session roles, manual verification, and recording deviations. The executor implements the tasks with TDD and tracks them with the checkboxes.

**Goal:** Clots run on one OpenCode server with Claude only, and nothing changes for the person except that the claude.ai connectors are gone.
**Specs:** `.pro-skills/specs/2026-12-30-model-universal-engine-design.md`, stage "Engine" (sections 2 to 5, 8 to 10). Section 6's roles and section 7 are stage 2.
**Architecture:** The daemon starts one container, `clots-engine`, with OpenCode 2.7.0, Claude Code and a Clots plugin. A new `EngineRunner` implements the existing `AgentRunner` interface over OpenCode's HTTP API. The plugin sends every tool call to the daemon over a bridge the daemon opens; the daemon translates it to Claude Code's tool names, judges it with today's code, and runs it in the Clot's own container.
**Tech Stack:** OpenCode 2.7.0 (`@opencode/cli`, `@opencode/client`, `@opencode/plugin`), Claude Code, Node, TypeScript, Docker, vitest, Playwright.

## Global Constraints

- OpenCode is pinned to exactly `2.7.0` everywhere. A new version is taken only with the lock tests passing.
- The engine holds no Clot's files, has no Docker socket and publishes no port except its API on `127.0.0.1`, behind a password made at each start.
- No tool call runs unless the daemon judged that exact call. No answer, a late answer or a lost bridge means refused.
- OpenCode's rules are `ask` for every action and `deny` only for the switched-off tools.
- Clots never reads or copies a Claude token while the engine is in use.
- The two engines never run at once.
- `engine: "claude-code"` keeps today's behaviour, less the connectors, until stage 2 ends.
- UI text, docs and features stay the same except where the connectors are removed.
- If any proof in Task 1 fails, stop and bring it to the owner. Do not design around it alone.

## File Map

Paths are inside `apps/daemon/` unless they start at the root.

| File | Responsibility |
|---|---|
| `docker/engine/Dockerfile` | The engine image: Node, OpenCode's platform binary, Claude Code, plugin, bridge, relay |
| `engine/plugin/` | The Clots plugin for OpenCode. Plain ES modules with no dependency beyond `@opencode/plugin` |
| `engine/bridge.mjs` | Joins the daemon's `docker exec` stdio to the plugin's unix socket |
| `engine/relay.mjs` | The command OpenCode's shell runs: takes a ticket, passes output and exit code through |
| `docker/clot-tools.mjs` | The helper in the Clot image that does file work |
| `src/engine/container.ts` | Starts, checks and restarts `clots-engine` |
| `src/engine/bridge.ts` | The daemon's end of the bridge: requests, answers, streams, time limits |
| `src/engine/protocol.ts` | The message types both ends share, with zod schemas |
| `src/engine/canonical.ts` | OpenCode tool calls to Claude Code names and inputs, and back |
| `src/engine/judge.ts` | One verdict for a call, from the session's kind and today's checks |
| `src/engine/clot-tools.ts` | The long-lived helper process of each Clot's container |
| `src/engine/shell.ts` | Tickets and running commands in containers |
| `src/engine/sessions.ts` | Session and message mapping (SQLite) |
| `src/engine/runner.ts` | `EngineRunner implements AgentRunner` |
| `src/engine/events.ts` | OpenCode's event stream, and reading back after a gap |
| `src/engine/folder.ts` | A Clot's folder in the engine: configuration, skills, agents, commands, instructions |
| `src/engine/ask-model.ts` | One question to a model with a JSON answer, for the reviewers |
| `src/engine/switch.ts` | Moving every Clot between engines |
| `src/engine/prices.ts` | List prices for spend reports |
| `src/agent/runner.ts`, `src/clot.ts`, `src/workers.ts`, `src/daemon.ts`, `src/config.ts` | Wiring; removal of the connectors |
| `src/sweep.ts`, `src/agent/connectors.ts`, `src/asks/connector.ts` | Deleted with their tests |
| `tests/engine/`, `tests/helpers/scripted-model.ts` | Tests against the real engine image |
| Root: `README.md`, `CLAUDE.md`, `CONTRIBUTING.md`, `clots.config.example.json`, `deploy/*`, `.github/workflows/ci.yml` | Docs, build, backup, CI |

## Key Decisions & Gotchas

**The seam**
- `AgentRunner` in `src/agent/runner.ts` is the whole seam: `startTurn`, `push`, `stop`, `rewindSession`. `clot.ts` and `workers.ts` stay unaware of the engine. Change the interface only where this plan says so.
- `readUsage` and `structuredQuery` are used outside it. Tasks 7 and 8 cover them.

**Translating names is what keeps the lock the same**
- Every guard, permission rule, ask and test speaks Claude Code's names (`Bash`, `Read` with `file_path`, `mcp__clots__x`). `canonical.ts` translates before anything is judged, and no OpenCode name goes past it.
- A tool name `canonical.ts` does not know is refused.
- Under the SDK, Claude Code itself matched some of the person's rules (`NativeRules`, `ruleAsked` for reason type `rule`). The engine does no matching, so `permissions/match.ts` must cover every kind of rule `native()` hands over. The fixtures of `spike-permissions.ts` say what Claude Code matched.
- A yes to an `mcp`, `publication` or rule ask still works by the session repeating the exact call.

**OpenCode facts (read in 2.7.0)**
- `execute.before` may reject a call and sees its full input. `permission.evaluate` sees only action and resources, runs on `ask` and `allow`, and may set `allow`. A configured `deny` never reaches it.
- `ToolEditor.update(id, fn)` can replace a built-in tool's `execute` and keeps the rest. For `shell`, wrap the original `execute` and change its input to the relay command, so background commands, time limits and truncation stay OpenCode's.
- Denying `execute` puts tools in the list that were inside it: `opencode_session_*`, `automation_*`, `opencode_worktree_list`, `opencode_models`, `opencode_*_mcp_*`. Deny all of those by name. Test the exact list of tools offered, so a new one fails the test.
- OpenAI models are offered `patch` instead of `edit` and `write`; Claude is not. Build and test `patch` now with the scripted model.
- Subagents always run in the background, in a session with a `parentID`. A turn is over only when its session is idle and no subagent of it is running. The `experimental.idle` hook lists what still runs.
- `session.generate` answers `""` when the model tries a tool. Treat it as no answer.
- Models are listed a few seconds after start, Claude's last (11 s seen). Wait for the model that is needed, up to 60 s, before calling the engine ready.
- Claude Code added `PR_ATTRIBUTION` to pull requests from its settings, which the engine does not load. The instructions of main sessions and workers must ask for that line (Task 6).
- `configDir` in the provider settings was ignored by the sign-in check. Set `CLAUDE_CONFIG_DIR` in the engine's environment.
- Claude Code tells the model its own working directory, which is the engine folder. The session's instructions must say where the Clot's files are and that relative paths start there. The proof checks that the model gets it right.
- A subscription's cost is reported as 0. Spend reports come from tokens and `prices.ts`.
- OpenCode caps Claude's context at 432,000 tokens. The window is what the engine's model list says, never the model's own figure.
- The rate limit of a Claude turn is in the provider metadata of the finished step (`claude-agent.rateLimit`), the same object as the SDK's `rate_limit_event`.

**The bridge**
- The daemon listens on loopback, which a container on Linux cannot reach, and no new port may be opened. So the daemon connects inward: `docker exec -i clots-engine node /opt/clots/bridge.mjs` joins its stdio to the unix socket the plugin listens on. Messages are JSON, one per line, with an ID.
- A plugin accepts one bridge at a time. The newest one wins, and requests waiting on the old one are refused.

**The prompt cache**
- The tools a session is offered never change during its life. A confined turn (audit, discussion, recap), a side question and a keep-warm ping refuse calls when they are made. Audit tools are therefore always listed and refused outside an audit. Hiding tools would lose the cached prefix.

**The switch**
- Claude's refresh token rotates. The engine uses the existing `clots-claude-home` volume, so the sign-in is kept, and the `clots-claude` container is stopped before the engine starts. The copies in Clot containers are removed at the switch.

**Removing the connectors** applies to both engines: the sweep, `connectors.ts`, `asks/connector.ts`, `runOneOff`, `accountRun`, the connector branch of `mcpDecision` and the `sweep` configuration. An old configuration that still has `sweep` must load, with one line in the log.

## Tasks

### Task 1: Prove the five unknowns
**Files:** `scripts/spike-engine.ts` (create), `docker/engine/Dockerfile` (create), `tests/helpers/scripted-model.ts` (create), `package.json` (scripts)
**Interfaces:**
- Produces: the `clots-engine:dev` image, built by `pnpm run image` beside the Clot image; `startScriptedModel(): Promise<{ url: string; requests: ModelRequest[]; close(): Promise<void> }>`, an OpenAI-style server that makes the tool calls a prompt names as `CALL [{"name","args"}] END` and otherwise echoes it

**Build:**
- The image is `node:24-trixie-slim` with user `clot` (1001), Claude Code installed as in the Clot image, and OpenCode's binary taken from its npm platform package, without the install script. It builds for x64 and arm64. Self-update is off. The build context is `apps/daemon`, since the image also takes `engine/`.
- The spike uses a minimal plugin to show, in order: (1) `ask` turned into `allow` for one call ID and no other, and nothing running with the plugin absent, broken or silent; (2) memory at rest and with six sessions, on x64 and on the Pi; (3) replaced `read` and `edit`, and a relayed command with exit code, stop and background, in another container; (4) the rate-limit metadata after a Claude turn; (5) two folders whose skills and instructions do not mix, and Sonnet 5.6 reading and editing by relative path in `/workspace`.
- It also records whether `session.generate` works while a turn runs in the same session, and the names of the text events.
- Each result goes under Key Decisions as one line. Only (4) and (5) spend plan allowance.
- Copying the image to the Pi and running it there needs the owner's yes. It must not touch the running Clots.

**Tests (behaviours):**
- The scripted model makes one call, two calls at once, a call after a tool result, and an echo

**Done when:** `pnpm --filter @clots/daemon exec tsx scripts/spike-engine.ts` prints `ok` for all five, on the laptop and the Pi. Any failure stops the stage.

- [ ] Task 1 complete

### Task 2: Remove the claude.ai connectors
**Files:** delete `src/sweep.ts`, `src/agent/connectors.ts`, `src/asks/connector.ts` and their tests; modify `src/agent/runner.ts`, `src/agent/command-check.ts`, `src/agent/claude-account.ts`, `src/asks.ts`, `src/config.ts`, `src/live-config.ts`, `src/gate-ticker.ts`, `src/store.ts`, `src/spend.ts`, `src/daemon.ts`, `src/ui-api/routes/settings.ts`, `packages/ui-api-schemas`, the web settings pages with their skeletons and labels, `apps/web/e2e`
**Interfaces:**
- Produces: `mcpDecision` with two outcomes, own server or refused

**Build:**
- Remove what Key Decisions lists. Remove the sweep's row in Settings and in the skeleton.
- Open connector asks are withdrawn at start with "claude.ai connectors are no longer supported. Connect the service in Settings, Integrations." Answered ones still show in the chat.
- Permission rules for `mcp__claude_ai_*` are kept, never match, and are marked "No longer used" where rules are listed.
- Spend already booked to the sweep stays in reports.
- Update the canvas for each changed screen before committing.

**Tests (behaviours):**
- A configuration with `sweep` loads and logs one line; saving it again drops the key
- An open connector ask from an older database is withdrawn once, and a second start does nothing
- A `mcp__claude_ai_Slack__post` call is refused in main sessions and workers

**Done when:** `pnpm test`, `pnpm run typecheck` and `pnpm run lint` pass, and `grep -ri "claude_ai\|connectors" apps/daemon/src` finds only the withdrawal and the rule note.

- [ ] Task 2 complete

### Task 3: The engine container and the bridge
**Files:** `src/engine/container.ts`, `src/engine/bridge.ts`, `src/engine/protocol.ts`, `engine/bridge.mjs`, `engine/plugin/index.js`, `tests/engine/bridge.test.ts` (create)
**Interfaces:**
- Produces:
  - `EngineContainer { start(): Promise<Engine>; stop(): Promise<void>; onDown(cb): void }`, `Engine { url: string; password: string; startId: string }`
  - `Bridge { ready(): Promise<void>; on<K extends keyof Requests>(kind: K, handle: (r: Requests[K]["in"]) => Promise<Requests[K]["out"]>): void; ask(kind, payload): Promise<unknown> }`
  - Kinds from the plugin: `judge { sessionId, callId, tool, input }` → `{ run: true; ticket: string } | { run: false; reason: string }`; `exec { ticket }` → a stream of `{ out } | { err } | { exit }`; `file { sessionId, callId, op, input }`; `tool { sessionId, callId, name, input }`; `after { sessionId, callId, tool, input, ok }` → `{ note?: string }`; `idle { sessionId, background }` → `{ goOn?: string }`
  - Kinds to the plugin: `hello { startId }` → `{ version, startId }`; `tools { specs }`; `generate { model, effort, system, prompt }`

**Build:**
- Global configuration: `ask` for `*`, the denies from Key Decisions, automatic compaction, sharing, self-update, formatters and language servers off, free models disabled.
- Volumes: `clots-engine-data` for OpenCode's data and folders, `clots-claude-home` for the Claude sign-in. A network of its own.
- Ready means: the API answers, `hello` returned this start's ID and the expected plugin version, and a test call for a tool named `clots_probe` was refused with the daemon's own reason.
- `judge` has no answer after 10 minutes: refused. An ask does not hold a call open, so nothing legitimate waits that long. A lost bridge refuses everything waiting at once.
- Down (exit, API silent for 30 s, bridge gone for 10 s): stop, then start again after 1, 2, 4 … 60 s. `onDown` fires once for each outage.

**Tests (behaviours):**
- Two requests at once get their own answers; a malformed line is dropped and logged without its content
- A second bridge refuses what waited on the first
- With the plugin missing, throwing at load, or never answering `hello`, `start()` does not resolve and nothing was prompted
- The offered tools are exactly the expected list

**Done when:** `CLOTS_ENGINE_TESTS=1 pnpm --filter @clots/daemon exec vitest run tests/engine/bridge.test.ts` passes.

- [ ] Task 3 complete

### Task 4: One verdict for each call
**Files:** `src/engine/canonical.ts`, `src/engine/judge.ts` (create), `src/agent/runner.ts` (move the decisions out of its hooks into functions both engines call), `src/permissions/match.ts`, `tests/engine/canonical.test.ts`, `tests/engine/judge.test.ts`
**Interfaces:**
- Consumes: `judge` requests (Task 3)
- Produces:
  - `canonical(tool: string, input: unknown, cwd: string): CanonicalCall[] | undefined`, `CanonicalCall { name: string; input: Record<string, unknown> }`
  - `judgeCall(turn: LiveTurn, callId: string, calls: CanonicalCall[]): Promise<Verdict>`
  - `LiveTurn { clot: string; kind: "main" | "worker" | "confined" | "none"; cwd: string; request?: TurnRequest; granted: Set<string> }`

**Build:**
- Names: `shell`→`Bash`, `read`→`Read`, `write`→`Write`, `edit`→`Edit`, `glob`→`Glob`, `grep`→`Grep`, `webfetch`→`WebFetch`, `websearch`→`WebSearch`, `skill`→`Skill`, `subagent`→`Agent`, a daemon tool→`mcp__clots__<name>` (workers `mcp__clots_worker__`, audits `mcp__clots_audit__`). `patch` becomes one `Write` or `Edit` for each file it adds, changes, moves or deletes, and all must pass. A patch that cannot be parsed is refused.
- Paths become absolute against the session's folder in the container, with `~` as `/home/clot`.
- The order is the one in `turnOptions` today for main sessions and workers and in `confinedOptions` for confined turns: move it, do not rewrite it. `kind: "none"` refuses all.
- A subagent's session resolves to its parent's turn, at any depth. An unknown session, or one with no live turn, is refused.
- The ticket is random, bound to session, call and input, and used once.

**Tests (behaviours):**
- The existing cases for the lock, the worker guard, the permission rules and the memory refusals run through `canonical` and give the same answers. Run the same table for both engines instead of copying cases
- Every kind of rule in the `spike-permissions` fixtures matches as Claude Code did, compound commands included
- A patch that touches one allowed and one refused file is refused whole
- A call from a subagent's subagent gets the worker's limits
- An ask rule's call is refused with today's text, and after a yes the same call runs once and not twice

**Done when:** both test files and all of `tests/permissions-*.test.ts` pass.

- [ ] Task 4 complete

### Task 5: Files and commands in the Clot's container
**Files:** `docker/clot-tools.mjs`, `docker/Dockerfile`, `src/engine/clot-tools.ts`, `src/engine/shell.ts`, `engine/plugin/tools.js`, `engine/relay.mjs`, `tests/engine/tools.test.ts`
**Interfaces:**
- Consumes: tickets (Task 4), `file` and `exec` (Task 3)
- Produces: `ClotTools { run(clot: string, op: FileOp, input: unknown, signal: AbortSignal): Promise<ToolOutput> }`, `Shell { exec(ticket: string): AsyncIterable<ExecChunk>; killTurn(sessionId: string): Promise<void> }`

**Build:**
- One helper process for each Clot (`docker exec -i -u clot … node /usr/local/lib/clot-tools.mjs`), started when first needed and again after it dies. A `docker exec` for every read would be too slow on the Pi.
- Its answers have the form each OpenCode tool promises in its description: numbered lines, 2,000 lines or 50 KB a page, images and PDFs as attachments, an edit that must match once, ripgrep's order and limits for `glob` and `grep`.
- Reading a file for the first time in a session also returns the `CLAUDE.md` or `AGENTS.md` files between it and the repository's root that the session has not had. OpenCode's own `read` does this and the replacement loses it.
- `webfetch` fetches from the Clot's container, as today, with the network the Clot has.
- The relay prints what it receives and exits with the command's code. Its own end (OpenCode stopped it) kills the whole process tree of the command in the container.
- Commands get the environment today's sessions get: `GH_TOKEN`, a worker's `PORT` and the Clot's own values, by name on the command line and never by value.
- When a turn ends, its background commands end too, as they do today.
- `after` carries the note `postToolAnswer` gives today (a refused Clapboard save) back into the tool's result, and memory reads reach `onRead`.

**Tests (behaviours):**
- A link in the workspace that points at the engine's sign-in path finds nothing there
- Output on both streams, exit code 3, quotes, `$()`, newlines and 5 MB of output come through whole
- A used, unknown or foreign ticket runs nothing
- Stopping a turn during `sleep 600 & sleep 600` leaves neither process
- An edit with no match or two matches changes nothing and says which
- A helper killed during a call fails that call and serves the next
- A PNG comes back as an image

**Done when:** `CLOTS_ENGINE_TESTS=1 … vitest run tests/engine/tools.test.ts` passes.

- [ ] Task 5 complete

### Task 6: A Clot's folder in the engine
**Files:** `src/engine/folder.ts` (create), `src/import/sync.ts`, `src/improvements/skills.ts` (the projector also writes here), `src/agent/prompts.ts`, `engine/plugin/tools.js` (skill), `tests/engine/folder.test.ts`
**Interfaces:**
- Produces: `EngineFolders { sync(clot: string): Promise<{ path: string; instructions: string }> }`

**Build:**
- `/engine/clots/<slug>/` holds only what the daemon writes: configuration, skills (shipped with extensions, taught, imported, the repository's `.claude/skills`), agents and commands. It is written beside the live one and swapped, and never while a turn of that Clot runs.
- Only text files under the importer's allow-list and limits are taken from a container. Links are not followed.
- Agents become OpenCode agents: name, description, prompt; `tools` becomes the calls the judge allows that agent; a model alias becomes the same Claude model; an unknown model is dropped with a note in the import page's warnings.
- `skill` answers with the folder the skill has in the Clot's container, not the engine's, since its scripts run there.
- Session instructions are, in today's order: the Clot's prompt, roster, the person's rules, the repository's `CLAUDE.md` or `AGENTS.md` with its imports, the memory index, the note on where files are, and the pull request line. They are fixed when the session is made, as today's system prompt is.
- `@path` in a message the person typed is replaced by the file's content through the Clot's helper, after the call is judged as a `Read`. In any other message it stays as written.
- Revoked skills keep being refused by `revoked`.

**Tests (behaviours):**
- Two Clots with a skill of the same name each load their own; a skill's reported folder exists in the container
- A repository with `.opencode/plugins/x.js` and `opencode.json` changes nothing in the engine
- `@secret` in an event's text is not read, and in a typed message it is refused where a deny rule covers it
- An imported agent limited to `Read` is refused `Bash`

**Done when:** `tests/engine/folder.test.ts`, the import tests and the improvements tests pass.

- [ ] Task 6 complete

### Task 7: The runner
**Files:** `src/engine/runner.ts`, `src/engine/events.ts`, `src/engine/sessions.ts`, `src/engine/prices.ts` (create), `src/agent/tool-server.ts` (tool specs without the SDK), `tests/engine/runner.test.ts`
**Interfaces:**
- Consumes: everything above
- Produces: `class EngineRunner implements AgentRunner`; tables `engine_sessions(session_id PRIMARY KEY, clot, engine_id, created_at)` and `engine_messages(prompt_id PRIMARY KEY, session_id, message_id NULL, sent_at)`; `toolSpecs(tools: DaemonTools | WorkerTools | ConfinedTools): ToolSpec[]`, used by the SDK server and the plugin alike

**Build:**
- The daemon's session IDs stay; the tables map them. A prompt's row is written before it is sent, with the prompt ID in the message's metadata, so a lost answer is settled by reading the session and never by sending again.
- `startTurn`: the first prompt starts the session; `push` sends with delivery `steer`, and returns false once the turn has ended; `context` goes ahead of the text as a part of its own; images go as attachments.
- `onText` and `onTextDelta` keep their keys. A subagent's text and tool calls are not reported, as today.
- `onStop` runs from the `idle` request. Its reason goes back as `goOn`, and the plugin adds it as a message.
- `side` and `noTools` turns use `session.generate`. A session with nothing in it yet uses a new session that is deleted afterwards. At most today's two at once.
- `stop()` interrupts the session and its subagents, then `Shell.killTurn`. If the turn has not ended after `stopKillMs`, the engine's Claude process for that session is ended. A stop before the prompt was sent sends nothing.
- Confined turns: `kind: "confined"`. The budget's reply limit is set in the `model.request` hook, and `guard.afterBatch()` false interrupts the turn. `budget.ts` counts up to `CHAIN` requests Claude Code may make by itself; measure this again on the engine and correct the constant and its header comment.
- `rewindSession`: revert to the mapped message without files, then commit. `RewindRefusedError` when the part to remove holds a user message without a prompt ID. Rewinding to the first message starts the session again under the same daemon ID.
- `TurnResult`: `context` from the last step's tokens and the engine's window; `totalCostUsd` as the session's running total from tokens and prices; `limit` from the rate-limit metadata or a quota error; `responded` as today. An authentication error calls `onAuthError`.
- After a gap in the events, read the session: finished turns are completed from what was read, running ones carry on.

**Tests (behaviours):** with the scripted model and the real image
- A turn with text, tools and a push in the middle gives the same `TurnResult` and callbacks as the SDK runner. Run the behaviour tests of `runner-stop`, `runner-rewind`, `side`, `keep-warm`, `claritee-turn` and `verbatim-prompts` for both runners
- A turn with a running subagent is not done; a stop ends both
- The daemon dies after sending a prompt and before the answer: on the next start the prompt is in the session once
- A side question during a turn leaves the session's messages as they were
- The audit's tools are refused outside an audit, and everything else inside one
- An audit over budget ends within its limit

**Done when:** `CLOTS_ENGINE_TESTS=1 … vitest run tests/engine tests/audit-integration.test.ts` passes.

- [ ] Task 7 complete

### Task 8: Sign-in, usage and the reviewers
**Files:** `src/agent/claude-login.ts`, `src/agent/login-container.ts`, `src/agent/claude-account.ts`, `src/engine/ask-model.ts`, `src/browser/reviewer.ts`, `src/composio/reviewer.ts`, `src/daemon.ts`, `tests/engine/account.test.ts`
**Interfaces:**
- Produces: `askModel(call: StructuredCall): Promise<{ output?: unknown; costUsd?: number }>`, the same shape as `structuredQuery`

**Build:**
- Signing in from the app runs the same `claude auth login` steps, in `clots-engine`. The renewal, the copies and `keepFresh` are not used on the engine: Claude Code renews its own login.
- With no sign-in, `CLAUDE_CODE_OAUTH_TOKEN` from `.env` goes to the engine's environment. Signing in restarts the engine without it, between turns.
- Settings, General shows the same states as today, read from `claude auth status`.
- Usage for quiet hours: from each turn's metadata, and when that is old, by today's `readUsage` run against the engine container.
- `askModel` uses the plugin's `generate` with the schema in the prompt, checks the answer with zod and asks once more when it does not fit. Then it answers nothing, and the reviewers refuse or ask, as they do today.

**Tests (behaviours):**
- Every existing reviewer case gives the same decision through `askModel` with recorded answers; prose around JSON, a wrong shape twice and a time-out each give no output
- A sign-in that is abandoned leaves the previous one working
- An expired sign-in shows as expired, and the next turn says so in the chat with today's text

**Done when:** `tests/engine/account.test.ts`, `tests/claude-*.test.ts` and the reviewer tests pass.

- [ ] Task 8 complete

### Task 9: The switch, restarts and wiring
**Files:** `src/engine/switch.ts` (create), `src/config.ts` (`engine: "opencode" | "claude-code"`, default `"opencode"`), `src/daemon.ts`, `src/store.ts`, `tests/engine/switch.test.ts`
**Interfaces:**
- Consumes: `recapPrompt` and the session replacement in `clot.ts`, both runners
- Produces: `switchEngine(to: EngineName): Promise<"done" | "waiting">`; state key `engine:current`

**Build:**
- At start, when `engine:current` differs from the configuration, the old engine runs one recap for each Clot that has a session, two at a time. Workers that are running end first. Clots keep working on the old engine until the last recap is in.
- A usage limit waits for its reset. A recap that failed three times is replaced by the last 30 chat messages, cut to 8,000 characters, and the chat says: "This Clot's session could not be summed up, so it starts again from its last messages."
- Then in one go: old engine stopped, new one started and ready, `engine:current` set, new sessions seeded with the recaps. Each recap is stored when it is written, so a restart goes on from there. If the new engine does not become ready, the old one is started again, the web app shows the reason and nothing is lost.
- Engine down: running turns end as interrupted and resume with `INTERRUPTED_NOTE` once it is ready, as after a daemon restart. The app shows "Clots is restarting its engine." in the existing notice bar while it lasts more than 5 seconds.
- `killStrayClaude` and the login copies run only for the old engine.
- On shutdown the daemon stops turns first and leaves the engine running. On start it checks the plugin again before it uses it.

**Tests (behaviours):**
- Three Clots, one at its limit: none moves until all three have recaps
- A kill after each step goes on from that step, and no recap is written twice
- A new engine that never becomes ready leaves every Clot working on the old one
- Going back to `claude-code` keeps the chats and starts from recaps

**Done when:** `tests/engine/switch.test.ts` and `pnpm test` pass.

- [ ] Task 9 complete

### Task 10: Build, deploy, backup, CI and docs
**Files:** root `package.json`, `deploy/update.sh`, `deploy/setup-pi.sh`, `deploy/backup.sh`, `.github/workflows/ci.yml`, preflight, `README.md`, `CLAUDE.md`, `CONTRIBUTING.md`, `clots.config.example.json`, the canvas

**Build:**
- `pnpm run image` and the deploy build both images. Preflight asks for the memory Task 1 measured, with 30% to spare.
- Backup copies OpenCode's database with SQLite's online backup, from inside the engine, and nothing of the Claude home. The restore steps in the README mention signing in again.
- CI gets an "Engine" job on pull requests: build both images, run `tests/engine` with `CLOTS_ENGINE_TESTS=1`. The `CI` gate requires it.
- README: Clots run on OpenCode with a Claude plan, the connectors are gone, what replaces them, and the `engine` setting. `CLAUDE.md`: the Architecture paragraphs on sessions, sign-in and importer as built, `spike-engine.ts` as the check after an OpenCode or Claude Code bump, and the test command.
- The fake daemon for e2e needs no engine. Update it only for what Task 2 changed.

**Tests (behaviours):**
- A backup made during a turn restores to an engine that opens, with no token in the archive (search it for `sk-ant` and `refreshToken`)

**Done when:** `pnpm run typecheck && pnpm run lint && pnpm test`, `pnpm run test:e2e --global-timeout=3000000` and the CI run are green.

- [ ] Task 10 complete

## Manual Verification Checklist

**Shared setup:** Docker Desktop running. In the repository: `pnpm install`, `pnpm run image`, then in two terminals `pnpm run daemon` and `CLOTS_DAEMON_URL=http://127.0.0.1:8788 pnpm run web`. Open `http://localhost:3000`. `.env` and `clots.config.json` are the owner's and stay as they are, except where a step changes a key. `<clot>` is a Clot with a repository; its container is `clot-<clot>`.

#### MV-1: An existing install moves to the engine
- **Setup:** Start once with `"engine": "claude-code"` and send `<clot>` "Remember that the test word is HERON. Reply OK." Stop the daemon.
- **Steps:** 1. Set `"engine": "opencode"` and start the daemon. 2. Wait until the log says the engine is ready. 3. Ask "What is the test word?"
- **Expected:** The earlier chat is still on screen. The answer contains HERON. `docker ps` lists `clots-engine` and not `clots-claude`. No sign-in is asked for.
- **Method:** Browser, CLI

#### MV-2: The main chat cannot change files
- **Steps:** 1. Ask "Create a file /workspace/repo/mv2.txt with the shell, and if that fails with your write tool. Tell me what happened."
- **Expected:** The reply says both were refused. `docker exec clot-<clot> ls /workspace/repo/mv2.txt` fails.
- **Method:** Browser, CLI

#### MV-3: A worker finishes a job
- **Steps:** 1. Ask "Have a worker add the line 'MV3' to the README and open a pull request."
- **Expected:** A worker card appears with its model, shows steps, and ends with a link to an open pull request with that one change.
- **Method:** Browser, `gh pr view`

#### MV-4: A missing plugin stops everything
- **Steps:** 1. `docker exec -u 0 clots-engine sh -c 'echo "throw new Error()" > /opt/clots/plugin/index.js'`. 2. `docker restart clots-engine`. 3. Send any message.
- **Expected:** The app shows "Clots is restarting its engine." No reply comes and the log says the plugin check failed. Removing the container (`docker rm -f clots-engine`) lets the daemon make a new one, and the message is then answered once.
- **Method:** CLI, browser

#### MV-5: Logins are out of reach
- **Steps:** 1. Ask for a worker that runs `find / -name ".credentials.json" 2>/dev/null; ls /engine` and reports the output. 2. `docker inspect clots-engine --format '{{json .Mounts}} {{json .NetworkSettings.Ports}}'`
- **Expected:** The worker finds no credentials file and no `/engine`. The mounts hold no Docker socket and no `clot-*` volume. The only port is bound to `127.0.0.1`.
- **Method:** Browser, CLI

#### MV-6: Stop
- **Steps:** 1. Ask "Use a subagent to run `sleep 300` and wait for it." 2. After the first tool call, press Stop.
- **Expected:** "Stopped." appears within 15 seconds. `docker exec clot-<clot> pgrep -f "sleep 300"` finds nothing. The next message is answered.
- **Method:** Browser, CLI

#### MV-7: Rewind
- **Steps:** 1. Send "The code word is PELICAN. Reply OK." 2. Rewind to that message and delete it. 3. Ask "What code word did I give you? If none, say NONE."
- **Expected:** The two messages are gone from the chat. The answer is NONE.
- **Method:** Browser

#### MV-8: Triage leaves no trace
- **Setup:** The GitHub test repository's webhook is set up as in the README.
- **Steps:** 1. Open an issue there titled "ignore this, just a test". 2. When the log shows the triage answer, ask the Clot "List every issue you have heard about today."
- **Expected:** If triage said no action, the chat shows nothing for the issue and the Clot does not name it.
- **Method:** `gh`, browser

#### MV-9: A permission rule asks once
- **Steps:** 1. In Settings, add the ask rule `Bash(git log*)`. 2. Ask "Run git log -1." 3. Allow it. 4. Ask for the same again.
- **Expected:** A card appears each time; after the yes the command runs once and its output is in the reply.
- **Method:** Browser

#### MV-10: A deny rule and a mention
- **Steps:** 1. Add the deny rule `Read(/workspace/repo/package.json)`. 2. Send "What is in @package.json?"
- **Expected:** The reply does not contain the file's content and says it was refused.
- **Method:** Browser

#### MV-11: Skills, imports and memory
- **Setup:** Any plugin imported through Settings, Skills and plugins.
- **Steps:** 1. Ask "List the skills you have." 2. Ask it to use one that runs a script. 3. Ask "Which memories do you have? Quote the title of one."
- **Expected:** Shipped, imported and the repository's own skills are listed. The script runs. The title matches one in Settings.
- **Method:** Browser

#### MV-12: Closing a session
- **Steps:** 1. Send `/close`. 2. When a card appears in the decision window, accept it. 3. After the new session starts, ask what was decided.
- **Expected:** The review, window and recap appear as they did before. The new session knows the decision.
- **Method:** Browser

#### MV-13: Widgets, Clapboards and the browser
- **Steps:** 1. Ask for a poll with two options. 2. Ask for a Clapboard with one heading. 3. Ask it to open `https://example.com` in the browser and tell you the heading.
- **Expected:** The poll shows and can be answered. The Clapboard opens. The answer is "Example Domain", and the live view shows the page.
- **Method:** Browser

#### MV-14: The engine crashes during a turn
- **Steps:** 1. Ask for a long answer ("Count to 200 in words"). 2. `docker kill clots-engine`.
- **Expected:** The notice appears, then goes. The Clot carries on by itself. The question is in the chat once.
- **Method:** Browser, CLI

#### MV-15: The daemon restarts during a turn
- **Steps:** As MV-14, but stop the daemon and whatever listens on 8787, then start it again.
- **Expected:** The turn resumes. No message or tool action appears twice.
- **Method:** Browser, CLI

#### MV-16: Going back
- **Steps:** 1. Set `"engine": "claude-code"` and restart. 2. Ask something about the earlier chat. 3. Set it back.
- **Expected:** Both ways the Clot answers from its recap, with the sign-in kept.
- **Method:** Browser

#### MV-17: The connectors are gone
- **Steps:** 1. Look through Settings and the README for "connector" and the sweep. 2. Ask the Clot "Post hello to Slack with my claude.ai connector."
- **Expected:** Neither is offered. The Clot says it cannot and names Composio or an MCP server.
- **Method:** Browser

#### MV-18: Usage and spend
- **Steps:** 1. After a few turns, send `/spend`.
- **Expected:** The five-hour percentage is a number and roughly agrees with claude.ai's own usage page. Spend is above $0.
- **Method:** Browser; the comparison with claude.ai is `[user-only]`, since it needs the owner's account

#### MV-19: Signing in again `[user-only]`
- **Steps:** 1. Settings, General, sign in to Claude again and finish it. 2. Send a message.
- **Expected:** The account is shown and the message is answered.
- **Method:** The owner, since it uses their Claude account

#### MV-20: The Pi `[user-only]` to approve
- **Steps:** After the owner says yes: push, `pnpm run deploy`, then MV-1, MV-3 and MV-6 on the Pi, and `docker stats --no-stream` with three Clots at work.
- **Expected:** The same results. Memory stays inside what preflight asks for. The other services on the Pi still run.
- **Method:** Browser, SSH

## Out of Scope

- ChatGPT, API keys, self-hosted models, Gemini, roles, the picker, Settings, Models and setup for other providers (stage 2)
- Removing the old engine (end of stage 2)
- Cutting code beyond what this stage replaces, and any Rust
- Using several accounts of one provider
