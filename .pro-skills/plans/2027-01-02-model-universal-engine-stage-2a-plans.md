# Model-Universal Engine, Stage 2a (A Plan for Each Clot) Implementation Plan

> **Execution workflow** — Use `pro-skills:executing-plans` for session roles, manual verification, and recording deviations. The executor implements the tasks with TDD and tracks them with the checkboxes.

**Mode:** premium
**Goal:** Any Clot runs on the Claude or the ChatGPT plan, chosen in its composer, and an install with only one of the two works whole.
**Specs:** `.pro-skills/specs/2026-12-30-model-universal-engine-design.md`, stage "Providers", part 2a: sections 6 and 7. Read also the plans of stages 1a and 1b beside this one, whose Key Decisions still hold.
**Architecture:** Which plan a Clot is on moves from one state key that names one Clot to the Clot's own entry in the configuration. Everything that reads "is this the ChatGPT Clot" asks for a plan instead: of a Clot for its main chat, of a worker and a session by the plan kept in its row. Usage, limits and gates are kept for each plan. The web app gets the composer picker, **New Clots use**, and a first setup step that asks for the plan.
**Tech Stack:** as stage 1b.

## Global Constraints

- The old engine is gone (Task 6 of the 1b plan, `7af5bc3`). Where a name here differs from the code, the code is right.
- The main chat never changes model by itself. Only the person changes it.
- A running worker is never moved to another plan.
- A Clot's card, banner or note names the plan and the model that ran ("Astra high"), never only the role.
- No check that guards a permission may get weaker because its model changed.
- Mockups go on the canvas ("Clots Web UI") before each screen is built, in light, dark and phone where the screen has them. The boards marked "Planned · stage 2a" are drawn; bring these in line first: the lines for a running reply and a fresh start (`ModelPickerStates`), who waits after a sign-out (`SettingsPlanSignOut`), the engine's states and "Signed in" (`OnboardingPlanSignIn`), a worker that waits and its second line (`WorkerOtherPlan`), a share for each plan (`SettingsSchedule`), and the banner by plan (`EngineSignedOut`). A board loses its mark when its screen ships.
- No new provider, API key or self-hosted model: that is 2b. Write no abstraction for them beyond what two plans need.
- Live checks may use the owner's two plans. Say what each live suite cost.

## File Map

Paths are inside `apps/daemon/` unless they start at the root.

| File | Responsibility |
|---|---|
| `src/models.ts` | Claude's context windows; the quick-check choice for each plan |
| `src/plans.ts` (new) | Which plan and main model a Clot has, which plans are connected, where a new worker goes |
| `src/config.ts`, `config-store.ts`, `live-config.ts` | `clots[].plan`, `clots[].main`, `newClots`, an optional Claude token |
| `src/engine/chatgpt-clot.ts` | Becomes the one-time move of its state key into the configuration |
| `src/engine/pilot.ts`, `folder.ts`, `events.ts`, `runner.ts`, `sessions.ts` | Both plans always served; folders by plan, kept with the session; what a turn reports goes to its plan |
| `src/engine/ask-model.ts`, `browser/reviewer.ts`, `composio/reviewer.ts` | The reviewer's model by plan |
| `src/usage-meter.ts`, `gates.ts`, `gate-ticker.ts`, `spend.ts` | One meter for each plan |
| `src/clot.ts`, `workers.ts`, `agent/prompts.ts`, `tools.ts` | A change of plan in mid-session, holds by plan, overflow |
| `src/onboarding/script.ts`, `chat.ts`, `snapshot.ts`, `checklist.ts` | The plan step |
| `src/ui-api/routes/models.ts`, `clots.ts`, `packages/ui-api-schemas` | The picker's data and change, connected plans, **New Clots use** |
| `apps/web/components/clots/model-picker.tsx` (new), `composer.tsx`, `chat-view.tsx`, `app-shell.tsx`, `worker-card.tsx`, `settings/*` (Schedule too), `setup/*` | The screens |
| Root: `README.md`, `CLAUDE.md`, `clots.config.example.json`, the canvas | Docs |

## Key Decisions & Gotchas

**A Clot's plan**
- `clots[].plan` is `"claude"` or `"chatgpt"`; `clots[].main` is an optional `{ model, effort }` that the picker writes. Without `main` the Clot follows its plan's `main` role in Settings, so a change there still reaches it. The picker has a first row, "As in Settings", that removes `main`. The picker always writes both together. Saving and the route check `main` with `modelChoice(plan, "main")` of `config.ts`, so a model for workers only (Haiku, Terra) is refused there and not by the picker's list alone. When the file is loaded, a `main` that does not fit or names a model that is gone is left out with a line in the log: it must not stop the daemon.
- A missing `plan` means `claude`, whatever `newClots` says: changing **New Clots use** must move no Clot that exists. Creating a Clot therefore always writes `plan`.
- The state key `engine:chatgpt-clot` is moved once, before any Clot starts: find the Clot as `chatgptClot` does (the old `engineTest` included), give its name to `nameEngineWorkers` and `leaveClaudeCode`, save `plan: "chatgpt"` in its entry, then delete the key. An entry that already has a `plan` wins and the key only goes; so does one of a Clot that is gone. If the save is refused (`save` answers `ok: false`, it does not throw), keep the key and use it for this run. Saving a Clot's model deletes the key too, or the next start undoes the choice.
- The plan changes live. Today `planOf(c.name)` is read once into `ownPlan` when a Clot is made (`startClot` in `daemon.ts`) and decides `onLimit`, `gate`, `held`, `usageRollover`, `onRateLimit` and `onAuthError`; `pilot.runner()` does the same. Ask at each use, and ask the right thing. Only what decides the **next** turn (`gate`, `held`, `usageRollover`, `mainModel`) asks the Clot's plan. What a turn **reports** (a limit, a usage reading, a refused sign-in) belongs to the plan of the model it ran on: `EngineTurn` tells `onRateLimit` and `onAuthError` its plan, and `TurnResult.limit` carries it. One runner serves a Clot's chat and all its workers, so a handler that looks up the Clot would sign ChatGPT out for a refused Claude worker.
- A Clot can edit the configuration through an ask, and `plan`, `main` and `newClots` are the person's. `BLOCKED_KEYS` covers `newClots` alone: `clots` is set whole. In `check()` of `config-edit.ts`, which runs at the proposal and again at the yes, each existing Clot keeps the `plan` and `main` the file has then, whatever the value leaves out; one that names another is refused. An entry that is new, from that tool or by hand, gets `plan: newClots` the first time the daemon sees it.
- Every change of `plan`, `main` and `newClots` goes through `ConfigStore.update`, which plans it on the file as it is when its turn comes, and touches that one Clot: the neighbouring routes save a list read earlier, which would bring back a deleted Clot or lose another choice. A Clot no longer there is a 404.

**A change in mid-session**
- The session stays. OpenCode takes another provider's model for the next prompt of the same session, both ways (spec, section 10). Nothing is recapped.
- `Clot.warm()` returns the newly chosen model when the last turn ran on another plan. That is wrong once both plans are connected: the cache is with the old one until the next turn of the chat. It returns `ranOn` as long as that plan is usable, else what is chosen.
- After a change of plan the old one is pinged once more, when that is next due, so that going back soon finds its cache. Then no ping is sent until a chat turn has run. Side questions and the recap go on `ranOn` as long as it is usable.
- **Usable** is connected, ready and not spent (`Plans.usable`): `pilot.ready` alone says nothing of allowance. `warm`, overflow and the fallback of the quick checks all ask it.
- `nextOn()` keeps a session on its own model when it is too long for the chosen one, by `MODELS[…].window`. Claude's models have none there: give `opus` and `sonnet` 432,000, which is what the engine lists. The picker must say when this happens, or the choice looks broken: the daemon says for each listed model whether the chat would wait (`waits`), and the line "This chat is too long for Astra. It switches with the next session." stands above the composer, where the closing session's note is. No dialog comes before it, since nothing is read again now.
- Such a chat whose own plan is spent or signed out would wait for days, and its recap needs that plan too. It is replaced at once from its last messages (`startAfresh`, 8,000 characters), with a note: "The Claude plan is used up until Friday 17:00 and this chat is too long for Astra, so I'm starting a new session from our last messages." Then `waits` is false.
- The Clot's `main` folder holds `opencode.json` with the plan's search setting and agents' models. It is laid out for the plan of the model a call runs on, never for the one chosen: `sync`, `skill`, `skillName`, `typed`, `agentTools` and `ranks` take the plan, and `EngineFolders` has no `plan(clot)` any more. So a ping or recap after the change leaves it as it was and keeps the old cache; a chat turn on the other plan lays it out anew, once no side call runs in it. ChatGPT brings no web search, so the tool is off there: the system prompt's words on searching must not promise one. Resumed sessions keep their prompt, so this goes in a note with the input of that turn, as `ROLES_NOTE` does, when its plan differs from `ranOn`.
- Workers of both plans can now run for one Clot, but `…/workers` is one folder with one plan's settings. The folder's name therefore always carries the plan, also for the Clot's own, which can change under a running session: `…/workers-claude`, `…/workers-chatgpt`. Sessions that began in `…/workers` keep it: `engine_sessions` gets a `folder`, written when the session is made (old rows: by kind), and every step of a turn uses that one. `FolderKind` stays `main | workers`, with the plan a second part of the name, or the comparisons with `"workers"` in `engine/` turn false unseen and compaction goes off; `EngineHub.turnOf` takes the live turn's folder. The folder swap in the engine's container accepts fixed names only: extend that list, never by a pattern.
- From 50,000 tokens the web app asks before a change of model. The number the dialog shows and the decision both come from `contextTokens` of the session, which the daemon sends with the Clot's state.

**Limits, gates and overflow**
- A worker's plan is the one in its row, never its Clot's and never worked out from the model's name: in 2b Opus can be on a plan or on an API key. `workers` gets a `plan` column and a session's `ranOn` a plan beside the model (`ran_plan`), both filled once from `MODELS` for old rows. `MODELS[…].plan` only checks a choice. `takeUp()` in `runner.ts` compares the provider too, not the model and effort alone. `sharesPlan`, `pausedFor`, `heldByGate`, `heldByEngine`, `holdSpent` and the limit branch of a finished turn in `workers.ts` all go by it. `spent` is keyed by Clot today and becomes `Map<Plan, number>`, with `pausedUntil` and `PAUSE_KEY` folded into it; an old `PAUSE_KEY` is Claude's.
- **A Clot's own pause (`clots.paused_until`) belongs to a plan too**: keep the plan with it (an old one: the Clot's plan at the upgrade). A chat is paused only while the plan of its next turn is spent. Choosing a model of another, usable plan ends the pause at once through the resume path, so that the turn the limit cut off goes on (`queueContinuation`) and waiting events are judged. Choosing back before the reset pauses again. The resume timer does nothing unless its pause is still the one in force.
- A limit met by anything but the plan of the next chat turn marks that plan spent and never pauses the chat: a side question, ping or recap on the plan just left, and a worker on the other plan (`this.d.pause(w.clot, …)` in `finish`). The chat then gets one note that names the worker's plan and its reset, and goes on.
- Signing out of a plan, and signing in again, clears its readings, its `spent` and the pauses it caused, and wakes what waited. `UsageMeter` has no way to clear today; `hub.plan` was emptied.
- `runsOn()` translates a started worker when its Clot changed plan. It stops doing that: a worker keeps what it started with. It is translated only when its plan is no longer connected, and then its card says so. An expired login, a starting daemon and an engine that is down are "connected, not ready": it waits.
- A new worker goes to the other plan when the Clot's is spent or its fullest five-hour or weekly window is at 90% or more (`ROLLOVER_PERCENT`), and the other is connected, ready, not spent and under 90%. Otherwise it is queued as today. Until its first turn a worker is a role and no model: `forWorker` is asked again at each dispatch, and plan, model and reason are written as that turn starts. With both plans spent it runs on whichever is usable first, its Clot's own before the other. That the person named the model is kept in the row, through a restart too.
- A gate is the person's wish to keep the plan free at certain hours, not a shortage. A worker held by a gate stays held and does not go elsewhere.
- An explicit model in `start_session`, when the person's own words ask for it (`namedByUser`), may be of the other plan if that is connected. It is then not moved by overflow.
- Gates read the meter of the main chat's plan for a main chat, and of the worker's plan for a worker. ChatGPT's windows come in `codex.rate_limits` with a length in minutes and a reset in seconds, where the meter has milliseconds (convert at the edge); it has no usage call, so `refresh` is not made for it and `/spend` does not call that a failure. The meter keeps the whole list, for showing and for a refusal that gives no end; those of 300 and 10,080 minutes count, and others are only shown.
- **The lead-in gate reads the five-hour window alone, on either plan.** ChatGPT has one on its free and Plus plans; on Pro, such as the owner's, there is only the weekly one, which decides overflow and holds nothing: a normal week passes any share by its middle. The share is set for each plan: `gates.leadInPercent` becomes `{ claude, chatgpt }`, by default 50 and 60, and a bare number in an older file is Claude's. The windows of the day stay one setting for both, and the scarce hours hold as before. `GateTicker` keeps its last answer for each plan.
- `usageRollover` starts a fresh session when Claude's five-hour window is nearly used up. It stays Claude's alone: on ChatGPT it was not measured to help.
- The engine's state is per plan in the daemon, but not in `engineStateSchema` or the banner, whose words name ChatGPT. The schema gets `plan`, Claude gets `signed-out` too, and the banner names the plan; with the other one connected it adds "Or choose another model below.", on the phone too. A Clot whose chat is on a plan that is not signed in waits; its workers on the other plan go on.

**Quick checks**
- `REVIEWER_MODEL` is Haiku in two files and `AskModel.ready` asks for Claude only. The model becomes the quick check of the plan the calling Clot's turn runs on (Haiku 5.5 low, where both reviewers have `medium` today; GPT-6 Luna low), and when that plan is not ready, of the other. With neither, the reviewers answer nothing and the caller takes its careful default, as today. The user-facing text "Reviewer (Haiku)" names what ran.
- Luna is chosen for its answering time, since a session waits on the check. It is no entry of `MODELS`: it is not offered for chats or workers, and `engineModelOf` takes its ID as it is. It passed `scripts/try-reviewers.ts` (spec, section 6), which asks the labelled cases of both reviewers; run that again for a change of model, effort or rules, with the daemon stopped.
- It is not shown in Settings: what guards permissions is not a preference.

**An install without Claude**
- `secret(env, "CLAUDE_CODE_OAUTH_TOKEN")` makes the daemon refuse to start without the token. It becomes optional. Without it, and with nobody signed in, Claude is simply not connected, and nothing may wait for it: not the engine's readiness, `reviewers`, `readUsage`, `keepFresh` in `beforeTurn`, nor the setup checklist's first item.
- "Connected" means: for Claude, somebody is signed in or there is a token; for ChatGPT, signed in. It is kept in `state` for each plan: a finished sign-in sets it, and only the person's own sign-out clears it (for Claude, with no token left). An install with `chatgpt-account` or the old key starts as connected. Nothing in memory says it: `signedIn` is false at every start.
- The pilot looks for a plan's models quickly only while that plan is connected, or a sign-in to it has just finished. One that is not is `signed-out` at once, with no failure shown and no polling: today's loops ask every 500 ms and every 5 s without end.
- Signing out of the plan that **New Clots use** names sets it to the other when that is connected, else leaves it. The page says so in the sign-out dialog, before. When a plan becomes connected and the one it names is not, it moves to that one: whoever skips setup and signs in to ChatGPT alone would get new Clots on Claude.
- "Go on with the server's token" is said (sign-out dialog, signed-out row, setup card) only for Claude and only with a token.

## Tasks

### Task 1: The plan in the configuration
**Files:** `src/plans.ts` (create), `src/models.ts`, `config.ts`, `config-store.ts`, `live-config.ts`, `config-edit.ts`, `engine/chatgpt-clot.ts`, `engine/pilot.ts`, `daemon.ts`, `onboarding/create.ts`, `clots.config.example.json`, tests beside each
**Interfaces:**
- Produces:
```ts
// plans.ts
class Plans {
  of(clot: string): Plan;                       // clots[].plan, else "claude"
  main(clot: string): ModelChoice;              // clots[].main, else the plan's main role
  connected(): Plan[];                          // in the order claude, chatgpt
  ready(plan: Plan): boolean;
  usable(plan: Plan): boolean;                  // connected, ready and not spent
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
- For MV-8, a test-only `CLOTS_TEST_PREFIX` and `CLOTS_TEST_UI_PORT`, with a warning at start as `CLOTS_TEST_WORKER_WINDOW` gives: the engine's container, both its volumes and the UI API's port are constants today, and `daemon.ts` names `ENGINE_CONTAINER` in seven places. All go by one name.

**Tests (behaviours):**
- An install with `engine:chatgpt-clot` set starts with that Clot on ChatGPT and the key gone; a second start changes nothing
- A configuration that cannot be written keeps the Clot on ChatGPT for this run and tries again at the next
- A change of `newClots` changes no existing Clot
- A kept key does not undo a plan the person chose in between
- `main` of another plan, Haiku and Terra are refused when saved, with the field named; in a file they are left out and the daemon starts
- A Clot's edit of `clots` that leaves `plan` out changes none, also when the person used the picker between the card and the yes; one that names another is refused
- Two choices for two Clots at once are both kept, and one made while a Clot is being deleted does not bring it back
- The daemon starts without `CLAUDE_CODE_OAUTH_TOKEN`, shows no failure for Claude and does not go on asking the engine for it
- A restart with an engine that is slow to come up leaves a plan connected
- ChatGPT signed in alone, after a skipped setup, moves `newClots` to it

**Done when:** `pnpm --filter @clots/daemon test` and `pnpm run typecheck` pass.

- [ ] Task 1 complete

### Task 2: Usage and limits for each plan
**Files:** `src/usage-meter.ts`, `gates.ts`, `gate-ticker.ts`, `engine/events.ts`, `engine/pilot.ts`, `workers.ts`, `clot.ts`, `spend.ts`, `daemon.ts`, tests beside each
**Interfaces:**
- Consumes: `Plans`
- Produces: `meters: Record<Plan, UsageMeter>`; `gateFor(plan: Plan)`; `Workers.onLimit(plan: Plan, resetsAt: number)`

**Build:**
- What a turn reports goes to the plan it ran on, as decided; a pause of a Clot has its plan.
- One `UsageMeter` for each plan over keys of its own; Claude keeps its present keys. `hub.plan` and `claudePlan` go, and a refusal that does not say when it ends reads the plan's meter.
- All holds in `workers.ts` by the worker's plan.
- `/spend` and the usage shown in the app name the plan of each window.

**Tests (behaviours):**
- Claude's limit holds a Claude worker of any Clot and no ChatGPT worker, and the other way round
- A pause kept from before this version still holds Claude's workers after a restart
- A Clot paused on Claude answers the waiting message right after a change to ChatGPT, and goes on with what was cut off, also after a restart; the old timer does not lift a later pause
- A ChatGPT worker that hits its limit leaves its Clot's Claude chat running, with one note; on the same plan it pauses it
- A Claude worker of a ChatGPT Clot with a refused login leaves ChatGPT signed in, and the reverse
- A sign-out and a new sign-in clear the readings and holds of that plan alone
- A ChatGPT window of 300 minutes at the gate's level holds a ChatGPT Clot's unasked work; a weekly one at 99% does not, on either plan
- The share is each plan's own, 60% on ChatGPT where nothing is set; a file with a bare number loads, and the number is Claude's
- A plan with no reading gates nothing

**Done when:** as Task 1.

- [ ] Task 2 complete

### Task 3: Changing a chat's model
**Files:** `src/clot.ts`, `engine/folder.ts`, `container.ts`, `runner.ts`, `sessions.ts`, `agent/prompts.ts`, `ui-api/routes/clots.ts`, `packages/ui-api-schemas`, `tests/engine/contract.test.ts`, tests beside each
**Interfaces:**
- Produces: `PUT /clots/:clot/model` with `{ plan, model, effort } | { follow: true }`, answering `ClotModelView`:
```ts
{ plan: Plan; model: ModelName; effort: Effort; follows: boolean; settings: ModelChoice; ranOn: ModelName | null; running: ModelName | null; contextTokens: number | null; waits: boolean;
  plans: { plan: Plan; ready: boolean; models: { id: ModelName; name: string; effort: Effort; waits: boolean }[] }[] }
```
  `settings` is what "As in Settings" would give, `ranOn` what holds the cache, `running` what answers now. `GET /clots/:clot/model` gives the same. Event `clot.model` with the view. `effort` of a listed model is the `main` role's when it is that role's model, else `medium`.

**Build:**
- The `warm`, `nextOn` and folder decisions above. A turn that runs ends on the model it began with.
- Only connected plans are listed; a model of one that is not is refused with "ChatGPT isn't connected. Sign in under Settings, Models."

**Tests (behaviours):**
- After a change of plan the next message runs on the new model in the same session and knows what was said before (contract suite, both directions, and live once)
- After the change one ping runs on the old model and no second; after the next chat turn pings go on, on the new one
- A session too long for the chosen model, on a spent plan, starts again at once from its last messages and says why
- A session of 420,000 tokens on Sol stays on Sol when Astra is chosen, answers `waits: true`, and its successor runs on Astra
- After a rewind past the change the session still answers
- A recap and a ping after the change leave the folder as it was; the note on searching comes with the first turn on the other plan, and not after a change there and back
- A worker that was alive at the upgrade goes on in its session after an engine restart
- A subagent is held to its own agent file in each of the workers' folders, and workers are still compacted
- The search tool is there on Claude and not on ChatGPT after each change

**Done when:** unit tests pass, and `CLOTS_ENGINE_TESTS=1` with `tests/engine/contract.test.ts` passes on the real images.

- [ ] Task 3 complete

### Task 4: Workers on either plan
**Files:** `src/workers.ts`, `plans.ts`, `models.ts` (`chooseWorker`), `engine/folder.ts`, `agent/prompts.ts`, `tools.ts`, `apps/web/components/clots/worker-card.tsx`, tests beside each
**Interfaces:**
- Consumes: `Plans`, the meters
- Produces: `Plans.forWorker(clot: string): { plan: Plan; why?: "spent" | "nearly" }`; `moved?: { from: Plan; why: "spent" | "nearly" | "signed-out" }` on a worker's row and its card, as it was when its turn began

**Build:**
- Overflow, explicit models across plans, and folders by plan, as decided.
- The card says "On ChatGPT: the Claude plan is used up" or "… is nearly used up", or "you signed out of Claude", on a second line under the title that wraps on a phone: the row itself is one cut line.
- A queued worker that is held says why on that line ("Waiting for the Claude plan, resets at 15:00", "Waiting until scarce hours end"), and the footer counts it as waiting, not as running.
- `start_session` tells the Clot the same.

**Tests (behaviours):**
- With Claude spent and ChatGPT free a new worker runs the same role on ChatGPT; with both spent it waits for whichever is usable first and runs there
- A worker queued while Claude had room and dispatched once it is spent runs on ChatGPT; one whose model the person named waits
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
**Files:** the canvas, `apps/web/components/clots/model-picker.tsx` (create), `composer.tsx`, `chat-view.tsx`, `app-state.tsx`, `app-shell.tsx`, `apps/web/e2e/model-picker.spec.ts` (create), `e2e/fake-daemon.mts`
**Interfaces:** Consumes: `ClotModelView`, `PUT /clots/:clot/model`, `clot.model`
**Build:**
- A quiet button in the composer, before Stop and Send, reading "Opus 5.6 · Low". It opens a popover (a sheet on the phone): "As in Settings", the models under their plans' names, then the effort. shadcn's `Popover` with `Command` (no search box, starting on the current row, which has a check mark). The effort stands outside `Command`, whose Enter would choose a model, as the existing `Segmented`.
- A choice leaves the list open, so that the effort can follow. For the dialog the list closes first, and the focus goes back to the button. Only the answer to the last change sent counts, also against an older `clot.model`.
- The dialog comes when what would result is not `ranOn`, "As in Settings" included: going back before a message was sent asks nothing. A model that `waits` asks nothing.
- A message sent while the Clot works joins that turn and its model. While `running` is not what is chosen, a line says "Opus 5.6 finishes this reply. Astra starts with the next one."
- One line at most stands above the composer for all this: a failed change (`role="alert"`, until the next choice or message), else the running reply, else a chat that is too long.
- From 50,000 tokens another model asks first: title "Switch to GPT-6.3 Astra?", text "This chat holds about 120,000 tokens. Astra reads all of it again with your next message, without a cache, which uses more of your ChatGPT plan.", buttons "Switch" and "Keep Opus 5.6". Only the effort never asks.
- "As in Settings" names what it gives: "As in Settings, Opus 5.6 · Low". Only models with `main` are listed. A connected plan that is not ready stays choosable, with "Starting" beside its name: the message waits for it.
- A failed change is told above the composer, not in a toast, which would cover the button. On a phone the words for a plan that is not connected are the engine banner's: "Sign in on a computer, in Settings › Models."
- `ConfirmDialog` gets a variant whose action is the primary button: switching destroys nothing.
- Hidden while the setup chat runs. Disabled, with its text still shown, while the daemon cannot be reached.
- The button goes by the composer's own width (a container query: a side pane narrows it too): first without the effort, then the short name, "Astra". Its accessible name is always whole. The text keeps the larger part of the row.

**Tests (behaviours):**
- Choosing, the dialog at 50,000 and not at 49,999, "Keep", effort alone, "As in Settings", the line for a chat that waits, there and back without a dialog, and a change during a turn
- A change made in another window shows here without a reload
- Keyboard alone can do all of it, focus returns to the button, and there is no serious accessibility violation in light and dark
- A failed change puts the old choice back and says why

**Done when:** `pnpm run test:e2e model-picker` and the web unit tests pass; the canvas shows each state.

- [ ] Task 6 complete

### Task 7: Settings and setup
**Files:** the canvas, `src/onboarding/*`, `src/ui-api/routes/models.ts`, `apps/web/components/clots/settings/{models,schedule,chatgpt-section,claude-section,settings-skeletons}.tsx`, `setup/{plan,sign-in,index}.tsx`, `apps/web/e2e`, `README.md`, `CLAUDE.md`
**Interfaces:**
- Produces: script step `plan` before `sign-in`, answer `{ step: "plan"; plan: Plan }`; `ModelsPage.newClots` and `connected`

**Build:**
- **New Clots use** at the top of Settings, Models, shown once both plans are connected. It saves with the page's Save button. The page reloads on every sign-in and sign-out and on `config.changed` for `newClots`, and the daemon's own change wins over an edit not yet saved; a plan that is not connected is refused while the other is.
- Settings, Schedule: "Hold when usage reaches" has a row for each connected plan, "Claude" and "ChatGPT", and says for a plan without a five-hour limit: "Your ChatGPT plan has only a weekly limit, which holds nothing." Its skeleton follows.
- The sign-out dialogs say which Clots then wait (three names, then a number), what becomes of that plan's workers, and what new Clots will use. Signing out of Claude where there is a token leaves Claude connected, so there it does not change.
- The ChatGPT section no longer has its `unused` state and names no single Clot.
- Setup's first card: "Hi, I'm your first Clot. Let's get you set up. First, which plan should your Clots run on?", with Claude and ChatGPT as two equal choices, and "You can change this later in Settings, Models." Its answer shows that plan's sign-in card. ChatGPT's uses the code sign-in of Settings, and has the states that Settings shows around it: the engine starting, failed with a retry, and already signed in with Continue, since a phone may reload the page while the person is at OpenAI's. The choice sets `newClots` and the first Clot's `plan`. "Something else" is 2b's and is not shown.
- Until somebody is signed in, the sign-in card has "Use Claude instead" (or ChatGPT): it goes back to the plan step with the other answer.
- A setup under way from before this version goes on at its step: a snapshot with no plan answer has Claude.
- The import's step comes for both plans, since a ChatGPT user can have a Claude Code setup too. After ChatGPT it asks: "Do you also use Claude Code? I can bring over its skills, plugins, rules and memories."
- The checklist's first item is the sign-in of the Clot's plan.
- README: plans, the picker, overflow, what ChatGPT lacks (web search), and the token that is no longer needed. CLAUDE.md: the Models and engine paragraphs.

**Tests (behaviours):**
- A fresh install with ChatGPT alone ends setup, and the first and the project Clot are on ChatGPT
- A restart between the plan step and the sign-in goes on there
- "Use the server's token" is offered only for Claude, and only where there is a token
- A reload between the code and the way back from OpenAI shows who is signed in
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
- **Setup:** A scratch folder with its own `.env` (no `CLAUDE_CODE_OAUTH_TOKEN`), configuration and `data/`, another `intake.port`, `CLOTS_TEST_PREFIX=mv8` and `CLOTS_TEST_UI_PORT=8798`, and Clot names used nowhere else: containers and volumes go by the Clot's name. First check that none of its names is in `docker ps -a` and `docker volume ls`. Without the prefix this removes the owner's running engine and signs in to their volume.
- **Steps:** 1. Start the daemon there and open the app. 2. Choose ChatGPT and sign in with the code. 3. Finish setup with one project. 4. Ask it to start a worker, and to do something that a check looks at. 5. Remove what it made.
- **Expected:** Nothing asks for a Claude sign-in; only the import mentions Claude Code. The chat, the worker, a check, a rewind and `/close` all work. The owner's engine has run on throughout.
- **Method:** `[user-only]` for the code at OpenAI's page; the rest Browser

#### MV-9: Phone and dark theme
- **Steps:** 1. At 375 and 320 px wide open `<clot>` and the picker, also while it works and with three lines typed. 2. Do the same in the dark theme.
- **Expected:** A sheet with rows of at least 44 px; the button shows a whole name, long or short; the text keeps the larger part of the row.
- **Method:** Browser

#### MV-10: The page after a sign-out
- **Steps:** 1. With **New Clots use** on ChatGPT, press Sign out in the ChatGPT section. 2. Read the dialog. 3. Cancel.
- **Expected:** The dialog says that new Clots will use Claude. Cancel changes nothing.
- **Method:** Browser

#### MV-11: A limit on ChatGPT
- **Steps:** Use the ChatGPT plan until it refuses.
- **Expected:** The chat names ChatGPT and the time it resets; Claude's Clots go on.
- **Method:** `[user-only]`: a real limit cannot be made on demand

#### MV-12: Switching off a plan that is used up
- **Setup:** As MV-5, but mark Claude spent until two hours from now and pause `<clot>` for it; note the old values.
- **Steps:** 1. Start the daemon and send `<clot>` "Which model are you?" 2. In the picker choose GPT-6.3 Astra. 3. Send an event to it (a CI run). 4. Choose Opus 5.6. 5. Put the values back.
- **Expected:** Nothing answers at step 1. Right after step 2 Astra answers the waiting message. Step 3 does not pause the chat. Step 4 pauses it again and says until when.
- **Method:** CLI, Browser

## Out of Scope

- API keys, self-hosted servers, Gemini, SuperGrok, GitHub Copilot, "Something else" in setup, and roles overridden for one Clot: stage 2b.
- Web search for a Clot on ChatGPT.
- Moving a running worker, or a main chat by itself, to another plan.
