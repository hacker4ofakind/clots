# Model-Universal Engine, Stage 2a (A Plan for Each Clot) Implementation Plan

> **Execution workflow** — Use `pro-skills:executing-plans` for session roles, manual verification, and recording deviations. The executor implements the tasks with TDD and tracks them with the checkboxes.

**Goal:** Any Clot runs on the Claude or the ChatGPT plan, chosen in its composer, and an install with only one of the two works whole.
**Specs:** `.pro-skills/specs/2026-12-30-model-universal-engine-design.md`, stage "Providers", part 2a: sections 6 and 7. Read also the plans of stages 1a and 1b beside this one, whose Key Decisions still hold.
**Architecture:** Which plan a Clot is on moves from one state key that names one Clot to the Clot's own entry in the configuration. Everything that reads "is this the ChatGPT Clot" asks for a plan instead: of a Clot for its main chat, of a worker by the model in its row. Usage, limits and gates are kept for each plan. The web app gets the composer picker, **New Clots use**, and a first setup step that asks for the plan.
**Tech Stack:** as stage 1b.

## Global Constraints

- Do not start before the old engine is removed (Task 6 of the 1b plan). Names and line positions here were read on 2027-01-02, before that removal.
- The main chat never changes model by itself. Only the person changes it.
- A running worker is never moved to another plan.
- A Clot's card, banner or note names the plan and the model that ran ("Astra high"), never only the role.
- No check that guards a permission may get weaker because its model changed.
- Mockups go on the canvas ("Clots Web UI") before each screen is built, in light, dark and phone where the screen has them.
- No new provider, API key or self-hosted model: that is 2b. Write no abstraction for them beyond what two plans need.
- Live checks may use the owner's two plans. Say what each live suite cost.

## File Map

Paths are inside `apps/daemon/` unless they start at the root.

| File | Responsibility |
|---|---|
| `src/models.ts` | Claude's context windows; the quick-check choice for each plan |
| `src/plans.ts` (new) | Which plan and main model a Clot has, which plans are connected, where a new worker goes |
| `src/config.ts`, `config-store.ts`, `live-config.ts` | `clots[].plan`, `clots[].main`, `newClots`, an optional Claude token |
| `src/engine/switch.ts` | Loses `chatgptClot`; the one-time move of its state key into the configuration |
| `src/engine/pilot.ts`, `folder.ts`, `events.ts`, `runner.ts` | Both plans always served; workers' folders by plan; usage windows by plan |
| `src/engine/ask-model.ts`, `browser/reviewer.ts`, `composio/reviewer.ts` | The reviewer's model by plan |
| `src/usage-meter.ts`, `gates.ts`, `gate-ticker.ts`, `spend.ts` | One meter for each plan |
| `src/clot.ts`, `workers.ts`, `agent/prompts.ts`, `tools.ts` | A change of plan in mid-session, holds by plan, overflow |
| `src/onboarding/script.ts`, `chat.ts`, `snapshot.ts`, `checklist.ts` | The plan step |
| `src/ui-api/routes/models.ts`, `clots.ts`, `packages/ui-api-schemas` | The picker's data and change, connected plans, **New Clots use** |
| `apps/web/components/clots/model-picker.tsx` (new), `composer.tsx`, `chat-view.tsx`, `settings/*`, `setup/*` | The screens |
| `scripts/unattended.ts` (new) | The jobs that decide the OpenAI column |
| Root: `README.md`, `CLAUDE.md`, `clots.config.example.json`, the canvas | Docs |

## Key Decisions & Gotchas

**A Clot's plan**
- `clots[].plan` is `"claude"` or `"chatgpt"`; `clots[].main` is an optional `{ model, effort }` that the picker writes. Without `main` the Clot follows its plan's `main` role in Settings, so a change there still reaches it. The picker has a first row, "As in Settings", that removes `main`. A `main` whose model is not of `plan` is refused by the schema; the picker always writes both together.
- A missing `plan` means `claude`, whatever `newClots` says: changing **New Clots use** must move no Clot that exists. Creating a Clot therefore always writes `plan`.
- The state key `engine:chatgpt-clot` is read once: its Clot gets `plan: "chatgpt"` in the configuration and the key is deleted in the same step, before any Clot starts. If the file cannot be written, keep the key, use it for this run and say so in the log. A Clot of that name that no longer exists only loses the key.
- The plan changes live. Today `planOf(c.name)` is read once into `ownPlan` when a Clot is made (`startClot` in `daemon.ts`) and decides `onLimit`, `gate`, `held`, `usageRollover`, `onRateLimit` and `onAuthError`; `pilot.runner()` does the same. Every one has to ask at each use.
- A Clot can edit the configuration through an ask. `plan` and `main` are the person's: refuse them in the Clots' configuration tool, as `projectPublication` is.

**A change in mid-session**
- The session stays. OpenCode takes another provider's model for the next prompt of the same session, both ways (spec, section 10). Nothing is recapped.
- `Clot.warm()` returns the newly chosen model when the last turn ran on another plan. That is wrong once both plans are connected: the cache is with the old one until the next turn of the chat. It returns `ranOn` as long as that plan is ready, else what is chosen.
- `nextOn()` keeps a session on its own model when it is too long for the chosen one, by `MODELS[…].window`. Claude's models have none there: give `opus` and `sonnet` 432,000, which is what the engine lists. The picker must say when this happens, or the choice looks broken: the daemon says for each listed model whether the chat would wait (`waits`), and the line "This chat is too long for Astra. It switches with the next session." stands above the composer, where the closing session's note is. No dialog comes before it, since nothing is read again now.
- The Clot's `main` folder holds `opencode.json` with the plan's search setting and agents' models. It is laid out again before the first turn on the other plan. ChatGPT brings no web search, so the tool is off there: the system prompt's words on searching must not promise one. Resumed sessions keep their prompt, so this goes in a note with the next input, as `ROLES_NOTE` does.
- Workers of both plans can now run for one Clot, but `…/workers` is one folder with one plan's settings. The folder's name therefore always carries the plan, also for the Clot's own, which can change under a running session: `…/workers-claude`, `…/workers-chatgpt`. Sessions that began in `…/workers` keep it, laid out for the plan in their row. The folder swap in the engine's container accepts fixed names only: extend that list.
- From 50,000 tokens the web app asks before a change of model. The number the dialog shows and the decision both come from `contextTokens` of the session, which the daemon sends with the Clot's state.

**Limits, gates and overflow**
- A worker's plan is `MODELS[row.model].plan`, never its Clot's. `sharesPlan`, `pausedFor`, `heldByGate`, `heldByEngine`, `holdSpent` and the limit branch of a finished turn in `workers.ts` all go by it. `spent` is keyed by Clot today and becomes `Map<Plan, number>`, with `pausedUntil` and `PAUSE_KEY` folded into it; an old `PAUSE_KEY` is Claude's.
- `runsOn()` translates a started worker when its Clot changed plan. It stops doing that: a worker keeps what it started with. It is translated only when its plan is no longer connected, and then its card says so.
- A new worker goes to the other plan when the Clot's is spent or its fullest five-hour or weekly window is at 90% or more (`ROLLOVER_PERCENT`), and the other is connected, ready, not spent and under 90%. Otherwise it is queued as today.
- A gate is the person's wish to keep the plan free at certain hours, not a shortage. A worker held by a gate stays held and does not go elsewhere.
- An explicit model in `start_session`, when the person's own words ask for it (`namedByUser`), may be of the other plan if that is connected. It is then not moved by overflow.
- Gates read the meter of the main chat's plan for a main chat, and of the worker's plan for a worker. ChatGPT's windows come in `codex.rate_limits` with a length in minutes; those of 300 and 10,080 minutes are the two the gates know. Others are shown and gate nothing. Only ChatGPT's free and Plus plans have the five-hour window: a Pro plan, such as the owner's, has the weekly one alone, and then that one gates and decides overflow by itself.
- `usageRollover` starts a fresh session when Claude's five-hour window is nearly used up. It stays Claude's alone: on ChatGPT it was not measured to help.
- An engine banner is per plan already (`EngineState` by plan). A Clot whose chat is on a plan that is not signed in waits; its workers on the other plan go on.

**Quick checks**
- `REVIEWER_MODEL` is Haiku in two files and `AskModel.ready` asks for Claude only. The model becomes the quick check of the plan the calling Clot's turn runs on (Haiku 5.5 low, where both reviewers have `medium` today; GPT-6 Luna low), and when that plan is not ready, of the other. With neither, the reviewers answer nothing and the caller takes its careful default, as today. The user-facing text "Reviewer (Haiku)" names what ran.
- Luna is chosen for its answering time, since a session waits on the check. It is no entry of `MODELS`: it is not offered for chats or workers, and `engineModelOf` takes its ID as it is. It passed `scripts/try-reviewers.ts` (spec, section 6), which asks the labelled cases of both reviewers; run that again for a change of model, effort or rules, with the daemon stopped.
- It is not shown in Settings: what guards permissions is not a preference.

**An install without Claude**
- `secret(env, "CLAUDE_CODE_OAUTH_TOKEN")` makes the daemon refuse to start without the token. It becomes optional. Without it, and with nobody signed in, Claude is simply not connected, and nothing may wait for it: not the engine's readiness, `reviewers`, `readUsage`, `keepFresh` in `beforeTurn`, nor the setup checklist's first item.
- "Connected" means: for Claude, somebody is signed in or there is a token; for ChatGPT, signed in. A plan that is connected but not ready (the engine restarts) is still connected.
- Signing out of the plan that **New Clots use** names sets it to the other when that is connected, else leaves it. The page says so in the sign-out dialog, before.

**The OpenAI column**
- Whether Sol and Astra finish work without stopping to ask decides the roles. `scripts/unattended.ts` runs six jobs against a throwaway repository on each of Sol medium, Sol high and Astra high: a bug with a failing test, a feature with tests to write, a rename over many files, a dependency bump with a break, a brief with a detail missing that the code answers, and one whose brief is contradictory (asking is right there). A job passes when its checks pass and it asked only in the last. A role whose choice fails two jobs takes the next one up.

## Tasks

### Task 1: The plan in the configuration
**Files:** `src/plans.ts` (create), `src/models.ts`, `config.ts`, `config-store.ts`, `live-config.ts`, `engine/switch.ts`, `daemon.ts`, `onboarding/create.ts`, the configuration tool in `tools.ts`, `clots.config.example.json`, tests beside each
**Interfaces:**
- Produces:
```ts
// plans.ts
class Plans {
  of(clot: string): Plan;                       // clots[].plan, else "claude"
  main(clot: string): ModelChoice;              // clots[].main, else the plan's main role
  connected(): Plan[];                          // in the order claude, chatgpt
  ready(plan: Plan): boolean;
  newClots(): Plan;
}
export const QUICK: Record<Plan, { id: string; effort: Effort }>;  // models.ts
```
- Configuration: `clots[].plan?`, `clots[].main?: { model, effort }`, `newClots: Plan` (default `"claude"`)

**Build:**
- Replace `chatgptName`, `planOf` and `mainModel` in `daemon.ts` with `Plans`. The pilot serves both plans always.
- Move the state key into the configuration once, as decided above.
- Make the Claude token optional, and let the daemon start with neither plan connected.
- A new Clot gets `plan: newClots()`.

**Tests (behaviours):**
- An install with `engine:chatgpt-clot` set starts with that Clot on ChatGPT and the key gone; a second start changes nothing
- A configuration that cannot be written keeps the Clot on ChatGPT for this run and tries again at the next
- A change of `newClots` changes no existing Clot
- `main` of another plan than `plan` is refused, with the field named
- A Clot's own edit of `plan`, `main` or `newClots` is refused
- The daemon starts without `CLAUDE_CODE_OAUTH_TOKEN`

**Done when:** `pnpm --filter @clots/daemon test` and `pnpm run typecheck` pass.

- [ ] Task 1 complete

### Task 2: Usage and limits for each plan
**Files:** `src/usage-meter.ts`, `gates.ts`, `gate-ticker.ts`, `engine/events.ts`, `engine/pilot.ts`, `workers.ts`, `clot.ts`, `spend.ts`, `daemon.ts`, tests beside each
**Interfaces:**
- Consumes: `Plans`
- Produces: `meters: Record<Plan, UsageMeter>`; `gateFor(plan: Plan)`; `Workers.onLimit(plan: Plan, resetsAt: number)`

**Build:**
- One `UsageMeter` for each plan over keys of its own; Claude keeps its present keys. `hub.plan` and `claudePlan` go, and a refusal that does not say when it ends reads the plan's meter.
- All holds in `workers.ts` by the worker's plan.
- `/spend` and the usage shown in the app name the plan of each window.

**Tests (behaviours):**
- Claude's limit holds a Claude worker of any Clot and no ChatGPT worker, and the other way round
- A pause kept from before this version still holds Claude's workers after a restart
- A ChatGPT window of 300 minutes at the gate's level holds a ChatGPT Clot's unasked work; one of another length does not
- A plan with no reading gates nothing

**Done when:** as Task 1.

- [ ] Task 2 complete

### Task 3: Changing a chat's model
**Files:** `src/clot.ts`, `engine/folder.ts`, `container.ts`, `runner.ts`, `sessions.ts`, `agent/prompts.ts`, `ui-api/routes/clots.ts`, `packages/ui-api-schemas`, `tests/engine/contract.test.ts`, tests beside each
**Interfaces:**
- Produces: `PUT /clots/:clot/model` with `{ model, effort } | { follow: true }`, answering `ClotModelView`:
```ts
{ model: ModelName; effort: Effort; follows: boolean; settings: ModelChoice; contextTokens: number | null; waits: boolean;
  plans: { plan: Plan; ready: boolean; models: { id: ModelName; name: string; effort: Effort; waits: boolean }[] }[] }
```
  `settings` is what "As in Settings" would give. `GET /clots/:clot/model` gives the same. Event `clot.model` with the view. `effort` of a listed model is the `main` role's when it is that role's model, else `medium`.

**Build:**
- The `warm`, `nextOn` and folder decisions above. A turn that runs ends on the model it began with.
- Only connected plans are listed; a model of one that is not is refused with "ChatGPT isn't connected. Sign in under Settings, Models."

**Tests (behaviours):**
- After a change of plan the next message runs on the new model in the same session and knows what was said before (contract suite, both directions, and live once)
- A ping between the change and the next message runs on the old model
- A session of 420,000 tokens on Sol stays on Sol when Astra is chosen, answers `waits: true`, and its successor runs on Astra
- After a rewind past the change the session still answers
- The search tool is there on Claude and not on ChatGPT after each change

**Done when:** unit tests pass, and `CLOTS_ENGINE_TESTS=1` with `tests/engine/contract.test.ts` passes on the real images.

- [ ] Task 3 complete

### Task 4: Workers on either plan
**Files:** `src/workers.ts`, `plans.ts`, `models.ts` (`chooseWorker`), `engine/folder.ts`, `agent/prompts.ts`, `tools.ts`, `apps/web/components/clots/worker-card.tsx`, tests beside each
**Interfaces:**
- Consumes: `Plans`, the meters
- Produces: `Plans.forWorker(clot: string): { plan: Plan; why?: "spent" | "nearly" }`; `movedFrom?: Plan` on a worker's row and its card

**Build:**
- Overflow, explicit models across plans, and folders by plan, as decided.
- The card says "On ChatGPT: the Claude plan is used up" or "… is nearly used up". `start_session` tells the Clot the same.

**Tests (behaviours):**
- With Claude spent and ChatGPT free a new worker runs the same role on ChatGPT; with both spent it is queued for the one that resets first and starts on the Clot's own plan then
- A gate that holds sends no worker elsewhere
- A worker started on Claude goes on there after its Clot moved to ChatGPT, through a restart too
- Signing out of a worker's plan translates it once, and its card says so
- "Use Opus for this" from the person starts an Opus worker for a ChatGPT Clot; the Clot's own wish does not

**Done when:** as Task 1.

- [ ] Task 4 complete

### Task 5: Quick checks and the OpenAI column
**Files:** `src/engine/ask-model.ts`, `browser/reviewer.ts`, `composio/reviewer.ts`, `composio/actions.ts`, `daemon.ts`, the spec (section 6)
**Build:**
- The reviewer's model by plan with the fallback, its cost booked as now, its name in the reason.
- Both live suites have run, and their results are in the spec's section 6: `QUICK` and `DEFAULT_MODELS` stand as written there.

**Tests (behaviours):**
- A ChatGPT Clot's check runs on Luna, and on Haiku while ChatGPT is not ready
- With no plan ready the check gives no answer and the call is asked about

**Done when:** both suites' results are in the spec and the unit tests pass.

- [ ] Task 5 complete

### Task 6: The composer picker
**Files:** the canvas, `apps/web/components/clots/model-picker.tsx` (create), `composer.tsx`, `chat-view.tsx`, `app-state.tsx`, `apps/web/e2e/model-picker.spec.ts` (create), `e2e/fake-daemon.mts`
**Interfaces:** Consumes: `ClotModelView`, `PUT /clots/:clot/model`, `clot.model`
**Build:**
- A quiet button in the composer, before Stop and Send, reading "Opus 5.6 · Low". It opens a popover (a sheet on the phone): "As in Settings", the models under their plans' names, then the effort. shadcn's `Popover` with `Command`, and `ToggleGroup` for the effort.
- From 50,000 tokens another model asks first: title "Switch to GPT-6.3 Astra?", text "This chat holds about 120,000 tokens. Astra reads all of it again with your next message, without a cache, which uses more of your ChatGPT plan.", buttons "Switch" and "Keep Opus 5.6". Only the effort never asks.
- "As in Settings" names what it gives: "As in Settings, Opus 5.6 · Low". Only models with `main` are listed. A connected plan that is not ready stays choosable, with "Starting" beside its name: the message waits for it.
- A failed change is told above the composer, not in a toast, which would cover the button. On a phone the words for a plan that is not connected are the engine banner's: "Sign in on a computer, in Settings › Models."
- `ConfirmDialog` gets a variant whose action is the primary button: switching destroys nothing.
- Hidden while the setup chat runs. Disabled, with its text still shown, while the daemon cannot be reached.
- On a narrow composer the effort is left out of the button before the model's name is cut.

**Tests (behaviours):**
- Choosing, the dialog at 50,000 and not at 49,999, "Keep", effort alone, "As in Settings", the line for a chat that waits
- A change made in another window shows here without a reload
- Keyboard alone can do all of it, focus returns to the button, and there is no serious accessibility violation in light and dark
- A failed change puts the old choice back and says why

**Done when:** `pnpm run test:e2e model-picker` and the web unit tests pass; the canvas shows each state.

- [ ] Task 6 complete

### Task 7: Settings and setup
**Files:** the canvas, `src/onboarding/*`, `src/ui-api/routes/models.ts`, `apps/web/components/clots/settings/{models,chatgpt-section,claude-section,settings-skeletons}.tsx`, `setup/{plan,sign-in,index}.tsx`, `apps/web/e2e`, `README.md`, `CLAUDE.md`
**Interfaces:**
- Produces: script step `plan` before `sign-in`, answer `{ step: "plan"; plan: Plan }`; `ModelsPage.newClots` and `connected`

**Build:**
- **New Clots use** at the top of Settings, Models, shown once both plans are connected. It saves with the page's Save button. The sign-out dialogs say when it changes. Signing out of Claude where there is a token leaves Claude connected, so there it does not change.
- The ChatGPT section no longer has its `unused` state and names no single Clot.
- Setup's first card: "Hi, I'm your first Clot. Let's get you set up. First, which plan should your Clots run on?", with Claude and ChatGPT as two equal choices, and "You can change this later in Settings, Models." Its answer shows that plan's sign-in card. ChatGPT's uses the code sign-in of Settings. The choice sets `newClots` and the first Clot's `plan`. "Something else" is 2b's and is not shown.
- Until somebody is signed in, the sign-in card has "Use Claude instead" (or ChatGPT): it goes back to the plan step with the other answer.
- A setup under way from before this version goes on at its step: a snapshot with no plan answer has Claude.
- The import's step comes for both plans, since a ChatGPT user can have a Claude Code setup too.
- The checklist's first item is the sign-in of the Clot's plan.
- README: plans, the picker, overflow, what ChatGPT lacks (web search), and the token that is no longer needed. CLAUDE.md: the Models and engine paragraphs.

**Tests (behaviours):**
- A fresh install with ChatGPT alone ends setup, and the first and the project Clot are on ChatGPT
- A restart between the plan step and the sign-in goes on there
- "Use the server's token" is offered only for Claude, and only where there is a token
- Signing out of the plan in **New Clots use** moves it, and says so first
- Each page's skeleton still matches its layout (`load-states.spec.ts`)

**Done when:** `pnpm run typecheck && pnpm run lint && pnpm test`, `pnpm run test:e2e --global-timeout=3000000` and the CI run are green.

- [ ] Task 7 complete

## Manual Verification Checklist

**Shared setup:** Docker Desktop running. In the repository: `pnpm install`, `pnpm run image`, then in two terminals `pnpm run daemon` and `CLOTS_DAEMON_URL=http://127.0.0.1:8788 pnpm run web`. Open `http://localhost:3000`. Both plans are signed in on this machine: never sign out of either except where a step says so, and never delete the volumes `clots-claude-home` and `clots-engine-data`. Never send `/memory undo`. `<clot>` is `encryptify`, on Claude; `engine-test` is on ChatGPT.

#### MV-1: The move from the state key
- **Setup:** A `data/clots.db` from before this version with `engine:chatgpt-clot` = `engine-test`.
- **Steps:** 1. Start the daemon. 2. Open `clots.config.json`. 3. Ask `engine-test` "Which model are you?"
- **Expected:** Its entry has `"plan": "chatgpt"`; no other entry changed; the picker reads "GPT-6.3 Astra · Medium".
- **Method:** CLI, Browser

#### MV-2: Changing the plan of a chat keeps what was said
- **Steps:** 1. Tell `<clot>` "The test word is HERON. Reply OK." 2. In the picker choose GPT-6.3 Astra. 3. Ask "What is the test word?" 4. Choose Opus 5.6 and ask again.
- **Expected:** HERON both times, in the same session (no "New session" line). The picker shows each choice at once.
- **Method:** Browser

#### MV-3: The dialog for a long chat
- **Setup:** A chat of over 50,000 tokens (have the Clot read several large files).
- **Steps:** 1. Choose another model. 2. Press "Keep Opus 5.6". 3. Change only the effort. 4. Choose the model again and press "Switch".
- **Expected:** The dialog names the size and the plan. Step 2 changes nothing; step 3 shows no dialog; step 4 switches.
- **Method:** Browser

#### MV-4: Settings reach a Clot that follows them, and no other
- **Steps:** 1. Give `<clot>` a model of its own. 2. In Settings, Models change Claude's main chat effort and save. 3. Look at the pickers of `<clot>` and of another Claude Clot. 4. Choose "As in Settings" in `<clot>`.
- **Expected:** Only the other one changes at step 2; `<clot>` does at step 4.
- **Method:** Browser

#### MV-5: A worker goes to the other plan
- **Setup:** Stop the daemon. With `better-sqlite3`, set Claude's five-hour reading in `state` to 95% with a reset two hours from now; note the old value.
- **Steps:** 1. Start the daemon and ask `<clot>` to have a worker list the repository's top folders, with no commit. 2. Put the reading back.
- **Expected:** The card says "Sol · high" and "On ChatGPT: the Claude plan is nearly used up". The chat itself stays on Claude.
- **Method:** CLI, Browser

#### MV-6: A worker keeps its plan
- **Steps:** 1. Start a worker on `<clot>` that runs `sleep 60` and then reports. 2. Meanwhile choose Astra. 3. After its report, send the worker a follow-up.
- **Expected:** The card says Sonnet 5.6 throughout. A new worker afterwards is on Sol.
- **Method:** Browser

#### MV-7: A new Clot's plan
- **Steps:** 1. Set **New Clots use** to ChatGPT and save. 2. Create the Clot `plan-check` with no repository. 3. Set it back to Claude. 4. Delete `plan-check`.
- **Expected:** `plan-check` is on Astra, also after step 3. No other Clot moved.
- **Method:** Browser

#### MV-8: Setup with ChatGPT alone
- **Setup:** A scratch folder with its own `.env` (no `CLAUDE_CODE_OAUTH_TOKEN`), configuration, `data/`, another `intake.port` and another name for the engine's container and volumes, so that the owner's are not touched.
- **Steps:** 1. Start the daemon there and open the app. 2. Choose ChatGPT and sign in with the code. 3. Finish setup with one project. 4. Ask it to start a worker, and to do something that a check looks at.
- **Expected:** Nothing asks for Claude at any step. The chat, the worker, a check, a rewind and `/close` all work.
- **Method:** `[user-only]` for the code at OpenAI's page; the rest Browser

#### MV-9: Phone and dark theme
- **Steps:** 1. At 390 px wide open `<clot>` and the picker. 2. Do the same in the dark theme.
- **Expected:** A sheet with rows of at least 44 px; the button's model name is whole; the composer keeps its height.
- **Method:** Browser

#### MV-10: The page after a sign-out
- **Steps:** 1. With **New Clots use** on ChatGPT, press Sign out in the ChatGPT section. 2. Read the dialog. 3. Cancel.
- **Expected:** The dialog says that new Clots will use Claude. Cancel changes nothing.
- **Method:** Browser

#### MV-11: A limit on ChatGPT
- **Steps:** Use the ChatGPT plan until it refuses.
- **Expected:** The chat names ChatGPT and the time it resets; Claude's Clots go on.
- **Method:** `[user-only]`: a real limit cannot be made on demand

## Out of Scope

- API keys, self-hosted servers, Gemini, SuperGrok, GitHub Copilot, "Something else" in setup, and roles overridden for one Clot: stage 2b.
- Web search for a Clot on ChatGPT.
- Moving a running worker, or a main chat by itself, to another plan.
