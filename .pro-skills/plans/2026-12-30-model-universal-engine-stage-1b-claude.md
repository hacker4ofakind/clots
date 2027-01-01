# Model-Universal Engine, Stage 1b (Moving Claude) Implementation Plan

> **Execution workflow** — Use `pro-skills:executing-plans` for session roles, manual verification, and recording deviations. The executor implements the tasks with TDD and tracks them with the checkboxes.

**Goal:** Every Clot on Claude runs on the OpenCode engine, nothing changes for the person except that the claude.ai connectors and the skills of Claude Code's own are gone, and the old engine is then removed.
**Specs:** `.pro-skills/specs/2026-12-30-model-universal-engine-design.md`, stage "Engine", part 1b. Read also `.pro-skills/plans/2026-12-30-model-universal-engine-stage-1a-engine.md`, whose engine, names and decisions this plan builds on.
**Architecture:** The engine from 1a, which serves one test Clot on ChatGPT, learns to serve two plans at once and takes Claude's provider and sign-in. All Clots on Claude move together, each from a recap. The connectors go first, since OpenCode cannot offer them.
**Tech Stack:** OpenCode 2.7.0 (`@opencode/cli`, `@opencode/client`, `@opencode/plugin`), Claude Code, Node, TypeScript, Docker, vitest, Playwright.

## Global Constraints

- Every constraint of the 1a plan holds, except that Claude now runs on the engine too.
- Do not start before the owner says the test Clot has proved itself in daily use.
- Only one engine may use the Claude sign-in at a time.
- Clots never reads or copies a Claude token while the engine is in use.
- UI text, docs and features stay the same except where the connectors are removed, where the move is announced, and where Claude Code's own skills are said to be missing.
- The old engine is removed only after two weeks of daily use on the new one, on the owner's word (Task 6).

## File Map

Paths are inside `apps/daemon/` unless they start at the root.

| File | Responsibility |
|---|---|
| `src/sweep.ts`, `src/agent/connectors.ts`, `src/asks/connector.ts` | Deleted with their tests |
| `src/engine/pilot.ts` | Becomes the engine's host for every Clot on it: models, readiness and sign-in state for each plan |
| `src/engine/runner.ts`, `events.ts`, `folder.ts`, `prices.ts`, `container.ts` | Claude's models, efforts, limits, prices and sign-in volume |
| `src/models.ts`, `src/ui-api/routes/models.ts` | A Clot's plan, and what Settings, Models is told of the engine |
| `src/engine/models.ts` (new) | Claude's models by rank on the engine, to and from `MODELS` |
| `src/engine/account.ts` (new) | The Claude sign-in on the engine, beside `ClaudeAccount` of the old one |
| `src/connectors-gone.ts` (new) | What an older install's connectors leave behind: open asks, the one note |
| `src/permissions/match.ts`, `shell-reading.ts`, `scripts/record-rules.ts` (new) | What file rules match on a shell line, and the record of what Claude Code matched |
| `src/audit/budget.ts` | The closing review's budget |
| `src/engine/ask-model.ts` | One question to a model with a JSON answer, for the reviewers |
| `src/engine/switch.ts` | Moving every Clot on Claude between engines |
| `src/agent/claude-login.ts`, `login-container.ts`, `claude-account.ts` | Sign-in run in either container; the hand-over between them |
| `src/clot.ts`, `workers.ts`, `spend.ts`, `gate-ticker.ts`, `audit/handoff.ts`, `agent/prompts.ts`, `config.ts`, `daemon.ts` | The move, gates by plan, wiring |
| `apps/web`, `packages/ui-api-schemas` | Settings, setup, permission rules, banner |
| Root: `README.md`, `CLAUDE.md`, `CONTRIBUTING.md`, `clots.config.example.json`, `deploy/*`, `scripts/deploy.mjs`, `scripts/preflight.mjs` | Docs, build, backup |

## Key Decisions & Gotchas

Read the 1a plan's Key Decisions first, with the proof results recorded there. They all still hold.

**What is there now** (stage 1a, #41; the roles and Settings, Models of spec sections 6 and 7, #42)
- The engine exists only for the Clot `engineTest` names: `EnginePilot` in `src/engine/pilot.ts`, with a sign-in poll that looks for ChatGPT's models, and `ChatGptLogin` (`chatgpt-login.ts`), which Settings, Models drives.
- The models are in `src/models.ts`: one table with each model's plan, and `chooseWorker`. The `models` configuration key holds each plan's choice for `main`, `everyday`, `light` and `hard`. `planOf(clot)` in `daemon.ts` says which plan a Clot is on, today by whether it is on the engine; `Workers.models` and `Clot.mainModel` read it. `daemon.ts` keeps an `SdkRunner` for every Clot and an `EngineRunner` beside it for that one.
- What a session last ran on is kept (`ranOn`, from the turn's `answeredBy`), and side questions, pings, the review and the recap run on it (`warm` in `clot.ts`). It is matched against the IDs in `MODELS`, so what the engine reports for a Claude turn must map back to those, or they fall back to the plan's default and miss the cache.
- A worker keeps its role, and one whose Clot changed plan is translated to it (`runsOn` in `workers.ts`). A model or an effort in `start_session` counts only when the user's own message asks for it (`namedByUser`).
- `EnginePilot` is ChatGPT's throughout: `ready()` and the `signed-out` state mean its sign-in, the look for models wants `openai`, the engine banner says "Not signed in to ChatGPT. Messages will wait.", `modelListed` in `runner.ts` fails with "the ChatGPT plan does not offer …", and `GET /chatgpt-login` takes any engine for ChatGPT's (`chatgpt` in `daemon.ts`, `unused` when there is none).
- **"On the engine" means "on another plan" all through the daemon.** A Clot on Claude that moves must keep what these checks take away, so split them into "runs on the engine" and "its plan". By plan: in `daemon.ts` the usage gate and `usageRollover`, `onLimit` (`holdSpent` against the account-wide `workers.onLimit`), the windows `/spend` shows, `onRateLimit` (left out of `engineOptions`), and `onAuthError` (the pilot replaces it with ChatGPT's); in `workers.ts` `pausedFor`, `heldByGate` and the limit branch of a finished turn. By engine: `held`, `heldByEngine`, `GO_ON_TEXT`, the session checks at `clot.init` and in worker turns, and `leaveOut`.
- `EngineRunner.modelOf` takes the request's model and effort and always names the provider `openai`: for Claude it is `claude-agent`, with the IDs that provider lists.
- `EngineFolders.models` gives the ChatGPT choices to every Clot, and `folder.ts` gives `CLOTS_TEST_WORKER_WINDOW` to the `openai` provider only. Both need the Clot's plan.
- `prices.ts` has only OpenAI's two models, so a Claude turn would book $0. `hub.plan` holds only ChatGPT's windows.
- Claude's provider lists its models by rank (`opus`, `sonnet`, `haiku`, `fable`), each with the efforts low to max and a window of 432,000, and older ones by full ID. `src/engine/models.ts` maps them to and from `MODELS`, and the engine's container gets `ANTHROPIC_DEFAULT_*_MODEL`, so that a rank is always the version `MODELS` names. Changing a model there needs the container made anew.
- Claude Code asks Haiku for a name for each session unless `CLAUDE_CODE_DISABLE_TERMINAL_TITLE` is set.
- OpenCode answers 404 to `generate` on a session whose folder is not there, which reads as "no such session". An engine made anew has no folders, so a ping or side question lays the folder out first, as a turn does (`EngineHub.laidOut`).
- Claude's models are listed only after `POST /api/integration/claude-agent/connect/external` (`methodID: "claude-login"`), sent once a folder's plugins have loaded. Only the tests and the spike do this today. The daemon does it after every engine start.
- `parseRateLimit` of `claude-agent.rateLimit`, the Claude process ID for Stop and agents' model aliases are already in the engine code.
- `EngineContainer` joins or restarts an existing container when only the image matches. A new volume or memory limit must also make it anew.
- The folder swap accepts only `/engine/clots/<slug>/main` and `…/workers`.
- The state key `engine` already holds the running engine's password and start ID.
- `deploy/backup.sh` already copies the engine's database, without logins, and leaves `clots-claude-home` out. CI already has the Engine job, and `contract.test.ts` already runs the engine with Claude against the scripted model.
- `store.nameEngineWorkers` (a one-time migration from #42) takes the test Clot's name from `engineTest`.
- `update.sh` and preflight act on `engineTest`, which this stage drops.

**The switch**
- Which engine a Clot runs on follows `engine:current`, not the configuration: until the switch is done the old engine serves. `clot.init` starts a Clot afresh with "I run on another engine now" when a session of the engine's meets the old engine, so the switch replaces sessions before anything reads that.
- Claude's refresh token rotates. The engine uses the existing `clots-claude-home` volume, so the sign-in is kept, and the `clots-claude` container is stopped before the engine starts. The copies in Clot containers are removed at the switch (`ClaudeAccount.leaveOut` does this).
- `ClaudeAccount.leaveOut` does not retry a copy it could not take out. A container that cannot be reached at the switch must be tried again until its copy is gone, as `toClear` does after a sign-out.
- A missing `engine:current` with any started session outside `engine_sessions` means `claude-code`; otherwise it is a fresh install.
- A recap counts only while nothing has run after it: it is dropped the moment anything starts in its session (`Clot.begin`).
- Each Clot has a runner of both engines, and `runnerOf` picks one for each turn. At its start the daemon stops the container of the engine that does not serve, and does not go on when it cannot see it stop (`stopContainer`), so no stop in the middle of a switch leaves two users of the sign-in. Under `claude-code` the engine's container of a Clot on ChatGPT is therefore made anew at each start.
- While the sign-in changes hands neither engine's account code touches it (`changingHands`), and a renewal under way ends before its container is stopped (`ClaudeAccount.release`).
- While a move tries an engine that cannot start, the Clots on Claude do not answer for two to four minutes: the old engine has to let go of the sign-in first.
- `SeedReason` already has `"move"` (moving onto a repository) and `"lost"` (`startAfresh`). The new cause is `engine`, with its own `SEED_OPENING`, `RECAP_OPENING` and `HANDOFF_TEXT` entries.

**The Claude sign-in**
- Leave `CLAUDE_CONFIG_DIR` unset and mount `clots-claude-home` at `/home/clot` with `HOME` there (the engine image's user and home already match). Naming even the default folder makes Claude Code look for `.claude.json` inside it, and the account disappears. Only a sign-in attempt sets it, to its own folder.
- With no `websearch.provider` OpenCode asks the person to choose one: on Claude the search comes back cancelled, and with an OpenAI model the turn hangs. `folder.ts` names `claude-agent` for a Clot on Claude, whose searches count towards the plan, and switches the tool off for one on ChatGPT, whose plan brings none.
- A dead sign-in has no error type: OpenCode says `provider.unknown`, "Claude Code is not logged in", and it is known by its words. Claude Code empties a login that was refused, so one that is gone with no sign-out counts as expired.
- `start.sh` leaves the token out when `claude auth status` says somebody is signed in, and keeps it when the sign-in was marked as dead. So a start needs to know nothing of the sign-in from the daemon.
- A restart for the sign-in waits up to two minutes for running turns. Longer ones are interrupted and go on, as after any outage.
- Claude's limit is in the provider metadata of the finished step, as proved in 1a. Quiet hours need it for the main plan.
- Before the switch is built, the contract suite runs once live on the owner's plan, with a sign-in of its own in a throwaway volume (`CLOTS_LIVE_CLAUDE=<volume>` with `CLOTS_ENGINE_TESTS=1`). The owner signs in with `docker run --rm -it -v <volume>:/home/clot clots-engine:dev claude auth login --claudeai`; afterwards it is signed out and deleted. On a Max plan, 2027-01-01: one short turn cost $0.084 on Opus low, $0.044 on Sonnet medium and $0.002 on Haiku medium, each on about 18,000 tokens; a side question $0.004 from the cache; a review $0.0001. Each turn brings `five_hour` and `seven_day` with `utilization` and `resetsAt`, and `readUsage` in the engine's container gives the same figures.

**Limits on a reply**
- OpenCode starts Claude's process with the limit of its replies and keeps one that waits for a tool's result, whatever the limit is by then. The plugin says when a session's limit changed (`relimited`), and the runner ends Claude's process of that session before it sends anything (`endClaude`), and waits until it is reaped. A process that will not end restarts the engine, and the turn runs again.
- Claude Code makes an API error of a reply that stays over its limit, after up to three requests of its own. In a turn with a budget that is "over budget" (`isTooLong`), not a failure, and `chainOf(plan)` in `audit/budget.ts` keeps room for those requests wherever Claude runs.
- Claude's thinking counts as its reply, also at low effort. So a closing review may add 32,768 tokens, a reply has 2,048, it needs 12,288 to run and makes up to twelve requests. With less it never reaches a proposal, on either engine.

**Permission rules**
- On the engine the daemon matches every rule, so it has to match at least what Claude Code does. `scripts/record-rules.ts` has real Claude Code judge about 300 calls against a scripted model, which costs nothing. What it refused is in `tests/fixtures/permission-record.json`, which `tests/permissions-record.test.ts` holds the daemon to, and the conclusions are in the header of `spike-permissions.ts`. Take it again after a Claude Code bump.
- File rules on a shell line cover the programs that show or write files (`gzip`, `xz` and their like as writing too), redirections, a variable the line sets, links (followed by the Clot's helper, `filesToFollow`), a `cd` into a covered folder, `timeout` and functions, `--files0-from=`, and git's paths in the folder that `-C` or `--work-tree` names, for that command alone. A line that names a file by any `${…}` form but the plain one is refused, and every file rule covers a line that unpacks into a file or gives a packing command an option it is not known to have.
- They are a guard and no sandbox (spec, section 4). What `$( )`, backticks, `$'...'`, `for`, `read`, `set --` or `xargs` name gets past them, as it does past Claude Code, and so does `git show HEAD:path`. Refusing every line that reads through a variable would block `T=$(mktemp); cat $T`. A ticket is not bound to where links led when the call was judged.

**Skills, commands and agents**
- Claude Code's variables are filled in as it does: `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA` in a plugin's own texts, `CLAUDE_SKILL_DIR` in skills, `CLAUDE_SESSION_ID`, `CLAUDE_EFFORT` and `CLAUDE_PROJECT_DIR` in skills and commands, and the plugin's folders and the project's in a plugin's agents. `$0` is a command's first argument.
- The model can load a command as a skill. OpenCode's `skill` tool takes no arguments, so a skill or command that the model loads by itself is told to take them from what it was asked.
- An agent whose file names a part of a tool (`Bash(git:*)`) gets the whole tool, as on Claude Code, and the daemon logs it.
- A skill's or command's words are listed only where the rules allow its file by its name and by where it really is; otherwise it is listed by its name alone.
- The skills built into Claude Code and those it downloads from the claude.ai account are not there, by the owner's decision of 2027-01-01. Nothing copies or recreates them; replacements for the few the owner uses are a task of their own.

**Removing the connectors** applies to both engines: the sweep, `connectors.ts`, `asks/connector.ts`, `runOneOff`, `accountRun`, the connector branch of `mcpDecision` and the `sweep` configuration. An old configuration that still has `sweep` must load, with one line in the log.

## Tasks

### Task 1: Remove the claude.ai connectors
**Files:** delete `src/sweep.ts`, `src/agent/connectors.ts`, `src/asks/connector.ts` and their tests; modify `src/agent/runner.ts`, `command-check.ts`, `claude-account.ts`, `prompts.ts`, `src/asks.ts`, `clot.ts`, `workers.ts` (the `calls` gate), `events/kinds.ts`, `config.ts`, `live-config.ts`, `gate-ticker.ts`, `store.ts`, `spend.ts`, `daemon.ts`, `src/ui-api/routes/settings.ts`, `tests/helpers/lock-cases.ts`, `packages/ui-api-schemas`, the web settings pages with their skeletons and labels, `components/clots/settings/claude-section.tsx`, `components/clots/setup/sign-in.tsx`, `apps/web/e2e`, `README.md`, `CLAUDE.md`, `clots.config.example.json` (`sweep`)
**Interfaces:**
- Produces: `mcpDecision` with two outcomes, own server or refused

**Build:**
- Remove what Key Decisions lists. Remove the sweep's row in Settings and in the skeleton.
- Every session starts with `ENABLE_CLAUDEAI_MCP_SERVERS=false`, so that Claude Code does not offer the connectors' tools while the old engine still serves.
- The rule source `sweep` with the kind `finding` stays valid in rule files: refusing it would make a whole file of the person's unusable.
- `RepeatCalls` in `src/asks/tool.ts` is what stays of `ConnectorCalls`: the gate of a call that a permission rule asks about.
- Open connector asks are withdrawn before `asks.sweep(true)` runs, with their own chat line: "Withdrawn: <summary>. claude.ai connectors are no longer supported. Connect the service in Settings › Integrations." The note to the Clot says not to ask again. Answered ones still show in the chat.
- Where the sweep had run (`sweep-last-start` is set), the first Clot's chat gets one note, once: "Clots no longer reads your claude.ai connectors. To keep watching those services, connect them in Settings › Integrations."
- The caption in `setup/sign-in.tsx` becomes "I recommend signing in. Without it your Clots run on the server's token instead of your plan's limits. You can sign in later in Settings › Models." It drops Artifacts too: a session on the engine has no Artifact tool.
- The "Sign out of Claude?" dialog in `claude-section.tsx` says "Your Clots go on with the server's token."
- The README's sentences on the connectors (setup, workers, the permission rules' example) and `CLAUDE.md`'s on `connector` asks go now.
- The two lines in `prompts.ts` (main sessions and workers) become ones that say the connectors are not available and to suggest Composio or an MCP server. The recap's opening there no longer names "the connectors that read".
- Permission rules for `mcp__claude_ai_*` are kept and never match. The web app marks them "No longer used" from their prefix when it draws them; a flag from the daemon would break the strict schema on the next save. New ones are refused where rules are written (`PermissionEdits.setAll`, `ClotPermissions.add`, the permission destination of a setup proposal, the page), not in the parser, which also reads the kept ones. The example in the parser's message and the README changes.
- Spend already booked to the sweep stays in reports.
- Update the canvas for each changed screen before committing.

**Tests (behaviours):**
- A configuration with `sweep` loads and logs one line; saving it again drops the key
- An open connector ask from an older database is withdrawn once, and a second start does nothing
- A `mcp__claude_ai_Slack__post` call is refused in main sessions and workers

**Done when:** `pnpm test`, `pnpm run typecheck` and `pnpm run lint` pass, and `grep -ri "claude_ai\|connectors"` over `apps/daemon/src`, `apps/web/{app,components,lib}` and `README.md` finds only the lines named here.

- [x] Task 1 complete

### Task 2: The engine serves two plans
**Files:** `src/engine/pilot.ts`, `runner.ts`, `events.ts`, `folder.ts`, `prices.ts`, `src/models.ts`, `src/clot.ts`, `src/daemon.ts`, `src/workers.ts`, `src/spend.ts`, `src/ui-api/routes/models.ts`, `tests/engine/pilot.test.ts`, `tests/spend.test.ts`, `tests/workers.test.ts`, `tests/ui-api/models-routes.test.ts`
**Interfaces:**
- Produces: `EnginePilot` with `planOf`, `plans`, `models(plan)`, `ready(plan)`, `state(plan)`, `serves(plan)`, `onState(state, plan)` and `onReady(plan)`; `FoldersOptions` with `plan(clot)` and `models(clot, kind)`
- Produces: `planOf(clot)` by the Clot and no longer by the engine, which picks its choices (`config.models[plan]`), provider, limits, auth handling and usage. Tasks 3 and 4 use it in place of `onEngine` wherever the question is the plan.

**Build:**
- One engine, hub and channel; models, folders, readiness and sign-in state per plan. A signed-out or refused ChatGPT sign-in holds no Claude Clot, and the reverse.
- Connect Claude's provider after each start (Key Decisions).
- The ChatGPT status, sign-in, banner text and "not offered" error stay ChatGPT's: an engine that serves only Claude Clots reads as `unused` on Settings, Models.
- Split the `onEngine` checks as Key Decisions says. A Claude Clot on the engine keeps quiet hours, gates, rollover by usage, the account-wide pause and `/spend` as today.
- Add Claude's list prices for the three models to `prices.ts`, from Anthropic's current price list, with the date read. What Claude writes to its cache is booked at the price of the one-hour cache, which Claude Code uses on a subscription. Haiku has a higher price from 100,000 tokens on.
- Which Clot is on which engine stays `engineTest` until Task 4; tests set it up directly.

**Tests (behaviours):**
- With a Claude Clot and a ChatGPT Clot on one engine, each is offered and started with its own plan's choices, and a `light` worker of each runs and is labelled so
- A Claude limit pauses every Claude Clot's workers and not the ChatGPT Clot's; a ChatGPT limit pauses only its Clot
- A gate holds a Claude Clot's new worker on the engine
- A Claude turn books more than $0
- A signed-out ChatGPT leaves the Claude Clot working
- With a Claude Clot alone on the engine, `GET /chatgpt-login` says `unused`
- After a Claude turn on the engine, a side question and the recap run on that turn's model and effort

**Done when:** those tests, the existing engine tests (`CLOTS_ENGINE_TESTS=1`) and `pnpm test` pass.

- [x] Task 2 complete

### Task 3: Sign-in, usage and the reviewers
**Files:** `src/engine/account.ts` (create), `src/engine/container.ts`, `src/agent/claude-login.ts`, `login-container.ts`, `claude-account.ts`, `runner.ts` (`readUsage`), `src/engine/ask-model.ts`, `src/browser/reviewer.ts`, `src/composio/reviewer.ts`, `src/gate-ticker.ts`, `src/daemon.ts`, `tests/engine/account.test.ts`
**Interfaces:**
- Produces: `askModel(call: StructuredCall): Promise<{ output?: unknown; costUsd?: number }>`, the same shape as `structuredQuery`

**Build:**
- The engine mounts `clots-claude-home` at `/home/clot`, only while Claude runs on it, and is made anew when that or its memory limit changes.
- Signing in from the app runs the same `claude auth login` steps, in `clots-engine` (the container's name in `login-container.ts` becomes a parameter). The renewal, the copies and `keepFresh` are not used on the engine: Claude Code renews its own login.
- With no sign-in, `CLAUDE_CODE_OAUTH_TOKEN` from `.env` goes to the engine, through the `run/env` file written at each start. Signing in restarts the engine without it, between turns. When a sign-in dies, the engine restarts with the token, the failed turn runs again and today's message is posted once. Commands already never see the token (`commandEnv` in `events.ts`).
- Signing out keeps today's steps and messages, run against `clots-engine`: `LoginHome.remove` (`claude auth logout`, then `REMOVE_LOGIN_SCRIPT`, answering `ended` and `clean`), never beside a sign-in (`whileClosed`, `ifIdle`), and then the engine restarts on the token. A leftover it could not remove is still tried again, though `keepFresh` no longer renews or hands out anything.
- Settings, Models shows the same states as today, read from `claude auth status`.
- "Is anyone signed in" comes from the account's state, not from `ownLogins`, which is empty on the engine: `canReadUsage` of the gate ticker and the usage meter's `read` depend on it.
- Usage for quiet hours: from each turn's metadata, and when that is old, by today's `readUsage` run against the engine container.
- `askModel` uses `session.generate`, which runs no tool, on a throwaway session in a folder of its own (`/engine/reviews`), whose agents hold each reviewer's rules apart from the text they judge, four at once as today. Its tokens are booked. It puts the schema in the prompt, checks the answer with zod and asks once more when it does not fit. Then it answers nothing, and the reviewers refuse or ask, as they do today.

**Tests (behaviours):**
- Every existing reviewer case gives the same decision through `askModel` with recorded answers; prose around JSON, a wrong shape twice and a time-out each give no output
- A sign-in that is abandoned leaves the previous one working
- An expired sign-in shows as expired, and the next turn says so in the chat with today's text
- A running engine without the sign-in volume is made anew, not joined, when Claude moves to it

**Done when:** `tests/engine/account.test.ts`, `tests/claude-*.test.ts` and the reviewer tests pass.

- [x] Task 3 complete

### Task 4: The switch
**Files:** `src/engine/switch.ts` (create), `src/engine/pilot.ts`, `src/clot.ts`, `src/workers.ts`, `src/audit/handoff.ts`, `src/audit/store.ts`, `src/types.ts`, `src/agent/prompts.ts`, `packages/ui-api-schemas`, `apps/web/components/clots/app-shell.tsx`, the fake daemon, `apps/web/e2e/engine.spec.ts`, `src/config.ts` (`engine: "opencode" | "claude-code"`, default `"opencode"`), `config-edit.ts` (no Clot may change it), `config-store.ts` (needs a restart), `src/daemon.ts`, `tests/engine/switch.test.ts`
**Interfaces:**
- Consumes: the plan of Task 2, `recapPrompt`, `writeRecap` and `startAfresh` in `clot.ts`, both runners
- Produces: `switchEngine(to: EngineName): Promise<"done" | "waiting" | "failed">`, where `failed` means that the new engine did not get ready and the old one serves; `changeEngine` in `switch.ts`, which holds the order in which the sign-in changes hands; the daemon's side in `engines.start` and `engines.serve`
- State keys: `engine:current`, `engine:chatgpt-clot`, `engine:recap:<clot>`, `engine:recap-failed:<clot>`, `engine:recap-told:<clot>`, `engine:intro:<clot>` (the first note, for a stop between the switch and its post), `engine:move-waiting`, `worker-afresh:<id>`

**Build:**
- At start, when `engine:current` differs from the configuration, the old engine runs one recap for each Clot that has a session, two at a time. Clots keep working on the old engine meanwhile, and new workers stay queued. When the last recap is in, running workers end (one can run 90 minutes, and the chats go on), then every queue is held, an open handoff finishes and recaps that something ran after are written again. While a move waits for a limit nothing is held.
- A session that has not started moves as it is, with the seed it has. A Clot that is still being made is passed over, and one that a move onto a repository replaced is retired.
- It is a handoff cause of its own, without review or decision window. Notice: "Moving to the new engine. Writing a recap…" Intro: "New session on the new engine. This is the recap of the previous one." The way back has words of its own (`ENGINE_TEXT`): "Moving back to the old engine. Writing a recap…" and "New session on the old engine. …". A move that waits says once in each chat: "The move to the new engine waits until the usage limit resets at <time>."
- Idle, queued and waiting workers are reset with the switch: the next prompt of each carries its brief, last report, branch, pull request and the answer it waited for, and tells it to read `git log` and the diff first. The worker is only marked (`worker-afresh:<id>`): its note is written when its next turn starts, in a session that is new to the engine (`EngineSessions.setAside` keeps the old one on record to be deleted). Back on Claude Code its old transcript is removed first, since a session of that ID is there already. `sessionExists` asks the engine in use.
- A usage limit waits for its reset. A recap that failed three times is replaced by the last 30 chat messages, cut to 8,000 characters (what `startAfresh` seeds), and the chat says: "This Clot's session could not be summed up, so it starts again from its last messages."
- Then: old engine stopped, new one started and ready, and in one transaction `engine:current`, the new sessions and the worker resets. If the new engine does not become ready, the old one is started again at once, with no wait for the engine of a Clot on ChatGPT, the recaps are dropped, each chat that was told of the move is told that it goes on with the old one, the web app shows the reason in plain words with what to do, and it is tried again only after a restart or a change of the setting.
- The engine now always runs with `engine: "opencode"`, and also under `claude-code` when the test Clot needs it, without the sign-in volume.
- The banner of 1a now shows for every Clot on the engine, and gets a state `switch-failed`: "Still on the old engine: <reason>." Mock it on the canvas first.
- `engineTest` is dropped: an old configuration that has it loads with one line in the log, and first writes the Clot's name to a row in `state`. It counts only the first time, and only for a Clot whose session is not Claude Code's. That Clot keeps its session and its ChatGPT plan until stage 2 gives every Clot the choice. The refusal "Choose a new Clot for the engine test." goes. `nameEngineWorkers` takes the name from that row.
- `killStrayClaude` and the login copies run only for the old engine. `ClaudeAccount.leaveOut` no longer throws: `clearLeft`, called every minute on either engine, tries a copy again until it is gone.
- A keep-warm ping waits for whatever holds the Clot's messages, and the log says why one did not finish.
- `plainReason` in `container.ts` turns what Docker and the checks say into words for a person; the log keeps the original. The banners set a command as code (`InlineCode`).
- A message that still waits for its own turn is left out of `memory_history` and of the closing review's evidence, or a running turn answers it too.

**Tests (behaviours):**
- Three Clots, one at its limit: none moves until all three have recaps
- A database without `engine:current` and with sessions is switched, not treated as new
- A Clot that talks after its recap knows it after the switch
- A kill after each step goes on from that step
- An idle worker with a pull request, and one waiting for an answer, go on after the switch, both ways
- The test Clot's session and models are untouched by the switch, and it gets no recap
- A new engine that never becomes ready leaves every Clot working on the old one
- Going back to `claude-code` keeps the chats and starts from recaps, with no "I run on another engine now" note
- One real Clot moved to the engine and back (`contract.test.ts`) has its imported plugin's skills, agents and commands, the shipped, taught and repository skills and the person's rules each time
- A ping and a side question work before any turn has run since the engine was made anew
- A review ended by its budget leaves the recap its full reply

**Done when:** `tests/engine/switch.test.ts` and `pnpm test` pass.

- [x] Task 4 complete

### Task 5: Build, deploy, backup and docs
**Files:** `deploy/update.sh`, `deploy/setup-pi.sh`, `deploy/backup.sh`, `scripts/preflight.mjs`, `tests/deploy.test.ts`, `src/engine/container.ts` (`ENGINE_MEMORY`), `README.md`, `CLAUDE.md`, `CONTRIBUTING.md`, `clots.config.example.json`, the canvas

**Build:**
- The deploy always builds both images (`engine_wanted` goes), `pnpm run deploy` pulls on the server before it runs `update.sh`, so that the script that runs is the new one, `setup-pi.sh` builds the engine image beside the Clot image, and preflight always asks for the engine's memory. `ENGINE_MEMORY` is 1,340 MB: the peak was 1,027 MB with twelve of Claude's processes, each on a session of 42,000 tokens, and 729 MB with six. Not measured on the Pi.
- The backup is as 1a left it. The restore steps in the README mention signing in again.
- README: Clots run on OpenCode with a Claude plan, the connectors are gone, what replaces them, and the `engine` setting. `CLAUDE.md`: the Architecture paragraphs on the engine, sessions, sign-in and importer as built, and `spike-engine.ts` as the check of the engine's side of the sign-in. `spike-claude-login.ts` stays beside it until Task 6. `CONTRIBUTING.md`: the paragraph that says to try the engine with `engineTest`.
- The fake daemon for e2e needs no engine. Update it for Task 1 and the banner's new state, with an e2e test.
- The Claritee catalog's e2e test sets the day its baselines were approved, as a month with one calendar row more changes the picture.

**Tests (behaviours):**
- A backup holds nothing from `clots-claude-home`

**Done when:** `pnpm run typecheck && pnpm run lint && pnpm test`, `pnpm run test:e2e --global-timeout=3000000` and the CI run are green.

- [x] Task 5 complete

### Task 6: Remove the old engine
**Files:** delete the SDK turns in `src/agent/runner.ts` (the verdicts both engines share and `readUsage` stay), `src/structured-query.ts`, `src/agent/input-queue.ts` (unless `readUsage` still needs it), `turn-tracker.ts`, `rewind.ts`, `login-container.ts` (its sign-in and sign-out steps move where Task 3 uses them), the renewal and copies in `claude-account.ts`, the session and spawn functions in `container.ts` that `readUsage` does not use, the reverse path in `src/engine/switch.ts`, `scripts/spike-judge-fork.ts`, `spike-claude-login.ts`, `spike-permissions.ts`, their tests; modify `src/config.ts`, `docker/Dockerfile`, `package.json`, `README.md`, `CLAUDE.md`, `CONTRIBUTING.md`

**Build:**
- Its own pull request, two weeks or more after Tasks 1 to 5 were deployed, and only when the owner says so. Those tasks are finished and merged without it.
- Drop `engine` from the configuration (an old one loads with a line in the log). Drop Claude Code from the Clot image unless the importer still uses its plugin command there.
- The Agent SDK stays a dependency for the usage reading and the daemon tools' `tool()` definitions; nothing else runs a session through it.
- An install that skipped the versions between still has `claude-code` sessions. For it the switch keeps one path: a new session from the last chat messages, with the same line in the chat.
- `contract.test.ts` drops its SDK driver and keeps the engine's two.

**Tests (behaviours):**
- A database last used by the old engine starts, and each Clot says once that it starts again from its last messages

**Done when:** `pnpm run typecheck && pnpm run lint && pnpm test` pass, the SDK's `query(` is called in `apps/daemon/src` only by the usage reading, and the pull request's line count is negative.

- [ ] Task 6 complete

## Manual Verification Checklist

**Shared setup:** Docker Desktop running. Never send `/memory undo` in a check: it reverts the last memory shared by all Clots, which is the owner's. In the repository: `pnpm install`, `pnpm run image`, then in two terminals `pnpm run daemon` and `CLOTS_DAEMON_URL=http://127.0.0.1:8788 pnpm run web`. Open `http://localhost:3000`. `.env` and `clots.config.json` are the owner's and stay as they are, except where a step changes a key. `<clot>` is a Clot on Claude with a repository; its container is `clot-<clot>`.

#### MV-1: An existing install moves to the engine
- **Setup:** Start once with `"engine": "claude-code"`, start a worker and let it finish with an open pull request, and send `<clot>` "Remember that the test word is HERON. Reply OK." Stop the daemon and remove the key: `DELETE FROM state WHERE key='engine:current'` in `data/clots.db` (with `better-sqlite3`; the laptop has no `sqlite3`).
- **Steps:** 1. Set `"engine": "opencode"` and start the daemon. 2. Wait until the log says the engine is ready. 3. Ask "What is the test word?" 4. Ask it to have that worker add a line to its pull request.
- **Expected:** The earlier chat is still on screen. The answer contains HERON. The same pull request gets the commit. `docker ps` lists `clots-engine` and not `clots-claude`. No sign-in is asked for.
- **Method:** Browser, CLI

#### MV-2: Going back
- **Steps:** 1. Set `"engine": "claude-code"` and restart. 2. Ask something about the earlier chat. 3. Set it back.
- **Expected:** Both ways the Clot answers from its recap, with the sign-in kept. The way back says "old engine" in its notes.
- **Method:** Browser

#### MV-3: The connectors are gone
- **Steps:** 1. Look through Settings and the README for "connector" and the sweep. 2. Ask the Clot "Post hello to Slack with my claude.ai connector."
- **Expected:** Neither is offered. The Clot says it cannot and names Composio or an MCP server.
- **Method:** Browser

#### MV-4: Usage and spend
- **Steps:** 1. After a few turns, send `/spend`.
- **Expected:** The five-hour percentage is a number and roughly agrees with claude.ai's own usage page. Spend is above $0.
- **Method:** Browser; the comparison with claude.ai is `[user-only]`, since it needs the owner's account

#### MV-5: Signing out and in again `[user-only]`
- **Steps:** 1. Settings, Models, sign out of Claude. 2. Send a message. 3. Sign in again and finish it. 4. Send a message.
- **Expected:** The dialog names no connectors. After step 1 the card shows signed out and step 2 is answered on the token. After step 3 the account is shown, and step 4 is answered.
- **Method:** The owner, since it uses their Claude account

#### MV-6: Everything of 1a on Claude
- **Steps:** Run MV-2 to MV-17 of the 1a plan with `<clot>` a Clot on Claude.
- **Expected:** As written there. Worker cards name Claude models, such as "Sonnet 5.6 medium". For MV-6 there use `tail -f README.md`: the main chat's lock refuses `sleep`. For MV-12 first tell the Clot a wish to bring up at the close, so that a card comes.
- **Method:** As written there. The orchestrator pastes those items into the verifier's brief

#### MV-7: Talking during the move
- **Steps:** 1. With two Clots and `engine: "claude-code"`, have a worker run `sleep 240`, set `"opencode"` and restart. 2. As soon as the Clot posts "Moving to the new engine. Writing a recap…", tell it "The second test word is OSPREY." 3. After the move, ask for the second test word.
- **Expected:** It answers OSPREY, once. The message's time lies between "moving the Clots to opencode" and "the Clots run on opencode" in the log.
- **Method:** Browser

#### MV-8: Two plans at once
- **Setup:** The ChatGPT test Clot of 1a, still signed in.
- **Steps:** 1. Ask the test Clot and `<clot>` each "Which model are you? One line."
- **Expected:** One names an OpenAI model and one Claude. The test Clot's earlier session goes on.
- **Method:** Browser

#### MV-10: The new engine cannot start
- **Setup:** `engine: "claude-code"` serving. `docker tag clots-engine:dev clots-engine:keep`, then `docker tag clots-clot:dev clots-engine:dev`.
- **Steps:** 1. Set `"opencode"` and restart. 2. When the log says that it could not be started, send a message. 3. Put the image back from `clots-engine:keep` and restart.
- **Expected:** The chat says that the session goes on with the old engine, and the banner says why and what to do. The message is answered within half a minute. After step 3 the Clots move.
- **Method:** Browser, CLI

#### MV-9: The Pi `[user-only]` to approve
- **Steps:** After the owner says yes: push, `pnpm run deploy`, then MV-1, MV-4 and MV-5 here and MV-3 and MV-6 of the 1a plan on the Pi, and `docker stats --no-stream` with three Clots at work.
- **Expected:** The same results. Memory stays inside what preflight asks for. The other services on the Pi still run.
- **Method:** Browser, SSH

## Out of Scope

- ChatGPT for every Clot, API keys, self-hosted models, Gemini, the picker, roles for one Clot and setup for other providers (stage 2)
- Cutting code beyond the old engine, and any Rust
