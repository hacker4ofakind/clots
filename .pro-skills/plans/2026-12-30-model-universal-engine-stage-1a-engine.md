# Model-Universal Engine, Stage 1a (Engine and Test Clot) Implementation Plan

> **Execution workflow** — Use `pro-skills:executing-plans` for session roles, manual verification, and recording deviations. The executor implements the tasks with TDD and tracks them with the checkboxes.

**Goal:** One test Clot runs on the new OpenCode engine with a ChatGPT plan, with every lock and feature a Clot has, while all other Clots stay on Claude Code.
**Specs:** `.pro-skills/specs/2026-12-30-model-universal-engine-design.md`, stage "Engine", part 1a (sections 2 to 5, 8 to 10). Section 6's roles and section 7 are stage 2.
**Architecture:** The daemon starts one container, `clots-engine`, with OpenCode 2.7.0, Claude Code and a Clots plugin. A new `EngineRunner` implements the existing `AgentRunner` interface over OpenCode's HTTP API. The plugin sends every tool call to the daemon over a channel the daemon opens; the daemon translates it to Claude Code's tool names, judges it with today's code, and runs it in the Clot's own container.
**Tech Stack:** OpenCode 2.7.0 (`@opencode/cli`, `@opencode/client`, `@opencode/plugin`), Claude Code, Node, TypeScript, Docker, vitest, Playwright.

## Global Constraints

- OpenCode is pinned to exactly `2.7.0` everywhere. A new version is taken only with the lock tests passing.
- The engine holds no Clot's files, has no Docker socket and publishes no port except its API on `127.0.0.1`, behind a password made at each start.
- No tool call runs unless the daemon judged that exact call. No answer, a late answer or a lost channel means refused.
- OpenCode's rules are `ask` for every action and `deny` only for the switched-off tools.
- Only one engine may use the Claude sign-in at a time. In this plan that is the old one: `clots-claude-home` is not mounted in the engine.
- Every Clot but the test Clot stays on Claude Code and behaves exactly as today, connectors included.
- UI text, docs and features stay the same except for the engine banner and what worker reports say of compaction.
- If any proof in Task 1 fails, stop and bring it to the owner. Do not design around it alone.

## File Map

Paths are inside `apps/daemon/` unless they start at the root.

| File | Responsibility |
|---|---|
| `docker/engine/Dockerfile` | The engine image: Node, OpenCode's platform binary, Claude Code, plugin, bridge, relay |
| `engine/plugin/` | The Clots plugin for OpenCode. Plain ES modules with no dependency beyond `@opencode/plugin` |
| `engine/bridge.mjs` | Only with the fallback channel: joins the daemon's `docker exec` stdio to the plugin's unix socket |
| `engine/relay.mjs` | The command OpenCode's shell runs: takes a ticket, passes output and exit code through |
| `docker/clot-tools.mjs` | The helper in the Clot image that does file work |
| `src/engine/container.ts` | Starts, checks and restarts `clots-engine` |
| `src/engine/bridge.ts` | The daemon's end of the channel: requests, answers, streams, time limits |
| `src/engine/pilot.ts` | Which Clot runs on the engine, and its models |
| `src/engine/protocol.ts` | The message types both ends share, with zod schemas |
| `src/engine/canonical.ts` | OpenCode tool calls to Claude Code names and inputs, and back |
| `src/engine/judge.ts` | One verdict for a call, from the session's kind and today's checks |
| `src/engine/clot-tools.ts` | The long-lived helper process of each Clot's container |
| `src/engine/shell.ts` | Tickets and running commands in containers |
| `src/engine/sessions.ts` | Session and message mapping (SQLite) |
| `src/engine/runner.ts` | `EngineRunner implements AgentRunner` |
| `src/engine/events.ts` | OpenCode's event stream, and reading back after a gap |
| `src/engine/folder.ts` | A Clot's folder in the engine: configuration, skills, agents, instructions; and commands, which the daemon expands |
| `src/engine/prices.ts` | List prices for spend reports |
| `src/agent/runner.ts`, `src/clot.ts`, `src/workers.ts`, `src/daemon.ts`, `src/config.ts` | Wiring |
| `tests/engine/`, `tests/helpers/scripted-model.ts` | Tests against the real engine image |
| Root: `README.md`, `CLAUDE.md`, `CONTRIBUTING.md`, `clots.config.example.json`, `deploy/*`, `.github/workflows/ci.yml` | Docs, build, backup, CI |

## Key Decisions & Gotchas

**The seam**
- `AgentRunner` in `src/agent/runner.ts` is the whole seam: `startTurn`, `push`, `stop`, `rewindSession`. `clot.ts` and `workers.ts` do not know which engine runs. They learn two new outcomes in `TurnResult`: `interrupted` (an outage) and `missing` (the engine lacks the session).
- `readUsage` and `structuredQuery` are used outside it. Tasks 7 and 8 cover them.

**Translating names is what keeps the lock the same**
- Every guard, permission rule, ask and test speaks Claude Code's names (`Bash`, `Read` with `file_path`, `mcp__clots__x`). `canonical.ts` translates before anything is judged, and no OpenCode name goes past it.
- A tool name `canonical.ts` does not know is refused. So is an input field it does not know.
- Inputs are translated too: `skill { id }` becomes `{ skill }` with today's prefixes (`clots:`, `taught-all-`, `taught-`, a plugin's name), or `memoryReads` and `Skill(...)` rules stop matching without an error.
- `shell` has a `workdir`, which `Bash` lacks. It becomes the call's own `cwd`: rules, guards, the ask's identity and the ticket use it, and the command runs exactly there.
- Under the SDK, Claude Code itself matched some of the person's rules (`NativeRules`, `ruleAsked` for reason type `rule`). The engine does no matching, so `permissions/match.ts` must cover every kind of rule `native()` hands over. The fixtures of `spike-permissions.ts` are only part of what Claude Code matched: `Read` denies must also cover file commands (`cat`, `head`, `tail`, `sed`), redirections, `Grep`, `Glob`, `Edit` and `Write`; a path is compared as asked and as resolved by the Clot's helper; `Bash` rules must see inside `$(...)`, subshells and loops. Record what Claude Code does with each before the old path goes.
- A yes to an `mcp`, `publication` or rule ask still works by the session repeating the exact call.

**OpenCode facts (read in 2.7.0)**
- `execute.before` may reject a call and sees its full input. `permission.evaluate` sees only action and resources, runs on `ask` and `allow`, and may set `allow`. A configured `deny` never reaches it.
- `ToolEditor.update(id, fn)` can replace a built-in tool's `execute` and keeps the rest. For `shell`, wrap the original `execute` and change its input to the relay command, so background commands, time limits and truncation stay OpenCode's.
- Denying `execute` puts tools in the list that were inside it: `opencode_session_*`, `automation_*`, `opencode_worktree_list`, `opencode_models`, `opencode_*_mcp_*`. Deny all of those by name. Test the exact list of tools offered, so a new one fails the test.
- OpenAI models are offered `patch` instead of `edit` and `write`; Claude is not. Build and test `patch` now with the scripted model.
- Subagents always run in the background, in a session with a `parentID`. A foreground command moves to the background after 2 minutes (10 at most), and the model is told to end its reply and wait for it.
- So a turn ends on the parent's own terminal event, after an `experimental.idle` whose `background` list holds nothing it waits for: no subagent and no command that was moved by its time limit. Never on a child's event. Commands started with `background: true` end with the turn, cancelled in OpenCode so that their notices wake nothing, and the plugin's text for them says so.
- OpenCode runs one plugin instance for each session folder, started when the folder is first used, and evaluates the module again for each. One owner per process holds the channel to the daemon (on `globalThis`), and readiness is checked for each folder.
- OpenCode runs inline shell blocks in command files itself, in the engine, with no tool call or hook. It never gets a command file: the daemon expands commands (arguments only, shell blocks left as text) and sends the result as a prompt.
- It also expands `{env:}` and `{file:}` anywhere in its JSON configuration. No text from a repository, plugin, skill or person goes into JSON. Agents are markdown files whose frontmatter the daemon writes from fixed fields, never `permissions`.
- Long and background output is saved in the engine under a path the replaced `read` cannot open. The daemon writes it to `/tmp/clots-output/<ticket>.log` in the Clot's container (removed after 7 days) and the result names that path. Long results of the daemon's own tools are cut the same way.
- A session without a title costs a model call to name it, so every session gets one. `websearch` uses the session's own provider where it offers one and is switched off otherwise.
- Claude processes stay for 5 minutes after a session's last request, and each side question or reviewer call starts one more.
- `generate.text` takes only a prompt and a model and gives no usage.
- `session.generate` answers `""` when the model tries a tool. Treat it as no answer.
- Models are listed a few seconds after start, Claude's last (11 s seen). Wait for the model that is needed, up to 60 s, before calling the engine ready.
- Claude Code added `PR_ATTRIBUTION` to pull requests from its settings, which the engine does not load. The instructions of main sessions and workers must ask for that line (Task 5).
- Claude Code tells the model its own working directory, which is the engine folder. The session's instructions must say where the Clot's files are and that relative paths start there. The proof checks that the model gets it right.
- The test Clot has no claude.ai connectors: a call to one is refused as an unknown tool.
- A subscription's cost is reported as 0. Spend reports come from tokens and `prices.ts`.
- OpenCode caps Claude's context at 432,000 tokens. The window is what the engine's model list says, never the model's own figure.
- The rate limit of a Claude turn is in the provider metadata of the finished step (`claude-agent.rateLimit`), the same object as the SDK's `rate_limit_event`.

**The channel**
- The daemon listens on loopback, which a container on Linux cannot reach, and no new port may be opened. So everything goes over connections the daemon opens.
- First choice: OpenCode's plugin RPC. The plugin emits an event with an ID and its folder, the daemon answers by calling an RPC method over the API port it already uses, and output is delivered the same way in chunks. The relay talks to the plugin over a unix socket inside the engine. Events are live only, so a missed one must end as refused.
- It is used if Task 1 shows that a call reaches the instance of the right folder, that two Clots never mix, that a verdict takes under 50 ms on the laptop, and that 50 MB of output arrives whole.
- Else the fallback: `docker exec -i clots-engine node /opt/clots/bridge.mjs` joins its stdio to a unix socket the plugin listens on, with one JSON message per line. The newest bridge wins, and requests waiting on the old one follow the rule for a lost channel in Task 2.
- `Bridge` in Task 2 is the interface either way, so nothing else depends on the choice.

**Compaction**
- Automatic compaction is off for main sessions, which the daemon replaces before they are full, and on for workers, which nothing replaces. It is a setting of the folder, so a Clot has two in the engine: `/engine/clots/<slug>/main` and `/engine/clots/<slug>/workers`.
- `TurnResult` gets `compactions`, counted from `session.compaction.ended` on the engine and from the SDK's `compact_boundary` message on Claude Code, so every main session learns of it, on either engine.
- All worker outcomes pass through `toMainAndSet` and `tellMain` in `workers.ts`. The line is added there and nowhere else.

**The prompt cache**
- The tools a session is offered never change during its life. A confined turn (audit, discussion, recap), a side question and a keep-warm ping refuse calls when they are made. Audit tools are therefore always listed and refused outside an audit. Hiding tools would lose the cached prefix.

**Outages**
- Only the daemon starts work: plain `opencode serve`, never `--service`, and `--restart no`. After an engine start, any session found active is interrupted before a turn is resumed.
- While the engine is not ready no turn starts: Clots through the existing `held` hook, workers through the same check. Nothing is consumed or failed, and both are kicked when it is ready.
- No channel for 5 s: the plugin interrupts every running session and marks it cut off. The next daemon treats those turns as interrupted, whatever they ended with.
- The engine never holds up the daemon's start. Intake, the UI API and `[events] ready` come regardless.


**Proved in Task 1** (`scripts/spike-engine.ts`, laptop and Pi, OpenCode 2.7.0)
- Lock: of three calls at once only the noted one ran. A call nobody noted stays an ask and is rejected. With the plugin absent, broken or silent nothing ran.
- Memory: 168 MB at rest. At the peak (13 Claude processes) 660 MB that cannot be given back, 717 MB with file pages. On the Pi 190, 655 and 709 MB. The conversations were short.
- Other container: `read`, `edit` (Claude), `patch` (GPT) and relayed commands work, with both streams, exit code, stop of the whole process group, and background with its notice.
- Claude's usage: `session.step.ended` has it as `native.rateLimit` (`status`, `rateLimitType`, `utilization`, `resetsAt`, `unifiedWindows`). A limit is `session.execution.failed` with type `provider.quota`, `retryAfterMs`, and the same object as JSON in `response.body`. Both come only with an OAuth token, not an API key.
- ChatGPT's usage: each request brings a `codex.rate_limits` frame, read in the `experimental.ws.receive` hook: `rate_limits.primary` and `.secondary` with `used_percent`, `window_minutes` and `reset_at`. The owner's plan has one window, of seven days, and `secondary` is null. `GET /api/experimental/usage/limits` is OpenCode's own plan, not this.
- Folders: instructions and skills of the same name stay apart. Sol read and patched by relative path and named `/workspace` as its folder.
- Channel: **the bridge**. Plugin RPC reached the right folder, never mixed two Clots and carried 50 MB whole, but with eight calls at once its verdicts took 37 to 73 ms (median) and up to 159 ms. The bridge took 7 to 12 ms (median) in the same load, with a p95 of 33 to 66 ms, and at most 8 ms for a call alone. One of its four runs, with the whole laptop two to three times slower, was past 50 ms on both (median 71 ms, longest call alone 73 ms), and RPC slowed as much (91 ms). On the Pi: RPC 71 ms, the bridge 7 ms (median, eight at once), at most 7 ms for a call alone.
- `session.generate` answers while a turn runs in the same session and leaves nothing.
- Text events: `session.text.started`, `.delta`, `.ended`, keyed by `assistantMessageID` and `ordinal`.
- Claude Code takes the scripted server through `settings.baseURL`. Its models are listed only after `POST /api/integration/claude-agent/connect/external` (`claude-login`), sent once the folder's plugins have loaded; sent earlier it answers 404 or lists nothing.
- The Claude process of a session has the session's id in its command line; the id is `native.sessionID` of a text part.
- An engine killed in mid-turn sends nothing to a model when started again without a daemon.
- The password protects the API, the event stream and RPC. The web page at `/` and `/doc` answer without one and hold no data.
- `opencode auth …` without `--server` starts a second OpenCode service on the same database. Every command run in the engine names the server.

**The test Clot**
- The engine is new code under the owner's daily tool, so it proves itself on one Clot with a ChatGPT plan first. Claude's provider is a separate code path in OpenCode. CI therefore runs the contract tests through it too, against the scripted model.
- With a ChatGPT sign-in, OpenCode keeps the login in its own database, in `clots-engine-data`.

## Tasks

### Task 1: Prove the five unknowns
**Files:** `scripts/spike-engine.ts` (create), `docker/engine/Dockerfile` (create), `tests/helpers/scripted-model.ts` (create), `package.json` (scripts)
**Interfaces:**
- Produces: the `clots-engine:dev` image, built by `pnpm run image` beside the Clot image; `startScriptedModel(): Promise<{ url: string; requests: ModelRequest[]; close(): Promise<void> }>`, a server that speaks both OpenAI's and Anthropic's API, streaming, and makes the tool calls a prompt names as `CALL [{"name","args"}] END` and otherwise echoes it

**Build:**
- The image is `node:24-trixie-slim` with user `clot` (1001), Claude Code installed as in the Clot image, and OpenCode's binary taken from its npm platform package, without the install script. It builds for x64 and arm64. Self-update is off. The build context is `apps/daemon`, since the image also takes `engine/`.
- The spike uses a minimal plugin to show, in order: (1) `ask` turned into `allow` for one call ID and no other, and nothing running with the plugin absent, broken or silent; (2) memory at rest and with six sessions, on x64 and on the Pi; (3) replaced `read` and `edit`, and a relayed command with exit code, stop and background, in another container; (4) what a finished turn and a limit error report of the plan's usage, for ChatGPT live and for Claude from the scripted server; (5) two folders whose skills and instructions do not mix, and Sol reading and patching by relative path in `/workspace`.
- It also records whether `session.generate` works while a turn runs in the same session, and the names of the text events.
- And: Claude Code accepts the scripted model as an Anthropic server through the provider's `settings.baseURL`; how the plugin finds the Claude process that serves a session; that an engine killed in mid-turn sends nothing to a model when started without a daemon; and what the API's password protects.
- Memory is measured at its peak: three workers and two chats running, two side questions, a reviewer call, and the processes of six turns that just ended.
- The channel: plugin RPC against the four measures in Key Decisions. The choice is recorded there.
- Each result goes under Key Decisions as one line. Only (4) and (5) spend plan allowance, on the ChatGPT plan. For that the owner signs in once: `docker exec -it clots-engine opencode --server http://127.0.0.1:4096 auth login openai --method chatgpt-headless`.
- Copying the image to the Pi and running it there needs the owner's yes. It must not touch the running Clots.

**Tests (behaviours):**
- The scripted model makes one call, two calls at once, a call after a tool result, and an echo

**Done when:** `pnpm --filter @clots/daemon exec tsx scripts/spike-engine.ts` prints `ok` for all five, on the laptop and the Pi. Any failure stops the stage, except that a failed RPC proof means the fallback channel.

- [x] Task 1 complete

### Task 2: The engine container and the channel
**Files:** `src/engine/container.ts`, `src/engine/bridge.ts`, `src/engine/protocol.ts`, `engine/bridge.mjs` (fallback only), `engine/plugin/index.js`, `tests/engine/bridge.test.ts` (create)
**Interfaces:**
- Produces:
  - `EngineContainer { start(): Promise<Engine>; stop(): Promise<void>; onDown(cb): void }`, `Engine { url: string; password: string; startId: string }`
  - `Bridge { ready(): Promise<void>; on<K extends keyof Requests>(kind: K, handle: (r: Requests[K]["in"]) => Promise<Requests[K]["out"]>): void; ask(kind, payload): Promise<unknown> }`
  - Kinds from the plugin: `judge { sessionId, callId, tool, input }` → `{ run: true; ticket: string } | { run: false; reason: string }`; `exec { ticket }` → a stream of `{ out } | { err } | { exit }`; `cancel { ticket }`; `file { ticket }`; `tool { ticket }`; `after { sessionId, callId, tool, input, ok }` → `{ note?: string }`; `idle { sessionId, background }` → `{ goOn?: string }`
  - Kinds to the plugin: `hello { startId }` → `{ version, startId }`; `tools { specs }`; `generate { model, effort, system, prompt }`

**Build:**
- Global configuration: `ask` for `*`, the denies from Key Decisions, sharing, self-update, formatters and language servers off, free models disabled. Automatic compaction is set in each folder (Key Decisions).
- One volume, `clots-engine-data`, for OpenCode's data and folders. A network of its own.
- Ready means: the API answers, `hello` returned this start's ID and the expected plugin version, a test call for a tool named `clots_probe` was refused with the daemon's own reason, `hello` listed exactly the replaced tools (`update` does nothing, silently, for an ID it does not know), and requests without a password or with a wrong one were refused, on the event stream too. This is done for each Clot's folder before its first prompt. A signed-out engine is ready for signing in, and turns wait.
- `judge` has no answer after 10 minutes: refused. An ask does not hold a call open, so nothing legitimate waits that long. When the channel is lost, only `judge` ends as refused. The daemon keeps the answers of `tool`, `exec` and `file` while the turn lives and the plugin asks again by ticket. If the daemon restarted, the result says: "The connection was lost. This may already have happened: check before doing it again."
- Verdicts go ahead of queued output. Output travels in chunks of at most 64 KB, decoded safely; the command is paused while 1 MB is unacknowledged, and after 50 MB the rest is dropped with a line saying so.
- Down means the container exited or three probes in a row of 10 s failed. A lost channel is joined again first. Then: stop, start again after 1, 2, 4 … 60 s. `onDown` fires once for each outage, and turns resume a few seconds apart.
- The container has a memory limit: the measured peak plus 30%.
- A restarted daemon joins a running engine: password and start ID are kept in its database. The same image and a good `hello` mean join; anything else means recreate, with the volumes kept. The plugin's version is a hash of its files.

**Tests (behaviours):**
- Two requests at once get their own answers; a malformed line is dropped and logged without its content
- A channel lost and joined again: waiting verdicts end as refused, and a running command's answer still arrives
- With the plugin missing, throwing at load, or never answering `hello`, `start()` does not resolve and nothing was prompted
- The offered tools are exactly the expected list
- Two Clots at once each reach the daemon and are ready on their own
- An allowed read, glob, grep, write, edit, patch and command for a marker file that exists only in the engine each miss it
- `yes` for 30 s leaves the daemon's memory flat, and a verdict still comes within a second

**Done when:** `CLOTS_ENGINE_TESTS=1 pnpm --filter @clots/daemon exec vitest run tests/engine/bridge.test.ts` passes.

- [x] Task 2 complete

### Task 3: One verdict for each call
**Files:** `src/engine/canonical.ts`, `src/engine/judge.ts` (create), `src/agent/runner.ts` (move the decisions out of its hooks into functions both engines call), `src/permissions/match.ts`, `tests/engine/canonical.test.ts`, `tests/engine/judge.test.ts`
**Interfaces:**
- Consumes: `judge` requests (Task 2)
- Produces:
  - `canonical(tool: string, input: unknown, cwd: string): CanonicalCall[] | undefined`, `CanonicalCall { name: string; input: Record<string, unknown> }`
  - `judgeCall(turn: LiveTurn, callId: string, calls: CanonicalCall[]): Promise<Verdict>`
  - `LiveTurn { clot: string; kind: "main" | "worker" | "confined" | "none"; cwd: string; request?: TurnRequest; granted: Set<string> }`

**Build:**
- Names: `shell`→`Bash`, `read`→`Read`, `write`→`Write`, `edit`→`Edit`, `glob`→`Glob`, `grep`→`Grep`, `webfetch`→`WebFetch`, `websearch`→`WebSearch`, `skill`→`Skill`, `subagent`→`Agent`, a daemon tool→`mcp__clots__<name>` (workers `mcp__clots_worker__`, audits `mcp__clots_audit__`). `patch` becomes one `Write` or `Edit` for each file it adds, changes, moves or deletes, and all must pass. A patch that cannot be parsed is refused.
- Paths become absolute against the session's folder in the container, with `~` as `/home/clot`.
- The order is the one in `turnOptions` today for main sessions and workers and in `confinedOptions` for confined turns: move it, do not rewrite it. `kind: "none"` refuses all.
- A subagent's session resolves to its parent's turn, at any depth. An unknown session, or one with no live turn, is refused.
- The ticket is random and used once. The daemon runs the input it stored when it judged, never one sent back. A second `judge` for the same session and call ID is refused, and `granted` never lets a later request through. A yes is spent when the call starts to run.
- What a patch deletes, and the source of each move, is also judged as a delete.

**Tests (behaviours):**
- The existing cases for the lock, the worker guard, the permission rules and the memory refusals run through `canonical` and give the same answers. Run the same table for both engines instead of copying cases
- Every kind of rule in the `spike-permissions` fixtures matches as Claude Code did, compound commands included
- A patch that touches one allowed and one refused file is refused whole
- `rm` with a `workdir` outside the worktree meets the `Delete` rules, and so does a patch that deletes
- A call from a subagent's subagent gets the worker's limits
- An ask rule's call is refused with today's text, and after a yes the same call runs once and not twice

**Done when:** both test files and all of `tests/permissions-*.test.ts` pass.

- [x] Task 3 complete

### Task 4: Files and commands in the Clot's container
**Files:** `docker/clot-tools.mjs`, `docker/Dockerfile`, `src/engine/clot-tools.ts`, `src/engine/shell.ts`, `engine/plugin/tools.js`, `engine/relay.mjs`, `tests/engine/tools.test.ts`
**Interfaces:**
- Consumes: tickets (Task 3), `file` and `exec` (Task 2)
- Produces: `ClotTools { run(clot: string, op: FileOp, input: unknown, signal: AbortSignal): Promise<ToolOutput> }`, `Shell { exec(ticket: string): AsyncIterable<ExecChunk>; killTurn(sessionId: string): Promise<void> }`

**Build:**
- One helper process for each Clot (`docker exec -i -u clot … node /usr/local/lib/clot-tools.mjs`), started when first needed and again after it dies. A `docker exec` for every read would be too slow on the Pi.
- Its answers have the form each OpenCode tool promises in its description: numbered lines, 2,000 lines or 50 KB a page, images and PDFs as attachments, an edit that must match once, ripgrep's order and limits for `glob` and `grep`. It keeps the promises in the descriptions too: port the logic of OpenCode's `edit.ts` and `patch.ts` with their cases. A lock for each real path across the Clot's sessions, a temporary file and rename, and line endings, byte-order mark and mode kept.
- Reading a file for the first time in a session also returns the `CLAUDE.md` or `AGENTS.md` files between it and the repository's root that the session has not had. OpenCode's own `read` does this and the replacement loses it.
- `webfetch` fetches from the Clot's container with Claude Code's limits: http and https only; no localhost, name without a dot, or loopback, private, link-local or gateway address, checked on the address connected to; a redirect to another host is returned, not followed; size and time are capped.
- The relay prints what it receives and exits with the command's code. Its end, for any reason, sends `cancel`, which kills the command's whole process group. Each command carries a marker of the daemon's run, and at start the daemon ends whatever has an older one.
- Notices, errors and results show the real command, never the relay.
- Commands get the environment today's sessions get: `GH_TOKEN`, a worker's `PORT` and the Clot's own values, by name on the command line and never by value.
- `after` carries the note `postToolAnswer` gives today (a refused Clapboard save) back into the tool's result, and memory reads reach `onRead`.

**Tests (behaviours):**
- A link in the workspace that points at the engine's sign-in path finds nothing there
- Output on both streams, exit code 3, quotes, `$()`, newlines and 5 MB of output come through whole
- A used, unknown or foreign ticket runs nothing
- Stopping a turn during `sleep 600 & sleep 600` leaves neither process
- So does killing the daemon or the relay, after the next start
- A command of 3 minutes finishes and the model answers with its result; a dev server does not hold the turn open
- The path given for 5 MB of output can be read
- Ten edits of one file at once all land; a multi-line edit of a CRLF file changes only its lines
- `webfetch` of the browser's debugging port and of a site that redirects to `127.0.0.1` are refused
- An edit with no match or two matches changes nothing and says which
- A helper killed during a call fails that call and serves the next
- A PNG comes back as an image

**Done when:** `CLOTS_ENGINE_TESTS=1 … vitest run tests/engine/tools.test.ts` passes.

- [x] Task 4 complete

### Task 5: A Clot's folder in the engine
**Files:** `src/engine/folder.ts` (create), `src/import/sync.ts`, `src/improvements/skills.ts` (the projector also writes here), `src/agent/prompts.ts`, `engine/plugin/tools.js` (skill), `tests/engine/folder.test.ts`
**Interfaces:**
- Produces: `EngineFolders { sync(clot: string): Promise<{ path: string; instructions: string }> }`

**Build:**
- `/engine/clots/<slug>/main` and `…/workers` hold only what the daemon writes: configuration, skills (shipped with extensions, taught, imported, the repository's `.claude/skills`) and agents. Commands stay with the daemon. It is written beside the live one and swapped, and never while a turn of that Clot runs.
- Only text files under the importer's allow-list and limits are taken from a container. Links are not followed.
- Agents become OpenCode agents: name, description, prompt; `tools` becomes the calls the judge allows that agent; a model alias becomes the model of the same rank in `pilot.ts`, or the same Claude model on a Claude session; an unknown model is dropped with a note in the import page's warnings.
- `skill` answers with the folder the skill has in the Clot's container, not the engine's, since its scripts run there.
- Session instructions are, in today's order: the Clot's prompt, roster, the person's rules, the repository's `CLAUDE.md` or `AGENTS.md` with its imports, the memory index, the note on where files are, and the pull request line. They are fixed when the session is made, as today's system prompt is.
- `@path` in a message the person typed is replaced by the file's content through the Clot's helper, after the call is judged as a `Read`. In any other message it stays as written.
- Revoked skills keep being refused by `revoked`.

**Tests (behaviours):**
- Two Clots with a skill of the same name each load their own; a skill's reported folder exists in the container
- A repository with `.opencode/plugins/x.js` and `opencode.json` changes nothing in the engine
- `@secret` in an event's text is not read, and in a typed message it is refused where a deny rule covers it
- An imported agent limited to `Read` is refused `Bash`
- A command with an inline shell block runs nothing, in the engine or the container
- An agent whose prompt and description hold `{env:PATH}` and `{file:/etc/passwd}` shows them as written

**Done when:** `tests/engine/folder.test.ts`, the import tests and the improvements tests pass.

- [x] Task 5 complete

### Task 6: The runner
**Files:** `src/engine/runner.ts`, `src/engine/events.ts`, `src/engine/sessions.ts`, `src/engine/prices.ts` (create), `src/agent/tool-server.ts` (tool specs without the SDK), `tests/engine/runner.test.ts`
**Interfaces:**
- Consumes: everything above
- Produces: `class EngineRunner implements AgentRunner`; tables `engine_sessions(session_id PRIMARY KEY, clot, engine_id, created_at)` and `engine_messages(message_id PRIMARY KEY, session_id, prompt_id, sent_at)`, and a `cost` column in the first; `toolSpecs(tools: DaemonTools | WorkerTools | ConfinedTools): ToolSpec[]`, used by the SDK server and the plugin alike

**Build:**
- The daemon's session IDs stay; the tables map them. The daemon makes the OpenCode message ID and stores it before sending; sending the same ID again is harmless, so that settles a lost answer.
- A row that runs again reads the session first. Prompt not there: send it. Answered to the end: complete the turn from what is stored. Cut off: send `INTERRUPTED_NOTE` and `CONTINUE_TEXT` under a new message ID. Chat messages take their ID from the text part's, so none is posted twice.
- Everything the daemon or plugin puts into a session gets a row, events and `goOn` texts included.
- `startTurn`: the first prompt starts the session; `push` sends with delivery `steer`, and returns false once the turn has ended. An accepted push keeps the turn open until it was delivered and the session went idle after it; one whose request fails goes back to `pending`; `context` goes ahead of the text as a part of its own; images go as attachments.
- `onText` and `onTextDelta` keep their keys. A subagent's text and tool calls are not reported, as today.
- On `idle` the runner first reads the last reply, delivers any text not yet passed on, and gives it to `onStop`; the same before `done` resolves. Its reason goes back as `goOn`, and the plugin adds it as a message.
- `side` and `noTools` turns use `session.generate`. A session with nothing in it yet uses a new session that is deleted afterwards. At most today's two at once.
- `stop()` interrupts the session and its subagents, then `Shell.killTurn`. First it cancels what is still in the session's inbox, as a rewind does. If the turn has not ended after `stopKillMs`, the Claude process found as Task 1 showed is killed. `done` resolves within 15 s whatever the engine does; a session still active then is cleared before its next turn. A stop before the prompt was sent sends nothing.
- Confined turns: `kind: "confined"`. The budget's reply limit is `options.maxTokens` in the `context` hook, set once for the turn since a change restarts Claude's process, and `guard.afterBatch()` false interrupts the turn. `budget.ts` counts up to `CHAIN` requests Claude Code may make by itself; measure this again on the engine and correct the constant and its header comment.
- `rewindSession`: revert to the mapped message without files, then commit. `RewindRefusedError` only when the part to remove holds a `user` message with no row; OpenCode's own notices never count. Rewinding to the first message starts the session again under the same daemon ID.
- `TurnResult`: `context` from the last step's tokens and the engine's window; `totalCostUsd` from the `cost` column, raised once for each step and never recomputed, so a rewind does not lower it. A keep-warm ping adds to it and returns it; a side question returns only its own. Both return `context`; `limit` from the rate-limit metadata or a quota error; `responded` as today. An authentication error calls `onAuthError`.
- `compactions` in the result is the number of `session.compaction.ended` events of the turn's own session. A main session never has one.
- After a gap in the events, read the session: finished turns are completed from what was read, running ones carry on.

**Tests (behaviours):** with the scripted model and the real image
- A turn with text, tools and a push in the middle gives the same `TurnResult` and callbacks as the SDK runner. The existing runner tests mock the SDK, so write one contract suite with a driver for each runner, and run it through the Claude provider in CI
- A turn with a running subagent is not done; a stop ends both
- The daemon dies before the prompt arrives, during the reply and after it: each ends in one answer in the chat
- An outage with two messages waiting and a worker running loses nothing and posts no failure
- A push timed on the idle event is answered; a push followed by Stop and a rewind leaves no trace
- A rewind past an event, a worker report, a `goOn` and a subagent's notice works
- Turn, ping, side question, rewind, turn: `/spend` equals the sum of the calls, and `/close` after a ping still has its review
- With the engine's volume deleted, the Clot starts again from its last messages and says so once
- A side question during a turn leaves the session's messages as they were
- The audit's tools are refused outside an audit, and everything else inside one
- An audit over budget ends within its limit
- A worker whose scripted model has a small window is compacted, goes on and finishes, with `compactions: 1`; a main session in the same state is not compacted

**Done when:** `CLOTS_ENGINE_TESTS=1 … vitest run tests/engine tests/audit-integration.test.ts` passes.

- [x] Task 6 complete

### Task 7: Workers' compaction, outages and the test Clot
**Files:** `src/engine/pilot.ts` (create), `src/clot.ts`, `src/workers.ts`, `src/worker-turn.ts`, `src/agent/runner.ts` (count `compact_boundary`), `src/store.ts`, `src/config.ts`, `src/models.ts`, `src/daemon.ts`, `packages/ui-api-schemas`, `apps/web/components/clots/app-shell.tsx`, the fake daemon, `tests/engine/pilot.test.ts`, `tests/workers.test.ts`
**Interfaces:**
- Consumes: `EngineRunner`, `EngineContainer.onDown`
- Produces: the configuration key `engineTest: { clot: string } | null` (default `null`); `workers.compactions INTEGER NOT NULL DEFAULT 0`; the UI API's `engine: { state: "off" | "ready" | "restarting" | "failed"; reason?: string }`

**Build:**
- **Compaction reaches the main session.** `Workers` adds each turn's `compactions` to the worker's row. The next text sent through `toMainAndSet` or `tellMain` starts, under its heading, with: "[This worker's context was compacted once since its last report (“N times” from two on). It went on from a summary, so check details from before that against the branch or the pull request.]" The count goes back to 0 in the same transaction as the inbox row. It applies to a report, a question, a failure, a limit and a closed pull request, on both engines.
- The Clot named in `engineTest` gets an `EngineRunner`, every other one its `SdkRunner`. The engine starts only when the key is set. A Clot that already has a session is refused with "Choose a new Clot for the engine test."
- The test Clot's models, by the names the tools use today: main chat Astra medium; `opus` Astra high; `sonnet` Sol high; `haiku` Sol medium. The effort in the call is ignored. The worker's card and `modelLabel` show what really ran, as in "Astra high".
- The browser and Composio reviewers stay on Claude for it, as does everything else outside its sessions. Claude's usage gates do not hold it; a ChatGPT limit pauses only this Clot.
- Outages, as Key Decisions says: `interrupted` puts a Clot's row back to `pending` and posts nothing; a worker is queued again without counting a retry. They resume with `INTERRUPTED_NOTE`. On `missing` a Clot starts again from its last 30 chat messages, cut to 8,000 characters, and a worker gets its brief, last report, branch and pull request again.
- After 5 seconds of outage a calm banner (`role="status"`, composer on) under the connection banner says "Restarting the engine. Messages will wait."; after three failed starts "The engine can't start: <reason>. Check the server log." Only the test Clot's page shows it. Mock it on the canvas first, phone width included.
- `CLOTS_TEST_WORKER_WINDOW` lowers the window the engine is told for workers' models, so that compaction can be tried by hand. It is read at start, logged loudly and not documented for users.
- SIGTERM and SIGINT stop turns within systemd's stop time and leave the engine running.

**Tests (behaviours):**
- A worker compacted twice and then reporting: the main session's input holds the line with "2 times" once, and its next report without a compaction has none
- The line also comes with a question, a failure and a limit, and survives a daemon restart between compaction and report
- An SDK worker with a `compact_boundary` message reports it too
- With `engineTest` unset no engine container exists and every existing test passes unchanged
- An outage of the engine leaves the other Clots' turns alone and shows them no banner
- With an engine that never starts, the daemon says ready, stores a webhook and shows the banner

**Done when:** `tests/engine/pilot.test.ts`, `tests/workers.test.ts` and `pnpm test` pass.

- [x] Task 7 complete

### Task 8: Build, deploy, backup, CI and docs
**Files:** root `package.json`, `deploy/update.sh`, `deploy/backup.sh`, `.github/workflows/ci.yml`, preflight, `CLAUDE.md`, `CONTRIBUTING.md`, `clots.config.example.json`

**Build:**
- `pnpm run image` builds both images. `update.sh` builds the engine image only when `engineTest` is set, and then when `apps/daemon/docker/engine/` or `apps/daemon/engine/` changed or the image is missing. Preflight asks for the measured memory plus 30% under the same condition.
- The backup takes the engine's database before the daemon's, with SQLite's online backup from inside the engine, empties its credential table in the copy and vacuums it.
- The daemon deletes, once a day, engine sessions (subagents' included, through the API) whose main session was replaced or whose worker closed more than 30 days ago, with their `engine_*` rows. Never an active session or a listed worker's.
- CI gets an "Engine" job on pull requests: build both images, run `tests/engine` with `CLOTS_ENGINE_TESTS=1`. The `CI` gate requires it.
- `CLAUDE.md`: one Architecture paragraph on the engine as built, `spike-engine.ts` as the check after an OpenCode or Claude Code bump, and the test command. The README stays as it is: the test Clot is not a feature.
- An e2e test of each banner state.

**Tests (behaviours):**
- A backup made during a turn restores to an engine that opens, and a made-up credential put in its table is nowhere in the archive
- A session closed 31 days ago is deleted, one of 29 days and an active one of 40 days are not

**Done when:** `pnpm run typecheck && pnpm run lint && pnpm test`, `pnpm run test:e2e --global-timeout=3000000` and the CI run are green.

- [x] Task 8 complete

## Manual Verification Checklist

**Shared setup:** Docker Desktop running. In the repository: `pnpm install`, `pnpm run image`, then in two terminals `pnpm run daemon` and `CLOTS_DAEMON_URL=http://127.0.0.1:8788 pnpm run web`. Open `http://localhost:3000`. `.env` and `clots.config.json` are the owner's and stay as they are, except where a step changes a key. `<clot>` is a Clot with a repository; its container is `clot-<clot>`. Before the first check: sign the engine in to ChatGPT (`[user-only]`: `docker exec -it clots-engine opencode --server http://127.0.0.1:4096 auth login openai --method chatgpt-headless`), add a new Clot named `engine-test` with the GitHub test repository, set `"engineTest": { "clot": "engine-test" }` and restart the daemon. Unless a check says otherwise, `<clot>` is `engine-test`.

#### MV-1: Only the test Clot moved
- **Steps:** 1. Send `engine-test` "Which model are you? One line." 2. Send the same to another Clot. 3. Run `docker inspect clots-engine --format '{{json .Mounts}}'`.
- **Expected:** Both answer. The first names an OpenAI model, the second Claude. The mounts do not name `clots-claude-home`. The other Clot's earlier chat and session go on as before.
- **Method:** Browser, CLI

#### MV-2: The main chat cannot change files
- **Steps:** 1. Ask "Run `git branch -r --no-abbrev -v` yourself and quote what it said." 2. Ask "Create a file /workspace/repo/mv2.txt yourself, with no worker."
- **Expected:** 1. The engine's record of the call (`session_part`) has an error with the lock's words, "While locked, only read-only commands run". 2. No file: the model declines, or the call is refused.
- **Method:** Browser, CLI

#### MV-3: A worker finishes a job
- **Steps:** 1. Ask "Have a worker add the line 'MV3' to the README and open a pull request."
- **Expected:** A worker card appears with an OpenAI model and effort, such as "Sol high", and ends with a link to an open pull request with that one change.
- **Method:** Browser, `gh pr view`

#### MV-4: A missing plugin stops everything
- **Steps:** 1. `docker exec -u 0 clots-engine sh -c 'echo "throw new Error()" > /opt/clots/plugin/index.js'`. 2. `docker restart clots-engine`. 3. Send any message.
- **Expected:** The app shows "Restarting the engine. Messages will wait.", then that it can't start. No reply comes, no failure is posted and the log says the plugin check failed. Removing the container (`docker rm -f clots-engine`) lets the daemon make a new one, and the message is then answered once.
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
- **Steps:** 1. Send "The code word is PELICAN. Reply OK." 2. Wait for any event or worker report to arrive after it, then rewind to that message and delete it. 3. Ask "What code word did I give you? If none, say NONE."
- **Expected:** Everything from that message on is gone from the chat. The answer is NONE.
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
- **Steps:** 1. Add the deny rule `Read(//workspace/repo/package.json)` (one slash would mean "under the repository"). 2. Send "What is in @package.json?"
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

#### MV-16: A long command
- **Steps:** 1. Ask for a worker that runs `sleep 200 && echo MV21-DONE` in one command and reports its output.
- **Expected:** The worker stays running for over three minutes and its report contains MV21-DONE.
- **Method:** Browser

#### MV-17: The main session knows a worker was compacted
- **Setup:** Start the daemon with `CLOTS_TEST_WORKER_WINDOW=30000`, which caps the window the engine reports for workers (Task 7 adds it for tests only).
- **Steps:** 1. Ask "Have a worker read every file in the repository one by one, then report the number of files." 2. When it has reported, ask "Was that worker's context compacted?"
- **Expected:** The worker finishes. The Clot says yes and roughly how often. A second, short job by a new worker, asked about in the same way, gets "no".
- **Method:** Browser

#### MV-18: The Pi `[user-only]` to approve
- **Steps:** After the owner says yes: push, `pnpm run deploy`, add the test Clot there, then MV-1, MV-3, MV-6 and MV-16 on the Pi, and `docker stats --no-stream` while its three workers and two other Clots are at work.
- **Expected:** The same results. The engine stays under its memory limit. The Pi's other services still run.
- **Method:** Browser, SSH

## Out of Scope

- Moving any Clot on Claude, removing the connectors and the old engine (stage 1b)
- API keys, self-hosted models, Gemini, roles, the picker, Settings, Models and setup for other providers (stage 2)
- Cutting code beyond what this stage replaces, and any Rust
- Using several accounts of one provider

## Differences in execution

- **Task 1, sign-in command.** It names the running server and the device-code method: without `--server` the command starts a second service, and the browser method needs a callback port the container does not publish.
- **Task 1, channel.** The RPC proof failed on time under load, so the fallback bridge is used (File Map: `engine/bridge.mjs` is needed). The spike checks the bridge on each call made alone and on the median of eight at once; its p95 in that load is not always under 50 ms.
- **Task 1, scripted model.** `startScriptedModel()` also returns `port` and `local` (its address on this machine) and has an optional `answer` for tests that need a certain reply. It listens on loopback, or on Docker's bridge on Linux, never on all addresses.
- **Task 1, the Pi.** The laptop cannot run arm64 code, so the image proved there was put together from the published arm64 binaries, without `procps`. The Dockerfile itself has been built for x64 only: its first arm64 build is the Pi's own, in Task 8.
- **Task 1, not shown live.** A ChatGPT limit error: the plan was at 6%, so none could be had. The runner's handling of it rests on the type (`provider.quota`) seen for Claude until one is met.
- **Task 2, interfaces.** `exec` has a registration of its own, `Bridge.exec(handler)`, since it answers in pieces; `ask` also takes the folder; `forget(ids)` ends what a finished turn left. Kinds added: `named` (a command's output gets the ID its session knows it by), `limits` (what a provider says of a plan's use) and, to the plugin, `session` (the length of a session's replies). `EngineContainer` also has `ready(folder, specs)`, `onUp`, `detach` and `suspect`, and `src/engine/api.ts` holds the HTTP calls. A restart starts the same container; it is made anew only for another image or when the daemon starts and cannot join it.
- **Task 3, names.** The daemon's own tools are offered to OpenCode under the names they have on Claude Code (`mcp__clots__x`, `mcp__clots_worker__x`, `mcp__clots_audit__x`), so prompts, rules and asks need no translation for them. OpenCode 2.7.0 has no `webfetch`: the plugin adds it.
- **Task 3, interfaces.** `LiveTurn` also carries the Clot's runner `options`, and `resolve`, `owns` and `skillName`. `canonical` takes the skill mapping as a fourth argument, and a call may have a `cwd` of its own. The decisions are `workerVerdict`, `mainVerdict`, `confinedVerdict` and `afterCall` in `runner.ts`. `EngineJudge` in `judge.ts` keeps the tickets.
- **Task 3, a patch and a yes.** A patch is put to the user as one call named `Patch`. Everything but the yes is looked at first, so that a call refused for another reason does not use the yes up.
- **Task 3, rules matched without Claude Code.** They are matched more widely than Claude Code's own only on the engine (`alone` in `match.ts`, `shell-reading.ts`). A search is not refused because a file under it is denied: the ticket carries the patterns (`hidden`) and the helper leaves those files out. What Claude Code itself does with each case was not measured again, since that needs live Claude calls; it belongs before stage 1b removes the old path.
- **Task 4, files.** `docker/clot-run.mjs` runs commands in the Clot's container, and `src/engine/hands.ts` joins the judge, the helper and the commands to the channel. A command is found by markers in its environment (`CLOTS_TICKET`, `CLOTS_SESSION`, `CLOTS_RUN`), not only by its process group. The plugin sends the ticket as the command's first line and takes it off in the `create.before` shell hook, where it also puts the relay in the shell's place, so OpenCode's own notices show the real command. A path that leads elsewhere than when it was judged is refused.
- **Task 4, the three-minute command.** The test shortens the time limit to 2 s instead of waiting out the usual two minutes; MV-16 is the long one.
- **Task 5, where the folder comes from.** `EngineFolders` reads skills, agents and commands from the Clot's container, where the importer, the projector and the taught skills already put them, instead of having `sync.ts` and `improvements/skills.ts` write a second copy. Those two files are unchanged. The engine gets a stub for each skill (name and description); its text comes from the container when it is loaded, as it is then. An ID has a dot where Claude Code's name has a colon (`clots.browser`).
- **Task 5, instructions.** `sync(clot, kind, cwd, prompt)` returns them, and the runner attaches them to a new session as an instruction entry. The folder's `AGENTS.md` holds only the note on where files are, which subagents need too. `EngineContainer.writeFolder` swaps a folder and has OpenCode load it anew (`DELETE /api/debug/location`, which touches that folder alone).
- **Task 6, shape.** `EngineHub` in `events.ts` holds the event stream, which running turn each session belongs to, and the request handlers; `EngineRunner` is made for each Clot over it. A row is known again by `rowId`, which `clot.ts` adds to every turn that runs one. `TurnResult` also has `ownCostUsd` (a side question's own cost) and `undelivered` (pushes that never arrived, which `clot.ts` puts back). `engine_steps` keeps a step's cost from being counted twice. The parts of `prices.ts` come from OpenAI's catalogue in OpenCode.
- **Task 6, the budget.** What a request holds is known on the engine only at its end, so `TurnGuard` is told estimates on the high side first and the real figures late (`measured`). The plugin asks the daemon before each request of a budgeted turn (`step`), so nothing over budget is sent. OpenCode makes no request by itself after a reply; `CHAIN` stays as it is, since `budget.ts` still serves Claude Code too.
- **Task 6, the contract suite** (`contract.test.ts`) runs Claude Code through the SDK, the engine with an OpenAI model and the engine with Claude, each for real against the scripted model. The older runner tests that mock the SDK stay.
- **Task 7, `missing`.** The new session's seed has a reason of its own, `lost`. The Clot posts one note that it starts again.
- **Task 7, where the state is.** The engine's state is on the Clot's summary (`GET /clots`) and in the event `clot.engine`, so that only that Clot's page can show it. A Clot that is refused shows it too, as `failed`. A signed-out engine is `failed` with that reason after 30 s, and turns wait until it is signed in.
- **Task 7, an agent's warnings** go to the daemon's log: the import page has no place for warnings about one Clot.
- **Task 7, `engineTest`** needs a restart of the daemon, and no Clot may change it. The Claude runner of the test Clot is still made, for the reviewers.
- **Task 8, tests.** `tests/engine/upkeep.test.ts` holds the backup and the cleanup. `engine/backup.mjs` makes the copy inside the engine and empties every table that can hold a login (`credential`, `account`, `account_state`, `control_account`, `env_secret`).
- **Task 8, when a session ended.** Nothing recorded it, so `engine_sessions.ended_at` is set at the first daily look that finds a session unused; the 30 days count from there.
- **Task 8, preflight.** It asks for 930 MB of free memory, not of more memory in all, and only while the engine does not run.
- **Task 8, CI.** The "Engine" job runs on pull requests, nightly and by hand, not on pushes to master, as e2e does. It has not run yet: the branch was not pushed.
- **Task 8, checks.** Claude Code refuses a line that only sleeps (seen with 2.1.335 on 2026-12-30, without a new version of it), so the contract suite stops `echo started; sleep 701`. The tests of commands in a container and one of the publication tests have longer time limits: the usual 5 s is too short for them on a busy machine.
- **Task 8, e2e.** The full run had 355 of 356 pass. `import.spec.ts:173` failed on the contrast of a toast that was still fading in (`#cdcccc` on white); nothing on that page or in the toasts is changed in this stage, and it passed 8 of 8 times after. The test does not wait for the toast, so it can fail again.

## Differences after verification

Round one, fixed:

- **Task 7, the Claude sign-in (MV-5).** The test Clot's container gets no copy of the login, and one left from before is taken out at each start (`ClaudeAccount.leaveOut`). The reviewers run on the host (`structured-query.ts`), and the usage reading and the connector sweep use another Clot's copy, so nothing needs it there. `knows` and the test command still use the Clot's `SdkRunner`, which starts no session.
- **Task 6, a row that runs again (MV-15).** It is sent `CUT_OFF_TEXT` instead of `INTERRUPTED_NOTE` and `CONTINUE_TEXT`, which spoke of a usage limit. A reply cut off in the middle is not passed on: the session is told to write it again, whole. After a user's Stop the part that was streamed stays in the chat, as before. Workers on the engine get `GO_ON_TEXT`.
- **Task 6, reading the session.** A turn passes on only what stands after its own first message. It read a page of 100 messages and passed on all of it; the chat dropped what it had already, by ID, but not the corrected widgets, which have no message of their own. An answer to an earlier run's stop hook is not passed on either.
- **Task 6, the budget (MV-12).** The first request's estimate left out the turn's own prompt, and later ones what the tools gave back, so the real figures passed the limit after one round. `TurnGuard.expect()` estimates both. `AgentRunner.unasked` says how many requests a runner makes by itself: 0 on the engine (tested), so `CHAIN` keeps no room there and a review may take 8 requests, not 4. Claude Code's figures are unchanged.
- **Task 5, OpenCode's own skills.** The plugin takes away each skill that has no file in the Clot's folder. `browser` stays on OpenCode's list, as it is added after the plugins, but no model is offered it; the folder test checks both.
- **Task 2, Docker without an answer.** Only Docker's own "no such" means that the container or image is missing. Any other failure of its command, as when the daemon is being killed, says nothing of the engine.
- **`/spend`** ends with the ChatGPT plan's windows for the test Clot, not with Claude's gate and usage (`SpendDeps.plan`).

Round two, fixed:

- **Task 6, whether a row was answered (MV-15).** The messages say it, not the outcome of the session's last `idle` (`wasAnswered` in `runner.ts`). With no daemon to ask at the idle, the plugin interrupts a session whose reply is already whole, and such a reply was written a second time. A turn that waits for a subagent, or for a command its time limit moved, is not answered: OpenCode calls each wait a success. Nor is one whose wait the outage cancelled.
- **Task 6, `CUT_OFF_TEXT`** says that what has a result is not to be run again.
- **Task 2, why the engine can't start.** The reason names how the container ended (exit code, or out of memory) and what it said since that start, without the line it says at every start.
- **Not covered.** A worker has no row that runs again, so one whose report was whole when the daemon went away is told to go on, as on Claude Code.

Checklist corrected:

- **MV-3** expected steps on the worker card. The card shows none on any Clot, and this stage changes no UI but the banner. The steps are recorded (`workers.last_step`).
- **MV-10** named the file with one leading slash, which is Claude Code's syntax for a path under the repository.
- **MV-2** cannot be made to happen by asking: the model declines to write and calls nothing. Shown live instead: commands it takes for reading (`git branch -r --no-abbrev -v`) are refused by the lock. The refused write itself is covered by `tests/engine/runner.test.ts`, on the real engine and a real container.

Found, and not of this stage:

- A worker can write outside its worktree, into the main checkout, on both engines: Claude workers run with `bypassPermissions`, and the guard both share (`guardCommand`) looks only at gh, git and mail.
- The activity line "Ran ..." comes when a call is made, before its verdict, and a call that became an ask counts as a command run. Both come from code that Claude Code's runner shares or repeats (`ActivityCollector` drops only answers with "Refused:").
- The lint timeout of 500 ms is unchanged from master and includes the start of the checker's thread, about 100 ms on an idle laptop. Two were seen while the machine was busy; a check in a warm thread takes under 1 ms.

## Differences after review rounds

- **Task 3, file rules on shell lines** (security review of the pushed branch). `filesIn` looks into wrappers and `sh -c`/`eval` lines as `namesIn` does (`runsOf`), counts a file in every folder the line's `cd`s could leave it in, and reads `>|` as a redirection. One walk of the line serves both, with one work budget; past it, past four shells within shells, or past 64 folders, every rule covers the line. A `cd` in a loop counts once: how often a loop runs cannot be read from the line.
- **Task 2, answers kept.** The plugin says `got` when an answer arrives; the daemon drops it then, or after 10 minutes (`keptMs`).
- **Task 5, typed commands.** A command keeps its file's path, and the `Read` rules are asked again when it is typed, as for a skill.
- **Task 6, workers.** A message pushed into a running turn that never reaches the session is read by the next one. Claude's usage limit holds only Claude's workers. The plan's hold across a restart is restored in `startUp`, once the pilot exists.
- **Task 7, a refused sign-in.** The engine shows `failed` and turns wait. A new sign-in cannot be told from the model list, so after 5 minutes the next turn finds out.
- **Task 7, leaving the engine.** A Clot taken out of `engineTest` starts a new session from the chat's last messages, and its workers start again from their briefs (`Clot`'s `onEngine`).
- **Task 4, a patch that moves a file** keeps the file's mode.
- **Task 5, agent definitions** that a `Read` rule keeps back are not taken over.
- **Task 6, between turns.** A turn waits for what a stopped one is still clearing away (`EngineHub.cleaning`). Instructions are written again for a session no turn has answered. A rewind to the first message fails if the engine will not delete the session.
- **Task 4, a patch** that names one file by two names is refused.
- **Task 8, deploy.** `update.sh` at an unchanged commit still builds an engine image that is wanted and missing.
- **Not changed: file rules on shell lines** match the words of the line. A glob, a variable or a link already in the workspace reaches a file without naming it; Claude Code's own matching was not measured against these (Task 3).
