# Onboarding Stage 3: the scripted onboarding chat — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: pro-skills:executing-plans. This plan gives structure and decisions, not code. You write the implementation (TDD per task). Track tasks with the checkboxes. After all tasks, run the **Manual Verification Checklist** (or hand it to the user if they asked to do it), then fill in **Implementation Notes**.

**Goal:** On a fresh install, the first Clot walks the user through setup in its chat with pre-written messages and cards: sign-in, time zone, what Clots are for, a project Clot, the import, services and an inbox.
**Specs:** `.superpowers/specs/2026-12-01-clots-onboarding-and-import-design.md`, section 5 (this stage), section 2 (what stays outside the chat), 6 (testing). Earlier plans: `2026-12-01-clots-onboarding-stage-1-sign-in.md`, `2026-12-02-clots-onboarding-stage-2-import.md` (read both Implementation Notes).
**Architecture:** A daemon-side state machine (`src/onboarding/script.ts`, pure) decides what to post and where to go next; a thin service (`src/onboarding/chat.ts`) persists it in `state`, posts the messages through `Conversation.post`, takes answers from the widget route and a new `/onboarding` route set, and holds the first Clot's queue and notes until it ends. The web app draws two steps as Claritee widgets (posted as the Clot's own reply) and the rest as app-native `setup` cards that reuse the Sign-in card, New Clot's fields, the Stage 2 picker card and import dialog, and the inbox dialog.
**Tech Stack:** Node + TypeScript daemon (`tsx`), better-sqlite3 (`state` table), zod in `packages/ui-api-schemas`, Claritee (`packages/claritee`), Next.js, vitest, Playwright against `web/e2e/fake-daemon.mts`.

Open Docker Desktop first and check `docker info`.

## Global Constraints

- No model call writes or answers any onboarding message. The configurer behind "Set them up" (Stage 2) is the only model call in the flow.
- Onboarding state lives in `state` under two keys: `onboarding:done` and `onboarding:chat`, one versioned JSON snapshot `{ v: 1, clot, step, gen, card, answers, heldNotes }`. The checklist already uses `onboarding:webhook:<repo>` and `onboarding:push:<repo>`: never clear `onboarding:*` by prefix.
- Only the first Clot (the one recorded in the snapshot's `clot` when onboarding started) is locked. Every other Clot works normally.
- Secrets (`CLOT_GITHUB_TOKEN`, `COMPOSIO_API_KEY`) go only through the onboarding key route, are never posted in chat, logged, or put in a message's `data`.
- Body-less POSTs from the web app pass `body: {}`.
- Keep each file's line endings (`git ls-files --eol`).
- User-facing strings, verbatim (the spec's copy; plan-fixed copy marked *):
  - Welcome: "Hi, I'm your first Clot. Let's get you set up. First, sign me in to your Claude account." · option "Use the server's token for now" with the caption "Signing in is recommended. Without it I can't use your claude.ai connectors or Artifacts, and I run on the server's token instead of your plan's limits. You can sign in later in Settings › General."
  - Time zone: "You're in {zone}, going by your browser. I'll use that for schedules and quiet hours." · Options "That's right" / "Change" · button "Next"*. After "Change": "Which time zone are you in?"* with a Select and "Save"*.
  - What for: "What will you use Clots for? Pick one or both." · "Organize my personal life" / "Automate tech projects" · "Next" · refusal "Pick one or both."
  - Replies: Personal "Great! I'm your home Clot. I'm here to make your life easier, and if I start handling too much, you can always create another Clot." · Projects "Splendid. I'm only here to get a project Clot set up, and you can delete me after." · Both "Both it is. I'll look after your personal life and set up a project Clot for your code."
  - GitHub key: "Your Clots need a GitHub account of their own to push branches and open pull requests. Create one, then a classic token with the repo and workflow scopes." with the steps*: "Sign up for a new GitHub account at github.com/signup, with an email address of its own." / "Signed in as that account, open Settings › Developer settings › Personal access tokens › Tokens (classic) › Generate new token (classic)." / "Tick repo and workflow, generate the token and paste it here." · errors* "GitHub didn't accept this token." · "The token needs the repo and workflow scopes." · "GitHub could not be reached. Check the internet connection."
  - Project card: "What should we call it? Which repository? Invite {account} as a collaborator first." · button "Create"* · New Clot's own field errors and invite text, "Check again" · when `{account}` owns the repository*: "This token is for {account}, who owns this repository. Use a separate account, or Clots will ignore your own pushes and comments." 
  - Project sign-in: "Sign {project Clot} in to Claude too. Each Clot signs in on its own." with the same "Use the server's token for now".
  - Build failure*: "{project Clot} couldn't be set up." with the log and "Try again".
  - Import: "Now let's bring over your Claude Code setup: skills, plugins, rules and memories. I'm going to ask to look into your Claude configuration folder (~/.claude). This is so we can import the configuration." · "Skip".
  - Composio, on the import card before the folder picker when `.env` has no Composio key: "First, a Composio API key lets me connect the services your plugins use."* with the key field, "Save" and "Skip" · "Restarting Clots to add Composio…"* · "Waiting for {project Clot} to finish building first."* · not a service: "Restart Clots to use Composio: `sudo systemctl restart clots` on a Pi, or stop the daemon and run `pnpm run daemon` again."* · after 2 minutes unreachable: "Couldn't reach Clots. Check that the daemon is running."* with "Try again".
  - Services intro (in the dialog's services step during onboarding): "These plugins connect to services. I'll set them up through Composio where it has the service, and as an MCP server otherwise." 
  - Inbox: "Want me to watch an email inbox? I can sort mail and draft replies." · "Connect one" · "Not now".
  - Done: Personal "That's it. Ask me for anything, like replying to an email or filling in a form in my browser." · Projects "Here you go: {project Clot} is ready to become a software factory. You can delete me in Manage Clots." · Both "You're done. You have me for your personal life, and {project Clot} for your project. Ask either of us to do anything."
  - Frozen card outcomes*: "Signed in as {email}" ("Signed in" without an email) · "Uses the server's token" · "Skipped" · "Imported" · "Not now" · "Connected {address}" · "Created {name}"
  - Locks: composer placeholder "Answer above, or skip setup" · header "Skip setup" · confirm "You can do all of this later in Settings" with "Skip setup" / "Keep going"* · after skip "Setup skipped. Everything is in Settings when you want it." · delete "Finish setup first" · a stale answer* "That step is done."

## File Map

Shared
- `packages/ui-api-schemas/src/onboarding.ts` (create, re-exported from `index.ts`): step names, `OnboardingStatus`, answer and key request schemas, the `setup` card data union.
- `packages/ui-api-schemas/src/index.ts` (modify): `"setup"` in the message kinds, `"onboarding.changed"` event.

Daemon
- `src/onboarding/script.ts` (create): pure state machine and message copy (Claritee sources included).
- `src/onboarding/chat.ts` (create): `OnboardingChat`, the service: persistence, posting, answers, locks, end summary. `keys.ts` (key route, Composio restart), `holds.ts` (note and queue holds) and `snapshot.ts` (read, write and migrate `onboarding:chat`) beside it.
- `src/restart.ts` (create): the restart-when-idle helper, out of `daemon.ts`. `src/github-api.ts` (modify: `githubRequest` returns headers). `src/import/service.ts` (modify: summary callback).
- `src/onboarding/github-token.ts` (create): checks a token reads an account and has `repo` and `workflow` scopes.
- `src/onboarding/time-zones.ts` (create): the zone list and `isTimeZone`.
- `src/ui-api/routes/onboarding.ts` (create): `/onboarding` routes.
- `src/ui-api/routes/clots.ts` (modify: widget answers and messages for the onboarding Clot; rewind refusal), `routes/settings.ts` (modify: delete refusal; `timeZone` validated with `isTimeZone`).
- `src/conversation/store.ts`, `conversation.ts` (modify: `"setup"` kind, `setData`, posting with a given message ID, the note hold hook).
- `src/clot.ts` (modify: `held` dep in the drain loop).
- `src/config.ts` (modify: `CLOT_GITHUB_TOKEN` optional), `src/config-store.ts` (modify: `setOnboardingKey`).
- `src/daemon.ts` (modify: wiring; GitHub token read live; restart helper shared with `restartKind`).
- `web/e2e/fake-daemon.mts` (modify: onboarding wiring and a test switch).

Web
- `web/components/clots/setup/` (create): one file per card and an index rendering a `setup` message by `data.card`.
- `web/app/api/d/[...path]/route.ts` (modify: `onboarding` in `AREAS`), `widget-block.tsx` (modify: shows a refused answer), `build-progress.tsx` (modify: heading and "Start over" props), `web/e2e/fake-onboarding.mts` (create).
- `web/components/clots/clot-fields.tsx` (create): name, icon and repository fields with validation and invite text, taken out of `new-clot.tsx`.
- `web/components/clots/key-card.tsx` (create): password field posting to the onboarding key route.
- `web/lib/use-onboarding.ts` (create): status from `GET /onboarding` plus the `onboarding.changed` event, in app state.
- Modify: `new-clot.tsx` (uses `clot-fields.tsx`), `message-list.tsx` (`setup` kind), `chat-view.tsx` (composer lock, "Skip setup"), `composer.tsx` (placeholder prop), `rail.tsx` and `settings/manage-clots.tsx` (delete lock), `import/import-dialog.tsx` and `import/services-step.tsx` (onboarding callbacks and intro), `widget-block.tsx` (withdrawn widgets), `app-state.tsx`.

Docs and design
- `README.md` (Getting started step 5, "Run it on your own computer", `.env` keys), `.env.example` if present, `deploy/setup-pi.sh` (no longer requires `CLOT_GITHUB_TOKEN`), `CLAUDE.md` (an "Onboarding chat" paragraph under Architecture), the "Clots Web UI" mockup canvas.

## Key Decisions & Gotchas

**Script and persistence**
- `script.ts` is pure: `next(state, answer) → { state, posts: Post[] }` and `cardFor(state) → Post`, no I/O. `chat.ts` does I/O. This keeps the per-branch tests fast and makes "restart mid-step" a test of `chat.ts` with a fresh instance over the same `state`.
- Steps: `sign-in` → `time-zone` (→ `time-zone-pick` after "Change") → `what-for` → [`github-key` when no token works] → `project` → `import` → [`inbox`] → `done`. Projects skips `inbox`, Personal skips `github-key` and `project`. The reply of step 4 is posted with the next card, not as a step.
- Start condition: no `onboarding:done`, and the `messages` table is empty (no chat of any Clot has a message). Looking at every chat, not only the first Clot's, keeps an existing install out whose rail was reordered to put a never-messaged Clot first. If any message exists, set `onboarding:done` at once, so an existing install never gets it later, even after a chat is cleared. Record the first Clot's name in the snapshot's `clot` and use that, never `names[0]`, which the rail's reorder changes.
- One snapshot, written whole: every change reads `onboarding:chat`, computes the next snapshot and writes it in the same `store.transaction` as the posts it causes. Card message IDs are deterministic, `onboarding:<step>:<gen>` (as `workers:` and `teach:` IDs are), with `gen` raised on each re-post, so a crash between the write and the post re-posts the same ID (stored once) instead of a second card. The end (done or skip) writes `onboarding:done`, deletes `onboarding:chat`, posts the done copy and the held notes and adds the summary note in one transaction. `snapshot.ts` refuses an unknown `v` by ending onboarding (`onboarding:done`), never by guessing. State and messages share one SQLite database (`store.ts:502`); add `Store.transaction(fn)` over `db.transaction`, and emit the UI events (`message.added`, `message.updated`, `onboarding.changed`) only after it commits.
- Decide before anything can reach the first Clot: build `OnboardingChat` and run the decision (synchronous, store only: write the first snapshot) before `ui.listen` (`daemon.ts:1017`) and before the `startClot` loop (`:1115`). The messages route stores a bubble before its 503, so a "hi" typed during the first boot would otherwise make the chat non-empty and end onboarding; and `Clot.init()` drains (`clot.ts:193`) inside `startClot`. Posting the welcome card can wait until the first Clot runs. `running()`, `held()`, `holdNote()` and `status()` read `state`, never a field `start()` fills in, and `start()` emits `onboarding.changed`.
- All `OnboardingChat` operations (`start`, `answer`, `answerWidget`, `setKey`, `skip`, `onClotReady`) run one at a time on one promise chain, and re-read the snapshot after every await before writing or posting. Otherwise a double "Create" starts two builds (`create.ts` checks the name before its network await), and Skip during an answer leaves a live card under "Setup skipped." A repeat of the same project answer (same name and repo, `answers.project` set) is success, not "taken".
- Module split: `chat.ts` takes a narrow `OnboardingDeps` interface (store, conversation, creator, accounts, config store, live env, clock, fetch); key writing and the Composio restart in `keys.ts`, the note and queue holds in `holds.ts`. `script.ts` returns reason codes (`"stale" | "invalid"`), and the route maps them to 409/400. The restart helper goes in `src/restart.ts`, not `daemon.ts` (already ~1,400 lines).
- Resume: on start with a step stored, withdraw the old card and post it again. Every card is withdrawn the same way, by `setData(id, { ...data, state: "withdrawn" })` + `message.updated`: a Claritee card is a `clot` message with `data: { setup: true, state }`, and `widget-block.tsx` draws a withdrawn one locked, with no values, dimmed under "Replaced below"*. No fake submissions: they would read as the user answering with nothing. The snapshot's `card` holds the live card's ID; answers naming another ID get 409 "That step is done."
- The snapshot's `answers` holds `{ signedIn, zone, use: ("personal"|"projects")[], project?: { name, repo, icon? }, imported?: { importId, summary }, services?: string[], inbox?: boolean }`. Write `project` right after `ClotCreator.create` returns ok, before posting anything, so a restart never asks again.
- `answers.imported` is recorded by a callback from `ImportService.work` when it posts its summary, built from the daemon's own import record (names length- and charset-limited), never by looking up the card's `importId` (jobs live in memory, `import/service.ts:57`, so a restart loses them; the dialog can close while the import runs). The `import` answer accepts an unknown or running `importId`; a summary that lands after the end is a plain note.
- The project Clot after a restart: a failed build lives only in memory and its config entry is removed. On resume and at the end, check `answers.project` is in the config; if not, the build card shows the failure copy and "Try again" calls `ClotCreator.create` again from the stored answer. A project Clot running at start with no secondary sign-in card posted gets one (the boot path has no `onReady`). `doneText` takes the build state: not done → "{project Clot} is still being set up. It will be ready in a few minutes."*; failed or missing → "{project Clot} couldn't be set up. Try again from its card above."* in place of the "ready" sentence.
- End (done or skip): set `onboarding:done`, delete `onboarding:chat`, post the done copy (or the skip line), emit `onboarding.changed`, post the held notes, add one note with `store.addNote(first, summary)` (what was picked, the zone, the project Clot, what was imported, which services), then `kick()` the first Clot. Held notes are capped at 50; past that the oldest are dropped and one line says how many. Skip also withdraws the live card. A secondary sign-in card stays usable after the end: its answers are accepted whether or not onboarding runs, and only freeze it.

**Messages and cards**
- Claritee steps (`time-zone`, `time-zone-pick`, `what-for`) are posted as `clot` messages with blocks, but never through the lint pool: its 500 ms timer includes the worker's cold spawn under tsx (`lint-pool.ts:71-73`), a timeout stores the block `retrying` (`lint-turn.ts:23`) that no turn will repair, the route then refuses every submit (`clots.ts:151`), and the timeout is cached by source (`check.ts:35-47`). On a Pi the time-zone card is the first thing ever linted. Check scripted sources with `createChecker(inlineLint)` and store their blocks `ok`. A unit test lints each source with no errors and asserts every scripted card is stored `ok`.
- A Claritee `flag` takes no value (`packages/claritee/src/lint.ts`), so "Next" cannot be disabled while nothing is picked. The daemon refuses an empty answer with 400 "Pick one or both.", which rejects `onSubmit` and unlocks the widget. Today a rejected submit unlocks silently (`widget.tsx:105`, `widget-block.tsx:27-33`): `WidgetBlockView.onSubmit` must catch the `ApiFailure`, show its text in a `role="alert"` line under the widget until the next submit or edit, and rethrow. On 409 "That step is done." it refetches the message so the widget shows frozen.
- The user's bubble for a scripted widget answer is the human label built by `script.ts` ("Organize my personal life and Automate tech projects", "That's right", "America/New_York"), not the client's "From the widget:" text.
- `Options check` submits its value as the widget runtime writes it (read `web/components/claritee/catalog/inputs.tsx`). Parse in the daemon from `body.widget.values`, never from the text lines.
- The zone list is `Intl.supportedValuesOf("timeZone")`, plus `UTC` and the browser's zone if missing (browsers can return aliases such as `Asia/Calcutta`), with the browser's preselected. Validate with `new Intl.DateTimeFormat("en", { timeZone })` not throwing, which accepts aliases. `isTimeZone` lives in `packages/ui-api-schemas` and Settings' `timeZone` schema uses it too (today only `z.string().min(1)`).
- The browser zone comes in the `sign-in` answer (`zone`, from `Intl.DateTimeFormat().resolvedOptions().timeZone`), which every way past the welcome card sends: signed in, "Continue" and "Use the server's token for now". No separate route and no wait. The daemon keeps it in `answers.zone` only if `isTimeZone`, canonicalised; otherwise the config's zone. It goes into the card's text and source. "That's right" writes `answers.zone`, "Save" the picked one, both through `configStore.save({ timeZone })` (live, no restart).
- The zone Select shows readable labels: each `Item value=<IANA id>` has the text "{city} ({IANA id})" with underscores as spaces ("New York (America/New_York)"), so type-ahead on a city works. The browser's zone first, then the rest in IANA order, which groups them by region.
- App-native cards are a new message kind `setup` (the kind `onboarding` is the setup checklist and stays). `data` is a union by `card`: `sign-in` `{ clot, secondary?: true }`, `github-key` `{}`, `project` `{ account }`, `project-build` `{ clot }`, `import` `{}`, `inbox` `{}`, each plus `state: "live" | "answered" | "withdrawn"` and, when answered, `outcome` (short text shown on the frozen card, e.g. "Signed in as …", "Skipped"). The copy text is the message's `text`; the web draws text and card together.
- The project card reuses New Clot's fields: move the name, icon and repository fields with their `/clots/validate` call and invite text into `clot-fields.tsx` and use it from both. The card's "Create" posts `POST /onboarding/answer { step: "project", name, repo, icon }`; the daemon calls `ClotCreator.create` (no tools, no about) and returns its errors in New Clot's shape, which the fields show inline.
- The project build: right after create, post a `project-build` card for that Clot (not a step, does not block). It reuses `build-progress.tsx` and `POST /clots/:clot/retry`. On a failed build it shows the failure copy, the log and "Try again". A page reloaded after a daemon restart gets no build state from `GET /clots/:clot/build`: show done when the Clot exists in `/clots`. `BuildProgress` gets props for the failure heading and to hide "Start over", so the card has one primary "Try again"; New Clot's retry button becomes "Try again" too.
- A frozen card: `answered` shows its `outcome`; `withdrawn` (a restart re-posted it) is dimmed with "Replaced below"*, never "Skipped", for app-native and Claritee cards alike. Every setup-card button is disabled with a spinner while its request runs. The Sign-in card in a live `sign-in` setup card whose Clot is already signed in on mount (a reload after the code, a sign-in from Settings, a kept volume) shows "Continue"*, which answers `{ signedIn: true }`: `SignInCard` only reports attempts it saw running (`sign-in-card.tsx:54-55`). A failed answer request shows "Try again".
- The project Clot's own sign-in card: posted from `ClotCreator`'s `onReady` path (wrap the daemon's `onReady`) when the ready Clot is `answers.project` and onboarding still runs. It is a `sign-in` card with `secondary: true`, not a step: its answers only freeze it.
- Import: when `status.composio` is false and `.env` has no Composio key, the card first shows the Composio key field (`KeyCard` for `COMPOSIO_API_KEY`) with "Skip"; the folder picker comes once the key is in and the daemon is back, or after "Skip". So the restart happens before the browser holds a scan. Then the card holds `PickerCard` (its `onSkip` exists). `onScanned` opens `ImportDialog` exactly as Settings does. Add to `ImportDialogProps` an optional `onboarding` object `{ onImported(importId), onServices(names) }`; during onboarding the services step shows the intro, and without Composio every row is an MCP row as Stage 2 does. The card answers `{ step: "import", importId?, services: string[] }` when the dialog closes after an import, and `{ step: "import", skipped: true }` on Skip. Closing the dialog without importing leaves the card live. The import summary is a `note` posted by `service.ts`'s `say`: it must not be held (next bullet).
- Notes for the first Clot while onboarding runs are held only when they are about queued work (the event notices from the pipeline and `Clot`'s queue): those paths pass `PostOptions.holdDuringSetup: true`, and `ConversationService`'s optional `holdNote(clot, text) => boolean` dep puts them in the snapshot's `heldNotes` instead of the chat. Everything else posts at once: MCP and Composio sign-in links (`tellServer` → `say`, `daemon.ts:346-371`; a held link expires in ten minutes and a new one is suppressed for an hour), integration results, the import summary. Asks are not held (they live in "Waiting for you" too).
- Queue hold: `Clot` gets a `held?: () => boolean` dep, checked at the top of the drain loop; nothing pending starts a turn while it is true. Ending onboarding calls `kick()`. The connector sweep's `held` (`daemon.ts:1414`) also holds while onboarding runs, or it starts a model session within a minute of the step-1 sign-in.

**Locks**
- `POST /clots/:clot/messages` for the onboarding Clot, in this order: a `body.id` already stored returns `{ message, duplicate: true }`; a `body.widget` naming a card that is not the live one gets 409 "That step is done." (before the existing `hasSubmission` check at `clots.ts:152`); `answerWidget` is split into `check()`, which throws before anything is stored so the widget unlocks, then the bubble and submission are stored and `widgetSubmitted` emitted, then `apply()` writes state and posts the next card, so the answer sits above the reply. All of it runs before the "not running" 503 (the container may still be starting), and `clot.onMessage` is never called. Any other message to that Clot gets 409 "Answer above, or skip setup".
- `DELETE /clots/:clot` for the onboarding Clot: 409 "Finish setup first". Rewind of its chat: 409 with the same text as messages, and the web hides the rewind action there. Clots cannot be renamed (`clots-admin.ts`), so there is no rename to refuse.

**GitHub token**
- `CLOT_GITHUB_TOKEN` becomes optional in `config.ts` (empty string when absent), but `loadConfig` still requires it, naming the key, when any configured Clot has a `repoUrl`: otherwise that Clot's clone fails inside the `startClot` loop and systemd restarts the daemon into the same failure. `ensureContainer` already survives a failed `gh api user` (`container.ts:325-328`). Remove it from what `setup-pi.sh` requires.
- The check builds on `githubRequest` (`src/github-api.ts`, 15 s timeout), extended to return the response headers. The pasted value is trimmed. `GET /user`: 200 with `x-oauth-scopes` split on commas holding exactly `repo` and `workflow` → `{ ok: true, login }` (a substring test takes `public_repo` for `repo`); a `github_pat_` token or a 200 with no scopes header → "This looks like a fine-grained token. Make a classic one under Tokens (classic)."*; 200 with other scopes → "The token needs the repo and workflow scopes."; 401 → "GitHub didn't accept this token."; any other status or no answer → "GitHub could not be reached. Check the internet connection."
- The `github-key` step is decided when what-for is answered, not at daemon start (the Pi's network may not be up at boot). An unreachable GitHub there shows the key card with the network copy and "Check again"*, not the create-an-account steps. The steps list links the pre-filled classic-token page, `https://github.com/settings/tokens/new?scopes=repo,workflow&description=Clots`, in a new tab. The frozen key card reads "Connected as {login}"*. The project card's `{account}` is that login. If the repository's owner is that login, the project card shows the personal-token warning under the repository field (it does not block "Create"): a user who pasted their own token instead of making the account the steps ask for would have Clots drop their pushes and comments as self-caused (`events/github.ts:132-134`).
- The key route writes `.env` through a new `ConfigStore.setOnboardingKey(name, value)`: an allow-list of `CLOT_GITHUB_TOKEN` and `COMPOSIO_API_KEY` in the store itself, `setKey`'s line-break and empty-value checks, at most 512 characters, and `envSnapshot` refreshed as `setKey` does. The general `setKey` still refuses them. Then `liveEnv.reload()`. It is accepted only while onboarding runs and its live card waits for that key (`github-key` for the GitHub token; the `import` card for Composio while `composio` is false and `.env` has no `COMPOSIO_API_KEY`, so a second save cannot restart twice); otherwise 409.
- Reading the GitHub token live: `config.githubToken` is copied by value at about ten places in `daemon.ts`. Remove the field from `Config` and add one `githubToken()` accessor over `LiveEnv`, so the compiler finds every site. On a new token call `SdkRunner.setEnv` on every runner with `sessionEnv` (keeping each Clot's own-login state). Then the project Clot clones with it.

**Composio key during onboarding**
- Composio is wired at daemon start (`composioApi`, `integrationJobs`, the webhook handler...), so a new key needs a restart. It is asked for on the import card, before the folder picker, so nothing in the browser is lost by it. Extract the body of `restartKind`'s `restartWhenIdle` into `src/restart.ts`, which also waits while `ClotCreator.isBuilding` is true for any Clot, and use it from both. When `process.env.INVOCATION_ID` is set (systemd), saving the key answers `{ restart: "auto" }` and the daemon restarts when idle; otherwise `{ restart: "manual" }` and the card shows the manual copy. Onboarding resumes at the `import` step after the restart and re-posts the import card as any resume does; the new card sees `composio: true` and shows the folder picker.
- A Composio key is checked with one read-only Composio API call before it is written; a refusal answers 400 and writes nothing, since a wrong key could afterwards only be fixed over SSH (it is protected in Settings). `OnboardingStatus.composio` means Composio is wired in this process (`composioApi !== undefined`), not that `.env` has the key, so the card does not move on before the restart.
- While the daemon restarts, the import card polls `GET /onboarding` until `composio: true`. A failed poll is not an error: show "Restarting Clots to add Composio…" with a spinner, or the waiting-for-build line while a build holds the restart. "Skip" stays visible. After 2 minutes of failed polls, the unreachable copy with "Try again". If the idle wait gives up (`daemon.ts:585-588`), the status says so and the card shows the manual copy.

**Web status**
- `GET /onboarding` → `OnboardingStatus` `{ running: boolean; clot?: string; step?: Step; card?: string; composio: boolean; restart?: "waiting-build" | "pending" | "gave-up" }`. `use-onboarding.ts` puts it in app state, refreshes on `onboarding.changed` and on reconnect. The composer lock, "Skip setup", the delete locks and the setup cards read it. Add `onboarding` to `AREAS` in `web/app/api/d/[...path]/route.ts`, or every call 404s.
- While the status is still `undefined`, the first Clot's composer renders disabled. When a new live setup card arrives, focus moves to its first control; when onboarding ends, back to the composer.
- "Skip setup" sits outside the header's `max-md:hidden` group (`chat-view.tsx:80`), so a phone has it: with the composer locked it is the only way out.
- The delete lock's reason is visible text, not a tooltip: disabled context-menu items have `pointer-events-none` (`context-menu.tsx:151`) and touch has no hover. A muted "Finish setup first" line under "Delete Clot" in the rail menu, and beside the disabled button in Manage Clots.
- The fake daemon starts with `onboarding:done` set, so the existing e2e specs see no locks. A test route resets it to a fresh onboarding (every chat emptied, state cleared) for the onboarding specs. The onboarding fakes go in `web/e2e/fake-onboarding.mts`, as `fake-import.mts` and `fake-claude-login.mts` do. The web cards go one per file in `web/components/clots/setup/`, picked by an exhaustive `Record` on `data.card`.

## Tasks

### Task 1: Shared schemas and the pure script
**Files:** `packages/ui-api-schemas/src/onboarding.ts` (create), `packages/ui-api-schemas/src/index.ts`, `src/onboarding/script.ts` (create), `src/onboarding/time-zones.ts` (create), `tests/onboarding-script.test.ts`
**Interfaces:**
- Produces: `type Step = "sign-in" | "time-zone" | "time-zone-pick" | "what-for" | "github-key" | "project" | "import" | "inbox" | "done"`; `type Use = "personal" | "projects"`; `OnboardingStatus`; `SetupCard` (the `data` union above); `onboardingAnswerSchema` (discriminated by `step`: `sign-in { signedIn: boolean; zone?: string }`, `import { importId?: string; services: string[]; skipped?: boolean }`, `inbox { connected: boolean }`, `project { name; repo; icon? }`); `onboardingKeySchema { name: "CLOT_GITHUB_TOKEN" | "COMPOSIO_API_KEY"; value }`.
- Produces: `script.ts`: `interface ScriptState { step: Step; answers: Answers }`, `type Post = { kind: "clot"; text: string; widgets?: true } | { kind: "setup"; text: string; data: SetupCard }`, `start(): { state; posts }`, `answer(state, a: ScriptAnswer): { ok: true; state; posts } | { ok: false; reason: "stale" | "invalid"; error: string }`, `cardFor(state): Post | undefined`, `doneText(answers)`, `summaryNote(answers)`. `ScriptAnswer` adds the widget answers `time-zone { choice: "right" | "change" }`, `time-zone-pick { zone }`, `what-for { use: Use[]; token: "works" | "missing" | "unreachable" }` (the service checks the token first), and `github-key { login }` (the service reports a token that works).
- Produces: `time-zones.ts`: `zoneItems(browserZone?: string): { value: string; label: string }[]`; `isTimeZone(zone): boolean` in `packages/ui-api-schemas`.

**Build:**
- All copy from Global Constraints lives here, the Claritee sources included.
- Branch order as in Key Decisions; the step-4 reply is posted together with the next card.
- `answer` refuses a step that is not the current one (409) and an empty `use` (400 "Pick one or both."), and an unknown zone (400 "Pick a time zone from the list.").

**Tests (behaviours):**
- Personal: sign-in → time-zone → what-for → import → inbox → done, with the Personal reply and done copy.
- Projects with a working token: … → project → import → done, no inbox; without one, `github-key` comes before `project`.
- Both: project and inbox both come; done copy names the project Clot.
- "Change" leads to `time-zone-pick`, then to `what-for`.
- An answer for a step other than the current one → 409; empty `use` → 400 and the state is unchanged.
- Each Claritee source lints with no errors (`lint` from `@clots/claritee`).
- Each widget answer's bubble text is the human label; `doneText` with the project build not done or failed gives those variants.
- `isTimeZone` accepts `Europe/Zurich`, `UTC` and `Asia/Calcutta`, refuses `Mars/Base`. `zoneItems` puts the browser's zone first and labels `America/New_York` "New York (America/New_York)".

**Done when:** `pnpm exec vitest run tests/onboarding-script.test.ts` and `pnpm run typecheck` pass.

- [x] Task 1 complete

### Task 2: The onboarding service, holds and locks in the daemon
**Files:** `src/onboarding/chat.ts`, `snapshot.ts`, `holds.ts` (create), `src/conversation/store.ts`, `src/conversation/conversation.ts`, `src/clot.ts`, `src/ui-api/routes/onboarding.ts` (create), `src/ui-api/routes/clots.ts`, `src/ui-api/routes/settings.ts`, `src/import/service.ts` (summary callback), `src/daemon.ts`, `CLAUDE.md`, `tests/onboarding-chat.test.ts`, route tests beside the existing ones
**Interfaces:**
- Consumes: everything from Task 1; `ClotCreator.create`, `ClaudeAccounts.account(clot)`, `Conversation.post`, `Store.getState/setState/addNote`.
- Produces: `class OnboardingChat { decide(): void; start(): Promise<void>; status(): OnboardingStatus; running(clot?: string): boolean; answerWidget: { check(messageId, block, values): Result; apply(...): Promise<void> }; answer(messageId, body): Promise<Result>; skip(): Promise<void>; onClotReady(name): Promise<void>; holdNote(clot, text): boolean }`, with `OnboardingDeps`.
- Produces routes: `GET /onboarding` → `OnboardingStatus`; `POST /onboarding/answer { messageId, ...answer }`; `POST /onboarding/skip {}`. Event `onboarding.changed` with the status.
- Produces: `Store.transaction(fn)`; `ConversationStore.setData(id, data)` emitting `message.updated`; posting with a given ID; `PostOptions.holdDuringSetup?: true`; `ConversationDeps.holdNote?`; `ClotDeps.held?`; `ImportService`'s summary callback.

**Build:**
- Key Decisions under Script and persistence, Messages and cards (daemon side) and Locks.
- `answer` for `sign-in` checks `ClaudeAccounts.account(clot)` when `signedIn` is true and refuses a claim that is not so (400 "Sign-in didn't finish. Try again."), and keeps `zone` as Key Decisions say.
- `answer` for `inbox` with `connected: true` checks an email source now exists in the config.
- `daemon.ts`: `onboarding.decide()` before `ui.listen` and the `startClot` loop; `start()` once the first Clot runs; `onClotReady` from the creator's `onReady`; the sweep's `held`.
- `CLAUDE.md`: an "Onboarding chat" paragraph under Architecture (script vs service, the snapshot, the `setup` kind, the locks, the held notes, the key route), saying that the `onboarding` message kind and `checklist.ts` are the per-Clot setup checklist and the chat is `setup`.

**Tests (behaviours):**
- Fresh state and no message in any chat → the welcome card is posted and `status().running` is true; a message in the first Clot's chat, or only in another Clot's → `onboarding:done` set, nothing posted.
- The decision runs before the UI listens: a message posted during the first boot cannot end onboarding, and a restart mid-onboarding drains nothing for the first Clot.
- A new `OnboardingChat` over the same snapshot (a restart) mid-step withdraws the live card (`state: "withdrawn"`, no submission) and posts it again with the next `gen`; the old card's answer then gets 409. A crash between the snapshot write and the post re-posts the same ID once. An unknown snapshot `v` ends onboarding.
- A widget answer to the live card advances; it is stored above the next card with the human label; a retried `body.id` returns `duplicate`; a stale card's answer gets "That step is done."; the Clot's `onMessage` is never called; a plain message to the first Clot → 409; to another Clot → delivered.
- Every scripted Claritee card is stored with its blocks `ok`, with no lint pool.
- The `sign-in` answer keeps a valid `zone` and falls back to the config's zone for an invalid one; "That's right" writes it.
- Deleting the onboarding Clot → 409 "Finish setup first"; after skip it is allowed (the usual rules).
- While running, a `holdDuringSetup` note for the first Clot is held, and an MCP sign-in link and the import summary are posted at once; after the end the held notes (at most 50, then a count) and the summary note appear, and the drain runs a pending event.
- Skip: the live card is withdrawn, `onboarding:done` set and `onboarding:chat` deleted together, the skip line posted, `onboarding.changed` emitted.
- Two `answer` calls for the project at once start one build; Skip during a pending answer leaves no live card after the skip line.
- The project answer creates the Clot, records `answers.project` before the next post, and returns New Clot's error shape for a taken name; `onClotReady(project)` posts the secondary sign-in card only while running.
- A project build failed and then a restart: the build card shows the failure with "Try again", and the done copy does not call it ready.
- The import answer with an unknown `importId` is accepted; `answers.imported` comes from the service's callback.
- A secondary sign-in card answered after the end freezes it.
- The connector sweep does not run while onboarding runs.

**Done when:** `pnpm test`, `pnpm run typecheck` pass.

- [x] Task 2 complete

### Task 3: Keys in the daemon: the GitHub token and Composio
**Files:** `src/onboarding/github-token.ts`, `keys.ts`, `src/restart.ts` (create), `src/github-api.ts`, `src/config.ts`, `src/config-store.ts`, `src/ui-api/routes/onboarding.ts`, `src/onboarding/create.ts` (the personal-token warning in validation), `src/daemon.ts`, `tests/github-token.test.ts`, `tests/onboarding-keys.test.ts`
**Interfaces:**
- Consumes: Task 2's `OnboardingChat` and routes.
- Produces: `PUT /onboarding/keys/:name { value }` → `{ ok: true; restart?: "auto" | "manual"; login?: string } | { ok: false; error }`; `ConfigStore.setOnboardingKey(name, value)`; `checkGithubToken({ token, fetchFn? }) → { ok: true; login } | { ok: false; kind: "rejected" | "scopes" | "fine-grained" | "unreachable"; message }`; `githubToken()`; `restartWhenIdle` in `src/restart.ts`; the validation's `warning?: string`.

**Build:**
- Key Decisions under GitHub token and Composio key; the what-for answer checks the token before handing `token` to the script.

**Tests (behaviours):**
- Key route: refused when no card waits for that key, after onboarding, and for Composio once `.env` has the key; accepted at `github-key` with a good token (fake fetch) → `githubToken()` and every runner's `GH_TOKEN` updated; a bad token → the 401 copy and nothing written; a value with a line break is refused.
- `checkGithubToken`: 200 with both scopes, 200 with `public_repo, workflow` (refused), a `github_pat_` token, 401, 403, network error; a value with a trailing newline is trimmed.
- What-for with GitHub unreachable → the key card with the network copy and "Check again".
- A Composio key the API refuses writes nothing; `status().composio` is false until Composio is wired; the restart helper waits for a build and reports `waiting-build`, then `gave-up` after its limit.
- `loadConfig` without `CLOT_GITHUB_TOKEN` fails naming it when a Clot has a `repoUrl`, and passes when none has.
- Validating a repository owned by the token's login returns the warning and still allows Create.

**Done when:** `pnpm test`, `pnpm run typecheck` pass.

- [x] Task 3 complete

### Task 4: The web cards, locks and the fake daemon
**Files:** `web/components/clots/setup/*`, `clot-fields.tsx`, `key-card.tsx` (create), `web/lib/use-onboarding.ts` (create), `new-clot.tsx`, `message-list.tsx`, `chat-view.tsx`, `composer.tsx`, `rail.tsx`, `settings/manage-clots.tsx`, `import/import-dialog.tsx`, `import/services-step.tsx`, `app-state.tsx`, `widget-block.tsx`, `build-progress.tsx`, `web/app/api/d/[...path]/route.ts`, `web/e2e/fake-daemon.mts`, `fake-onboarding.mts`, `web/e2e/onboarding.spec.ts` (create), web unit tests
**Interfaces:**
- Consumes: Tasks 2 and 3's routes and event; `SignInCard`, `PickerCard`, `ImportDialog`, `InboxDialog`, `BuildProgress`, `ConfirmDialog`.
- Produces: `<SetupCard message={…} />`; `<ClotFields … />` used by New Clot and the project card; `<KeyCard name onSaved />`; `useOnboarding(): OnboardingStatus | undefined`.

**Build:**
- `setup` messages: text, then the card by `data.card`; a non-live card shows its `outcome` (or "Skipped") and no controls. Follow the UI preferences: one primary button per card, controls in one row of equal height, finished states in green, a spinner for work in progress.
- Sign-in card: `onSignedIn` answers `{ signedIn: true }`; the secondary option is an outline button with the caption under it.
- Chat view for the onboarding Clot: composer disabled with the placeholder, "Skip setup" in the header opening the confirm dialog. Every way past the welcome card sends the browser zone. Rewind hidden there.
- Delete locks in the rail menu and Manage Clots: disabled, with "Finish setup first" as visible text.
- The import card's Composio key step and restart wait, then the picker; the import dialog's `onboarding` prop and services intro (Key Decisions).
- Fake daemon: `OnboardingChat` wired with fakes (sign-in that succeeds on a code, a GitHub check that accepts `ghp_good`, the stub picker as in the Stage 2 specs); starts done; a test route to start fresh.
- Update the "Clots Web UI" mockup canvas (https://claude.ai/artifact/6cEazNWMA5h7eiTedSTuZw) with the onboarding chat: the welcome card, the time-zone and what-for widgets, the GitHub key card, the project card with build progress, the import card with its Composio key step, the inbox card, a card replaced after a restart, the locked composer and "Skip setup". Read the canvas first and follow its conventions.

**Tests (behaviours):**
- e2e Personal: sign in (fake code), "That's right", pick personal, skip the import, "Not now" → done copy; composer enabled afterwards.
- e2e Projects with no token: the key card refuses `ghp_bad`, accepts `ghp_good`; the project card shows a taken name's error inline, then creates; the build card reaches done; the stubbed picker imports one skill; done copy names the project Clot; no inbox card.
- e2e Both with "Change" time zone: the Select saves the picked zone (Settings › General shows it); the inbox card's "Connect one" opens the inbox dialog.
- e2e: "Next" with nothing picked shows "Pick one or both." and the widget stays usable.
- e2e: "Skip setup" → confirm → skip line, composer enabled, delete enabled.
- e2e: reload mid-flow keeps the current card live and earlier cards frozen.
- e2e: the existing specs still pass (fake daemon starts done).
- e2e: reload after the sign-in finished and before the answer → the card shows "Continue", which advances.
- e2e (mobile viewport): "Skip setup" is visible and opens the confirm dialog; the rail's disabled delete shows "Finish setup first" as text.
- e2e: a restart-withdrawn card reads "Replaced below", not "Skipped".
- Unit: a refused widget submit shows its error under the widget and the widget unlocks.
- Unit: `ClotFields` shows the server's errors and the invite text; New Clot unchanged in behaviour.

**Done when:** `pnpm --filter web run typecheck`, `pnpm --filter web run lint`, `pnpm --filter web run test`, `pnpm run test:e2e` pass.

- [x] Task 4 complete

### Task 5: Docs and the live run
**Files:** `README.md`, `.env.example` (if present), `deploy/setup-pi.sh`, `CONTRIBUTING.md` (only if it describes the first start)
**Build:**
- README Getting started: step 5 becomes "open the web app; your first Clot walks you through the rest" for a fresh install, keeping the Settings route for an existing one; `CLOT_GITHUB_TOKEN` optional; a short "Setup chat" section under Using Clots (what it asks, Skip setup, Settings covers it later).
- `setup-pi.sh` no longer lists `CLOT_GITHUB_TOKEN` as missing.
- Then run the Manual Verification Checklist.

**Done when:** the checklist items the executor can run pass and the others are handed to the user.

- [x] Task 5 complete

## Manual Verification Checklist

**Shared setup:** Docker Desktop running, `docker info` ok; `pnpm install`; `pnpm run image`. For a fresh install, back up then move aside `data/` and `clots.config.json`, write a `clots.config.json` from `clots.config.example.json`'s minimal form with one Clot `home` and no repository, keep `.env` with `CLAUDE_CODE_OAUTH_TOKEN`, `GITHUB_WEBHOOK_SECRET`, `CLOTS_UI_SECRET` and the VAPID keys but no `CLOT_GITHUB_TOKEN` and no `COMPOSIO_API_KEY` (save their values). `pnpm run daemon` (background); `CLOTS_DAEMON_URL=http://127.0.0.1:8788 pnpm run web`; open `http://localhost:3000`. Restore `data/`, the config and `.env` when done, and remove the `clot-home` and test project containers and volumes that the run created only if they did not exist before.

#### MV-1: A fresh install starts onboarding
- **Setup:** shared.
- **Steps:** 1. Open `http://localhost:3000/c/home` (or the first Clot's chat).
- **Expected:** the welcome text and the Sign-in card with "Use the server's token for now" and its caption. The composer is disabled with "Answer above, or skip setup". The header shows "Skip setup". No model call in the daemon log.
- **How the executor runs it:** built-in browser.

#### MV-2: An existing install never gets it
- **Setup:** the normal dev `data/` and config.
- **Steps:** 1. Start the daemon. 2. Open any Clot's chat.
- **Expected:** no setup card; `GET /onboarding` (through `/api/d/onboarding`) says `running: false`; `onboarding:done` is set in `state`.
- **How the executor runs it:** browser and `sqlite3`/a node one-liner on `data/`.

#### MV-3: Signing in the first Clot from the chat
- **Steps:** 1. Press "Sign in with Claude". 2. "Open Claude", sign in, copy the code. 3. Paste, "Finish".
- **Expected:** "Signed in as {email}", the card freezes with that outcome, the time-zone message follows.
- **How the executor runs it:** `[user-only]`: a real claude.ai sign-in needs the user's account.

#### MV-4: Using the server's token instead
- **Steps:** 1. On a fresh run, press "Use the server's token for now".
- **Expected:** the card freezes with "Uses the server's token"; the time-zone message follows; Settings › General shows "Not signed in (uses the server's token)".
- **How the executor runs it:** built-in browser.

#### MV-5: Time zone, right and changed
- **Steps:** 1. "That's right", "Next". Check Settings › Schedule/General. 2. On another fresh run, "Change", "Next", pick `America/New_York`, "Save".
- **Expected:** `timeZone` in `clots.config.json` is the browser's zone, then `America/New_York`; the what-for widget follows each time.
- **How the executor runs it:** built-in browser and reading the config file.

#### MV-6: Nothing picked is refused
- **Steps:** 1. At what-for, press "Next" with nothing picked.
- **Expected:** "Pick one or both." shown; the widget stays usable; no step change.
- **How the executor runs it:** built-in browser.

#### MV-7: Projects without a GitHub token
- **Steps:** 1. Pick "Automate tech projects", "Next". 2. Paste `ghp_invalid` in the key card. 3. Paste the saved real `CLOT_GITHUB_TOKEN`.
- **Expected:** the Projects reply; the key card with the three steps as a list; "GitHub didn't accept this token." for the bad one; with the real one the project card appears naming `clots-dot-dev`. `.env` now has `CLOT_GITHUB_TOKEN`; it is not in any message's text or data, nor in the daemon log.
- **How the executor runs it:** built-in browser, `grep` of `.env` and the log, a query of `messages`.

#### MV-8: The project Clot
- **Steps:** 1. In the project card, type `home` as the name. 2. Type `Test`, pick an icon, repository `hacker4ofakind/chess-gpt`, "Create".
- **Expected:** "There is a Clot named home already." inline; then the build card goes cloning → building → starting → done while the import card is already shown; once up, "Sign Test in to Claude too. Each Clot signs in on its own." with its Sign-in card; Test's own chat has the four-step checklist. No personal-token warning under the repository (the token is `clots-dot-dev`'s); with a token of the repository's owner the warning shows and Create still works.
- **How the executor runs it:** built-in browser.

#### MV-9: A failed build does not block
- **Steps:** 1. On a fresh Projects run, create a project Clot with a repository the account can reach, and stop Docker's network or make the clone fail (e.g. rename the image tag in the config before "Create").
- **Expected:** the build card shows "{name} couldn't be set up." with the log and "Try again"; the import card is live regardless; "Try again" after restoring builds it.
- **How the executor runs it:** built-in browser.

#### MV-10: The Composio key on the import card
- **Steps:** 1. At the import card, paste `not-a-key`, "Save". 2. Paste the saved `COMPOSIO_API_KEY`, "Save" (while the project Clot is still building, if the timing allows).
- **Expected (daemon not under systemd):** the bad key is refused and `.env` is unchanged; the good key shows the waiting-for-build line while a build runs, then the manual restart copy naming both commands. Restart the daemon by hand: the import card is replaced (the old one reads "Replaced below") and the new one shows the folder picker with no key field.
- **How the executor runs it:** built-in browser plus restarting the daemon. The `auto` path (systemd) is `[user-only]` on the Pi, or covered by the unit test.

#### MV-11: The import from the chat
- **Setup:** the stub picker script from the Stage 2 checks (temporary file under `web/public`, deleted afterwards) serving a small `.claude` with one skill, one rule, one Service plugin with a URL MCP server.
- **Steps:** 1. "Choose folder". 2. In the dialog, scope the skill to the project Clot, import. 3. Services step.
- **Expected:** the dialog is the Settings one (table, master boxes, scopes include the project Clot); the import summary appears in the first Clot's chat at once (not held); the services step shows the onboarding intro and matches the rows against Composio ("Composio: …" or "MCP server: …").
- **How the executor runs it:** built-in browser with the stub.

#### MV-12: Skip the import
- **Steps:** 1. On a fresh run, "Skip" on the import card.
- **Expected:** frozen "Skipped"; the next step follows.
- **How the executor runs it:** built-in browser.

#### MV-13: Inbox
- **Steps:** 1. Personal run, inbox card "Connect one". 2. Close the dialog without saving. 3. "Not now".
- **Expected:** the inbox dialog opens; after closing, the card is still live; "Not now" ends onboarding with the Personal done copy.
- **How the executor runs it:** built-in browser.

#### MV-14: Done unlocks and the Clot knows
- **Steps:** 1. After done, send `/effort low What did we set up?` to the first Clot.
- **Expected:** composer enabled, "Skip setup" gone; the reply mentions the picks, the zone, the project Clot and the import (from the summary note); held notes from during onboarding (if any) appear after the done message.
- **How the executor runs it:** built-in browser.

#### MV-15: Skip setup
- **Steps:** 1. On a fresh run, at the time-zone step, "Skip setup" → "Keep going" → "Skip setup" → "Skip setup".
- **Expected:** "Keep going" changes nothing; skipping posts "Setup skipped. Everything is in Settings when you want it.", the time-zone widget is withdrawn, the composer works.
- **How the executor runs it:** built-in browser.

#### MV-16: Locks while it runs
- **Steps:** 1. Rail menu on the first Clot. 2. Settings › Manage Clots. 3. `DELETE /clots/home?confirm=home` through `/api/d`. 4. A plain message POST to the first Clot.
- **Expected:** "Delete Clot" disabled with "Finish setup first" in both places; the API answers 409 "Finish setup first" and 409 "Answer above, or skip setup". The project Clot's chat works normally.
- **How the executor runs it:** built-in browser and `fetch` from the page.

#### MV-17: Restart mid-step
- **Steps:** 1. At the what-for step, restart the daemon. 2. Reload the page. 3. Try the old widget's "Next" (from a tab opened before the restart).
- **Expected:** the old widget dimmed with "Replaced below" and no values, a new one below and live; the old tab's submit gets "That step is done."; the flow continues from the new one.
- **How the executor runs it:** built-in browser, two tabs.

#### MV-18: Events wait during onboarding
- **Steps:** 1. While onboarding runs, trigger an event routed to the first Clot (e.g. `POST /webhooks/github` ping replay or the fake tick through the daemon's test path if one exists). 2. Finish onboarding.
- **Expected:** no turn starts during onboarding (no activity rows); after done, the event's turn runs.
- **How the executor runs it:** curl to the intake with a signed payload, browser. If no event can be sent locally, cover it with the unit test and say so.

#### MV-19: Full fresh install end to end in Chrome
- **Steps:** the spec's live run: fresh local install, Both, real sign-in of the first Clot and the project Clot, the real folder picker on this machine's `~/.claude` (pro-skills from GitHub), services, inbox "Not now".
- **Expected:** every step as above; pro-skills is in Settings › Skills and plugins as "Updates automatically".
- **How the executor runs it:** `[user-only]`: real Claude sign-ins and the native folder picker.

#### MV-20: On a phone
- **Steps:** 1. On a fresh run, set the built-in browser to the mobile preset and open the first Clot's chat. 2. Press "Next" at what-for with nothing picked. 3. "Skip setup".
- **Expected:** "Pick one or both." shows under the widget; "Skip setup" is in the header and skips.
- **How the executor runs it:** built-in browser, mobile preset.

#### MV-21: Typing during the first boot
- **Steps:** 1. Fresh setup. Start the daemon and open the first Clot's chat before its container is up. 2. Try to send "hi".
- **Expected:** the composer is disabled (or the send is refused with "Answer above, or skip setup"); once the Clot runs, the welcome card is there and onboarding runs.
- **How the executor runs it:** built-in browser and `fetch` from the page.

## Out of Scope

- A Claritee language change to make flags follow values.
- Rebuilding Composio without a restart.
- Onboarding for existing installs (they use Settings, as Stages 1 and 2 built).
- Anything in spec sections 3 and 4 beyond the callbacks and props named here.

## Implementation Notes
_Filled in by the executor: deviations and why, changed names/interfaces, surprises, notes for the next stage's planner._

## Differences in execution

**Interfaces (Task 1)**
- `start(clot)` and `cardFor(state, clot)` take the Clot's name: the sign-in card's data holds it.
- `ScriptAnswer`: `sign-in` carries the resolved `zone` and the `email`; `what-for` carries `login`; `github-key` is `{ token, login? }`, since "Check again" can also find "missing" or "unreachable"; `inbox` carries `address`. A good result also returns `outcome`. Added `bubbleOf` and `signInOutcome`.
- `Answers` also holds `account` (the GitHub login) and `github` ("missing" or "unreachable"), so a card can be posted again.
- `onboardingAnswerSchema` also takes `{ step: "github-key", check: true }`; the `github-key` card data has `unreachable`; `OnboardingStatus` has `project` (named by the waiting line). New Clot's icon schema moved to the shared package as `newClotIconSchema`.

**Daemon (Tasks 2 and 3)**
- `answerWidget` is one method, `answerWidget({ clot, id, messageId, block, values, at })`, instead of `check` and `apply`: the check, the bubble and the next card are one job on the chain. `OnboardingChat` also has `setKey`, `imported` and `retryProject` (behind `POST /clots/:clot/retry`).
- `Store.inTransaction` already existed and is used; no `Store.transaction` was added. `ConversationService.put` and `setData` return a function that tells the UI after the commit.
- `onboarding:done` holds `{ project? }` as JSON, so a build card can still "Try again" after the end.
- The build card is frozen `answered` once the project Clot comes up, so a Clot deleted later never reads as a failed build.
- A restart between recording the project and posting the next card goes straight on.
- The repository field takes a github.com address as well as `owner/name` (`repoName` in `github-api.ts`), in New Clot too: the spec says "`owner/name` or URL".
- `githubCommentSender` and `inlineCommentReader` take a function for the token.
- `deploy/setup-pi.sh` is unchanged: it never required `CLOT_GITHUB_TOKEN`.
- With no token at all, the repository check now says to add `CLOT_GITHUB_TOKEN` to `.env`, instead of "Replace it under Keys", which refuses this key.
- The Composio key is checked with `toolkitInfo("github")` (`checkComposioKey` in `keys.ts`).

**Web (Task 4)**
- A sign-in card whose Clot is already signed in shows "Continue" alone, without "Use the server's token for now".
- Composio step, "Skip": on the key field, and on the restart-by-hand copy, it goes on to the folder picker. While a restart is coming by itself it skips the import, so the browser never holds a scan when the daemon restarts.
- The phone has no rail and no delete control, so "Finish setup first" is tested at desktop width.
- The fake daemon's reset deletes every message straight from its database.
- `web/lib/import/current.ts` (`fetchImported`) is shared by Settings and the import card; `web/e2e/picker.ts` holds the stubbed folder picker for both specs.
- The web components' unit tests were written after the components, not before.

**Copy the plan does not give**
- The build card's text "Setting up {name}.", the skip dialog's title "Skip setup?", "No inbox is connected yet.", "{n} earlier notices from during setup are not shown.", "Composio didn't accept this key.", "Composio could not be reached. Check the internet connection.", "That isn't a time zone, such as Europe/Zurich.", "What is imported already could not be read."
- While the project Clot is building or failed, the "Both" done copy puts that sentence in place of "Ask either of us to do anything."

**Left for later**
- Settings has no way to set `CLOT_GITHUB_TOKEN`: a user who skips setup, or picks Personal only, adds it to `.env` by hand before making a repository Clot.
- After setup, the scripted answer bubbles can be rewound like any message, which removes the chat from there on.

## Differences after verification

**The account keys in Settings** (spec 5.7; the owner's decision, part of this stage). This replaces "Left for later", item 1, and "protected in Settings" under Key Decisions.
- `CLOT_GITHUB_TOKEN` and `COMPOSIO_API_KEY` are added or replaced under Settings, Integrations, Keys, never removed. `ConfigStore.setKey` and `removeKey` still refuse them.
- `GET /keys` lists both first, set or not (`KeyRow` in the shared schemas: `account`, `restart`, `waitingFor`; `last4` is "" when unset). `PUT /keys/:name` sends them to `SettingsDeps.accountKeys` (`OnboardingChat.saveKey` and `keyRestart`), which uses the setup chat's `OnboardingKeys`, runs on its chain, answers a waiting `github-key` card and emits `onboarding.changed` for the import card.
- `ComposioSetup.wired` is now `key` (the key Composio started with), so a replaced key also waits for a restart; `restartState()` is `pendingRestart()`. Saving the key in force asks for none, and a second save while a restart is awaited starts no second wait.
- `onGithubToken(login)`: the daemon also takes the login as the Clots' GitHub account for self-caused events.
- `ComposioRestart` takes `{ waiting, poll, onSkip? }` and is used by the import card and the Keys section.
- The messages that said to add `CLOT_GITHUB_TOKEN` to `.env` name Settings, Integrations, Keys. `GITHUB_NEW_TOKEN_URL` is in the shared schemas.

**Fixes from the verifier's other observations**
- The what-for widget's source has `gap=2`: its buttons touched.
- Skip marks the live card `skipped`, so it reads "Skipped", not "Replaced below".
- A scripted answer's bubble is stored with `data: { setup: true }`: no rewind button, and the daemon refuses a rewind to it (409). This replaces "Left for later", item 2.
- The `import` answer takes `keySkipped`, stored on the card, so a reload does not ask for the Composio key again.
- `useChatScroll` leaves the end only when the view moves up: a scroll event handled after a card grew stopped the chat following it (the probable cause of a card left below the fold, which was seen once and not reproduced).
- `readableBuildFailure` ignores the "Command failed:" line, whose `--network` read as a network failure (New Clot too).
- A finished build card reads "{name} is set up."; a first Clot still starting shows "Starting {name}. This can take a minute."
- The import summary during setup ends "Your Clots use them from their next session" (`ImportService`'s `settingUp`).
- A service added but not working reaches the summary as "{name} (added, but it didn't start)", "(needs a sign-in)" or "(still starting)".
- A lone "Skip" is outlined; the repository field is not spellchecked.

**Manual checks that read differently now**
- MV-10: `auto` and manual restarts are as before; a skipped key stays skipped over a reload.
- MV-15: the withdrawn card reads "Skipped".
- MV-18: only turns wait. Haiku routing and triage still run for events during setup (spec 5.5); the behaviour is unchanged.

**After the second verification round**
- The web app reads the Clots again on every `clot.build` event: a Clot whose retried build succeeded stayed out of the rail.
- The build card says its own line (`CardProps` has `text`): none once the build failed, where "Setting up {name}." contradicted the failure.
- The note about a new MCP server (`newServerNote` in `src/mcp/hub.ts`) says it was added and that this does not mean it works: during setup it read as a success beside the summary's "didn't start". Not stage 3 code, but what setup's import triggers.
- A service that did not start says why through `readableText`, never the library's message.
- Settings' Integrations and Keys lists show `RowSkeletons` (now in `list-card.tsx`) until loaded; the Keys list said "No key is stored." meanwhile. Key rows give the name the room: their meta column is narrow, and the name has a tooltip.
- `useChatScroll` records where its own jump to the end put the view, so a scroll up before that event is handled still leaves the end.

**From the user's live sitting: the table's ticks decide the services** (spec 4.2, 4.6, 4.7, 5.4; part of this predates the stage, in the importer)
- Why a context7 row had no checkbox: a plugin with MCP servers and nothing else had no box, and the boxes of the other service plugins meant only "Import its skills too". No box governed the servers, so every service was offered, ticked, in the services step.
- Every service plugin row now has a box for the whole plugin (servers and skills), with a line per server. `ImportRow.selectable` is gone, `ImportRows.services` too; `chosenServices` and `fileCount` are in `web/lib/import/rows.ts`; `ScannedService.pluginId` tells two plugins of one name apart.
- `serviceRows(manifest, match, chosen, current)` lists only the chosen plugins' services, with the table's Clot. The services step has no checkboxes or scope selects (`ScopeSelect` is the table's alone).
- The setup chat has no services step (this replaces the services intro, Key Decisions under Messages and cards, and "Services intro" in Global Constraints): `useServiceSetup` with `auto` sets them up under the import's rows, and `ImportDialog` closes itself through `onboarding.onFinished` when nothing is left to show.
- Default ticks: a service plugin starts ticked like any other, except one that would run a command (or off, a name clash, or a snapshot with files).
- MV-11 reads differently: in the setup chat there is no services step; only ticked plugins are set up.

**From the user's live sitting: the public address** (spec 5.8; the owner's decision "Detect, else ask"; part of this predates the stage)
- What failed: finishing a service on a fresh install threw "Set the public address under General settings…" (`src/config.ts`). `publicUrl` had no live handler, so after setting it in Settings the retry connected but Composio's webhook subscription waited for a restart.
- `src/public-address.ts`: `funnelAddress`, `detectAddress`, `fillAddressInFile` (before the first `loadConfig`), `PublicAddress` (`find`, `set`; looks run one at a time) and `tailnetHost`. `GET` and `POST /public-address` (`AddressState`), the web proxy's `public-address` area.
- Shared (`onboarding.ts` in the schemas): `isPlaceholderAddress`, `addressProblem`, `funnelSteps`, `NEEDS_ADDRESS`, the step and card `address` and its answer `{ step: "address", url? | check | skip }`. `ScriptAnswer`'s `what-for` and `github-key` carry `address`; `Answers` holds `address` and `funnel`.
- A tool or sign-in server added with no address to be had is refused 409 with `details.needsAddress`; the services step (`useServiceSetup`: `address`, `giveAddress`) shows `AddressForm`, shared with the setup card.
- Applied live: `LiveTargets.publicUrl` (`Composio.setPublicUrl`, unfinished OAuth logins made again), `webPushSender`'s `subject` is a function, `GET /clots/:clot/onboarding` returns `webhookUrl`. An emptied field in Settings, General is left out of the file.
- `GET /identity` takes the web app's host from Tailscale (`ClotRouteDeps.tailnetHost`). It came from `publicUrl` alone, so with none every page was refused in production (the address card could never be seen), and an address under another name typed into the card would have locked the user out.
- Settings, General reloads on a `config.changed` naming `publicUrl`, so a page left open cannot save the empty address over a found one.

**To confirm with the owner**
- The web app's allowed host now comes from Tailscale's name for the machine, with `publicUrl`'s host only when Tailscale cannot be asked.
- A typed address is saved without a test that it reaches the server.
- Settings, Integrations' connect dialog only says where to set the address; it has no form of its own.
- A server that signed in under an earlier address keeps its tokens; if that sign-in later dies, it may need removing and adding again.

**Not verified**
- `tailscale status` and `tailscale funnel status` as the Pi's `clots` user (no sudo). Check at the next deploy.
- The address card against a real Tailscale with Funnel off (the laptop's Tailscale settings are left alone).

## Differences after review rounds

**CodeRabbit round 1** (spec 4.7, 5.4, 5.5, 5.7, 5.8)
- `fillAddressInFile` reads the file again after asking Tailscale, and `PublicAddress.find` saves through `ConfigStore.update`, so neither writes over an address set meanwhile.
- A typed address with a user name, password, `?` or `#` is refused, and its origin is what is saved.
- `Composio.reconcileWebhook` runs one at a time, each with the address in force at its turn.
- `restartWhenIdle` looks again after the announcement's second, and exits at once from there.
- `answerWidget` stores the bubble and the submission in `advance`'s transaction (`advance`'s `first`; `ConversationService.putUser`).
- `serviceRows` counts a connection only for whom it serves; `Current.tools` carries `clot` and `shared`.
- The setup chat's import asks before closing while files still come in and services are ticked.

**Declined**
- Counting a connection's status in "Already connected": setting a failed one up again would add a second entry beside it. It is reconnected under Settings, Integrations (as before this stage).
- Keeping the import card live after such a close until the file job ends: an accepted import counts as the card's answer (spec 5.4), and the close now asks first.

**CodeRabbit round 2**
- `restartWhenIdle`: once `beforeExit` has announced the restart there is no giving up. Without one (the Composio key), the half hour holds for the wait after the grace second too (round 3).
- `fillAddressInFile` leaves a file that is not a JSON object alone.
- The webhook ordering test holds the first write before the address changes.

**Declined in round 2**
- A Composio write that times out and still lands after a newer one: the SDK call cannot be cancelled, and the daily webhook job puts the address right.
- A hand edit of the file inside the watcher's 300 ms debounce while an address is saved: every `ConfigStore` save works from what it last read.
- A percent-encoded spelling of the example's placeholder as a typed address: not something anyone types.
- Connection status in "Already connected": as in round 1.

