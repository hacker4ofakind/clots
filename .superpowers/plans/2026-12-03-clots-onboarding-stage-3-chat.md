# Onboarding Stage 3: the scripted onboarding chat — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: pro-skills:executing-plans. This plan gives structure and decisions, not code. You write the implementation (TDD per task). Track tasks with the checkboxes. After all tasks, run the **Manual Verification Checklist** (or hand it to the user if they asked to do it), then fill in **Implementation Notes**.

**Goal:** On a fresh install, the first Clot walks the user through setup in its chat with pre-written messages and cards: sign-in, time zone, what Clots are for, a project Clot, the import with its services, and an inbox. The two account keys can be set in Settings, only what is ticked in an import is set up, and the server's public address is read from Tailscale and applied without a restart.
**Specs:** `.superpowers/specs/2026-12-01-clots-onboarding-and-import-design.md`, section 5 (this stage), section 2 (what stays outside the chat), 6 (testing), and the importer's sections 4.2, 4.6 and 4.7. Earlier plans: `2026-12-01-clots-onboarding-stage-1-sign-in.md`, `2026-12-02-clots-onboarding-stage-2-import.md` (read both Implementation Notes).
**Architecture:** A daemon-side state machine (`src/onboarding/script.ts`, pure) decides what to post and where to go next; a thin service (`src/onboarding/chat.ts`) persists it in `state`, posts the messages through `Conversation.post`, takes answers from the widget route and a new `/onboarding` route set, and holds the first Clot's queue and notes until it ends. The web app draws two steps as Claritee widgets (posted as the Clot's own reply) and the rest as app-native `setup` cards that reuse the Sign-in card, New Clot's fields, the Stage 2 picker card and import dialog, and the inbox dialog. Settings writes the two account keys through the same code as the setup chat's cards (`src/onboarding/keys.ts`); `src/public-address.ts` reads the public address from Tailscale for the daemon's start and for whatever needs one later.
**Tech Stack:** Node + TypeScript daemon (`tsx`), better-sqlite3 (`state` table), zod in `packages/ui-api-schemas`, Claritee (`packages/claritee`), Next.js, vitest, Playwright against `web/e2e/fake-daemon.mts`.

Open Docker Desktop first and check `docker info`.

## Global Constraints

- No model call writes or answers any onboarding message. The configurer behind "Set them up" (Stage 2) is the only model call in the flow.
- Onboarding state lives in `state` under two keys: `onboarding:done` and `onboarding:chat`, one versioned JSON snapshot `{ v: 1, clot, step, gen, card, answers, heldNotes }`. The checklist already uses `onboarding:webhook:<repo>` and `onboarding:push:<repo>`: never clear `onboarding:*` by prefix.
- Only the first Clot (the one recorded in the snapshot's `clot` when onboarding started) is locked. Every other Clot works normally.
- Secrets (`CLOT_GITHUB_TOKEN`, `COMPOSIO_API_KEY`) go only through the account key routes (the onboarding one and Settings'), are never posted in chat, logged, or put in a message's `data`. No Clot tool or ask writes them.
- Body-less POSTs from the web app pass `body: {}`.
- Keep each file's line endings (`git ls-files --eol`).
- A change of `publicUrl` applies live: read it from the current config at each use.
- User-facing strings, verbatim (the spec's copy; plan-fixed copy marked *):
  - Welcome: "Hi, I'm your first Clot. Let's get you set up. First, sign me in to your Claude account." · option "Use the server's token for now" with the caption "I recommend signing in. Without it I can't use your claude.ai connectors or Artifacts, and I run on the server's token instead of your plan's limits. You can sign in later in Settings › General." The two buttons share a row, the caption under it.
  - Time zone: "You're in {zone}, going by your browser. I'll use that for schedules and quiet hours." ({zone} is the city alone, "Johannesburg") · Options "That's right" / "Change", side by side · neither picked "Pick one of the two."* · button "Next"*. After "Change": "Which time zone are you in?"* with a Select and "Save"*.
  - What for: "What will you use Clots for? Pick one or both." · "Organize my personal life" / "Automate tech projects" · "Next" · refusal "Pick one or both."
  - Replies: Personal "Great! I'm your home Clot. I'm here to make your life easier, and if I start handling too much, you can always create another Clot." · Projects "Splendid. I'm only here to get a project Clot set up, and you can delete me after." · Both "Both it is. I'll look after your personal life and set up a project Clot for your code."
  - GitHub key: "Your Clots need a GitHub account of their own to push branches and open pull requests. Create one, then a classic token with the repo and workflow scopes." with the steps*: "Sign up for a new GitHub account at github.com/signup, with an email address of its own." / "Signed in as that account, open Settings › Developer settings › Personal access tokens › Tokens (classic) › Generate new token (classic)." (the last words link GitHub's pre-filled token page) / "Tick repo and workflow, generate the token and paste it here." · errors* "GitHub didn't accept this token." · "The token needs the repo and workflow scopes." · "GitHub could not be reached. Check the internet connection."
  - Project card: "What do we call your project Clot? Whichever repository you pick, add {account} as a collaborator first." · button "Create"* · New Clot's own field errors and invite text, "Check again" · when `{account}` owns the repository*: "This token is for {account}, who owns this repository. Use a separate account, or Clots will ignore your own pushes and comments." 
  - Project sign-in: "{project Clot} has to be signed in to Claude as well. Each Clot signs in on its own." with the same "Use the server's token for now".
  - Build card*: "Setting up {project Clot}.", then "{project Clot} is set up."; a failure reads "{project Clot} couldn't be set up." with the log and "Try again". A first Clot still starting: "Starting {name}. This can take a minute."
  - Address card*: "To hear from GitHub, I need this server's public address: the web address under which other services reach it. Tailscale Funnel gives it one.", the steps for what is missing (`funnelSteps`), "Then press Check again. If you already have an address that reaches this server, paste it instead." · field "Public address" · "Save" / "Check again" / "Skip" · "Tailscale still gives no address." · outcomes "Using {address}" / "Skipped" · an address that did not reach this server "That address didn't reach this server." with "Save anyway" · typed-address refusals "Write the whole address, such as https://clots.your-tailnet.ts.net." / "The address must start with https://." / "Leave out the user name and password." / "That is the example's address. Write this server's own." / "Use the address's name, such as clots.your-tailnet.ts.net, not an IP address." / "Leave out anything after the address itself."
  - Where something else needs the address: "…Then press Check again. If you already have an address that reaches this server, paste it instead." (`ADDRESS_THEN`) after the first sentence and `funnelSteps`; the connect dialog's first sentence* "This needs the server's public address first, where other services reach it."
  - Import: "Now let's bring over your Claude Code setup: skills, plugins, rules and memories. I'm going to ask to look into your Claude configuration folder (~/.claude). This is so we can import the configuration." · "Skip".
  - Composio, its own card before the import while Composio is not wired: "A Composio API key lets me connect the services your plugins use."* with the key field, "Save" and "Skip" · "Composio didn't accept this key." / "Composio could not be reached. Check the internet connection."* · "Restarting Clots to add Composio…"* · "Waiting for {project Clot} to finish building first."* · not a service: "Restart Clots to use Composio: `sudo systemctl restart clots` on your server, or stop the daemon and run `pnpm run daemon` again."* · under each of these lines "Skip restart" · after 2 minutes unreachable: "Couldn't reach Clots. Check that the daemon is running."* with "Try again".
  - Folder picker card (Settings too): "Copy this path, press 'Choose folder', and paste the path. Your browser will ask to let this site view those files."
  - Services (Settings' step only; the setup chat has none): "MCP servers from your plugins. What each value holds is only used once and never shown." · "Set them up" / "Done" · a row without an address "Waits for the public address", under "Some of these need this server's public address, where other services reach it."*
  - A service added but not working, as the summary passes it on*: "{name} (added, but it didn't start)" / "(needs a sign-in)" / "(still starting)". The import summary during setup ends "Your Clots use them from their next session"*.
  - Inbox: "Want me to watch an email inbox? I can sort mail and draft replies." · "Connect one" · "Not now".
  - Done: Personal "That's it. Ask me for anything, like replying to an email or filling in a form in my browser." · Projects "Here you go: {project Clot} is ready to become a software factory. You can delete me in Manage Clots." · Both "You're done. You have me for your personal life, and {project Clot} for your project. Ask either of us to do anything." While the project Clot is building or failed, "{project Clot} is still being set up. It will be ready in a few minutes."* or "{project Clot} couldn't be set up. Try again from its card above."* takes the place of the "ready" sentence (Projects) or of "Ask either of us to do anything." (Both).
  - Frozen card outcomes*: "Signed in as {email}" ("Signed in" without an email) · "Uses the server's token" · "Skipped" · "Imported" · "Not now" · "Connected {address}" · "Created {name}" · "Connected as {login}" · "Using {address}" · "Composio added"
  - Locks: composer placeholder "Answer above, or skip setup" · header "Skip setup" · confirm "You can do all of this later in Settings" with "Skip setup" / "Keep going"* · after skip "Setup skipped. Everything is in Settings when you want it." · delete "Finish setup first" · a stale answer* "That step is done." · a rewind to a setup answer* "An answer given during setup can't be rewound."
  - Other*: the skip dialog's title "Skip setup?" · "No inbox is connected yet." · "{n} earlier notices from during setup are not shown." · "That isn't a time zone, such as Europe/Zurich." · "What is imported already could not be read."

## File Map

Shared
- `packages/ui-api-schemas/src/onboarding.ts` (create, re-exported from `index.ts`): step names, time-zone and public-address helpers, `OnboardingStatus`, the `setup` card data union, answer and key schemas, `ONBOARDING_KEYS`, `KeyRow`.
- `packages/ui-api-schemas/src/index.ts` (modify): `"setup"` in the message kinds, `"onboarding.changed"` event.

Daemon
- `src/onboarding/script.ts` (create): pure state machine and message copy (Claritee sources included).
- `src/onboarding/chat.ts` (create): `OnboardingChat`, the service: persistence, posting, answers, keys, locks, end summary. `keys.ts` (`OnboardingKeys`: the two account keys and the Composio restart), `holds.ts` (note and queue holds), `snapshot.ts` (read and write `onboarding:chat`), `github-token.ts` (the token check) and `time-zones.ts` (the zone list) beside it.
- `src/restart.ts` (create): the restart-when-idle helper. `src/public-address.ts` (create): detection from Tailscale and `PublicAddress`.
- `src/ui-api/routes/onboarding.ts`, `public-address.ts` (create). `routes/clots.ts` (widget answers and messages for the onboarding Clot; rewind refusals; `/identity`'s host; the checklist's `webhookUrl`), `routes/clots-admin.ts` (delete refusal, repository addresses), `routes/settings.ts` (account keys; `timeZone`; an emptied `publicUrl`), `routes/integrations.ts` (`needsAddress`).
- `src/conversation/store.ts`, `conversation.ts` (modify: `"setup"` kind, `setData`, `put` and `putUser` for a transaction, the note hold hook).
- `src/clot.ts` (modify: `held` dep in the drain loop). `src/config.ts` (`CLOT_GITHUB_TOKEN` optional), `src/config-store.ts` (`setOnboardingKey`), `src/live-config.ts` (`publicUrl` live).
- `src/github-api.ts` (response headers, `repoName`), `src/events/github-comment.ts`, `review-comments.ts` (take a token function), `src/composio/component.ts` (`setPublicUrl`, one webhook reconcile at a time), `src/push.ts` (`subject` as a function), `src/mcp/hub.ts` (`newServerNote`'s wording), `src/import/service.ts`, `index.ts` (summary callback, the wording during setup), `src/import/services.ts` (`needsAddress`), `src/onboarding/create.ts`, `repo-access.ts`.
- `src/daemon.ts` (modify: wiring; GitHub token read live).

Web
- `web/components/clots/setup/` (create): one file per card (`sign-in`, `github-key`, `address`, `project`, `project-build`, `composio`, `import`, `inbox`), `composio-restart.tsx`, `frame.tsx`, `use-setup-answer.ts` and an `index.tsx` rendering a `setup` message by `data.card`.
- Create: `web/components/clots/integration-dialog/address-step.tsx`, `web/lib/address.ts` (`needsAddress`, `isUnreached`), `web/components/clots/clot-fields.tsx` (name, icon and repository fields with validation and invite text, out of `new-clot.tsx`), `key-card.tsx`, `address-form.tsx`, `chat-refetch.ts`, `use-setup-focus.ts`, `web/lib/use-onboarding.ts`, `web/lib/import/current.ts` (`fetchImported`, shared by Settings and the import card).
- Modify: `new-clot.tsx`, `message-list.tsx`, `chat-view.tsx`, `composer.tsx`, `use-chat-scroll.ts`, `use-chat-stream.ts`, `sign-in-card.tsx`, `chat-parts.tsx`, `integration-dialog/index.tsx`, `web/lib/import/current.ts`, `rail.tsx`, `app-state.tsx`, `widget-block.tsx`, `claritee/widget.tsx`, `build-progress.tsx`, `onboarding-card.tsx`, `list-card.tsx` (`RowSkeletons`), `markdown.tsx`, `settings/{manage-clots,keys,general,integrations,skills,connection-row}.tsx`, `import/{import-dialog,services-step,checklist,picker-card}.tsx`, `web/lib/import/{rows,request,scan}.ts`, `web/app/(app)/layout.tsx`, `web/app/api/d/[...path]/route.ts` (`onboarding` and `public-address` in `AREAS`).
- e2e: `web/e2e/fake-onboarding.mts`, `picker.ts` (the stubbed folder picker), `onboarding.spec.ts`, `account-keys.spec.ts` (create); `fake-daemon.mts`, `fake-import.mts`, `fake-claude-login.mts`, `import.spec.ts`, `new-clot.spec.ts` (modify).

Docs and design
- `README.md`, `.env.example`, `CLAUDE.md`, the "Clots Web UI" mockup canvas. `deploy/setup-pi.sh` needs no change: it does not require `CLOT_GITHUB_TOKEN`.

## Key Decisions & Gotchas

**Script and persistence**
- `script.ts` is pure: `answer(state, a) → { state, posts: Post[] }` and `cardFor(state, clot) → Post`, no I/O. `chat.ts` does I/O. This keeps the per-branch tests fast and makes "restart mid-step" a test of `chat.ts` with a fresh instance over the same `state`.
- Steps: `sign-in` → `time-zone` (→ `time-zone-pick` after "Change") → `what-for` → [`github-key` when no token works] → [`address` when there is no public address] → `project` → [`composio` while Composio is not wired] → `import` → [`inbox`] → `done`. Projects skips `inbox`, Personal skips `github-key`, `address` and `project`. The reply of step 4 is posted with the next card, not as a step.
- Start condition: no `onboarding:done`, and the `messages` table is empty (no chat of any Clot has a message). Looking at every chat, not only the first Clot's, keeps an existing install out whose rail was reordered to put a never-messaged Clot first. If any message exists, set `onboarding:done` at once, so an existing install never gets it later, even after a chat is cleared. Record the first Clot's name in the snapshot's `clot` and use that, never `names[0]`, which the rail's reorder changes.
- One snapshot, written whole: every change reads `onboarding:chat`, computes the next snapshot and writes it in the same `store.transaction` as the posts it causes. Card message IDs are deterministic, `onboarding:<step>:<gen>` (as `workers:` and `teach:` IDs are), with `gen` raised on each re-post, so a crash between the write and the post re-posts the same ID (stored once) instead of a second card. The end (done or skip) writes `onboarding:done`, deletes `onboarding:chat`, posts the done copy and the held notes and adds the summary note in one transaction. `snapshot.ts` refuses an unknown `v` by ending onboarding (`onboarding:done`), never by guessing. `onboarding:done` holds `{ project? }` as JSON, so a build card can still "Try again" after the end. A snapshot whose Clot has left the configuration ends onboarding too. State and messages share one SQLite database: writes go through `Store.inTransaction`, and `ConversationService.put`, `putUser` and `setData` return a function that tells the UI (`message.added`, `message.updated`), called with `onboarding.changed` only after the commit.
- Decide before anything can reach the first Clot: build `OnboardingChat` and run the decision (synchronous, store only: write the first snapshot) before `ui.listen` (`daemon.ts:1017`) and before the `startClot` loop (`:1115`). The messages route stores a bubble before its 503, so a "hi" typed during the first boot would otherwise make the chat non-empty and end onboarding; and `Clot.init()` drains (`clot.ts:193`) inside `startClot`. Posting the welcome card can wait until the first Clot runs. `running()`, `holdNote()` and `status()` read `state`, never a field `start()` fills in, and `start()` emits `onboarding.changed`.
- All `OnboardingChat` operations that change the chat (`start`, `answer`, `answerWidget`, `setKey`, `saveKey`, `retryProject`, `skip`, `onClotReady`) run one at a time on one promise chain, and re-read the snapshot after every await before writing or posting. Otherwise a double "Create" starts two builds (`create.ts` checks the name before its network await), and Skip during an answer leaves a live card under "Setup skipped." A repeat of the same project answer (same name and repo, `answers.project` set) is success, not "taken".
- Module split: `chat.ts` takes a narrow `OnboardingDeps` interface (store, conversation, creator, accounts, config store, public address, live env, `composio: ComposioSetup`, `onGithubToken`, fetch); key writing and the Composio restart in `keys.ts`, the note and queue holds in `holds.ts`. `script.ts` returns reason codes (`"stale" | "invalid"`), mapped to 409/400. The restart helper is in `src/restart.ts`, not `daemon.ts`.
- Resume: on start with a step stored, withdraw the old card and post it again (an `address` step with an address there now, a `project` step whose project is already recorded, and a `composio` step at a start with the key wired go on instead; an `import` card still held back is posted only once nothing holds it). Every card is withdrawn the same way, by `setData(id, { ...data, state: "withdrawn" })` + `message.updated`: a Claritee card is a `clot` message with `data: { setup: true, state }`, and `widget-block.tsx` draws a withdrawn one locked, with no values, dimmed under "Replaced below"*. No fake submissions: they would read as the user answering with nothing. The snapshot's `card` holds the live card's ID; answers naming another ID get 409 "That step is done."
- The snapshot's `answers` holds `{ signedIn, zone, use: ("personal"|"projects")[], account?, github?: "missing"|"unreachable", address?, funnel?: { problem?, port }, signInCard?, project?: { name, repo, icon? }, imported?: { importId, summary }, services?: string[], inbox?: boolean }`: what is needed to post a card again is in it. Write `project` right after `ClotCreator.create` returns ok, before posting anything, so a restart never asks again.
- `answers.imported` is recorded by a callback from `ImportService.work` when it posts its summary, built from the daemon's own import record (names length- and charset-limited), never by looking up the card's `importId` (jobs live in memory, `import/service.ts:57`, so a restart loses them; the dialog can close while the import runs). The `import` answer accepts an unknown or running `importId`; a summary that lands after the end is a plain note.
- The project Clot after a restart: a failed build lives only in memory and its config entry is removed. On resume and at the end, check `answers.project` is in the config; if not, the build card shows the failure copy and "Try again" calls `ClotCreator.create` again from the stored answer. A project Clot running at start with no secondary sign-in card posted gets one (the boot path has no `onReady`). The build card is frozen `answered` once the project Clot comes up, so a Clot deleted later never reads as a failed build. `doneText` takes the build state (`done`, `building`, `failed`) and picks the variant in Global Constraints.
- End (done or skip): set `onboarding:done`, delete `onboarding:chat`, post the done copy (or the skip line), emit `onboarding.changed`, post the held notes, add one note with `store.addNote(first, summary)` (what was picked, the zone, the project Clot, what was imported, which services), then `kick()` the first Clot. Held notes are capped at 50; past that the oldest are dropped and one line says how many. Skip also withdraws the live card, marked `skipped` so it reads "Skipped", not "Replaced below". A secondary sign-in card stays usable after the end: its answers are accepted whether or not onboarding runs, and only freeze it.

**Messages and cards**
- Claritee steps (`time-zone`, `time-zone-pick`, `what-for`) are posted as `clot` messages with blocks, but never through the lint pool: its 500 ms timer includes the worker's cold spawn under tsx (`lint-pool.ts:71-73`), a timeout stores the block `retrying` (`lint-turn.ts:23`) that no turn will repair, the route then refuses every submit (`clots.ts:151`), and the timeout is cached by source (`check.ts:35-47`). On a Pi the time-zone card is the first thing ever linted. Check scripted sources with `createChecker(inlineLint)` and store their blocks `ok`. A unit test lints each source with no errors and asserts every scripted card is stored `ok`. The what-for `Options` has `gap=2`: without it its two buttons touch.
- A Claritee `flag` takes no value (`packages/claritee/src/lint.ts`), so "Next" cannot be disabled while nothing is picked. The daemon refuses an empty answer with 400 "Pick one or both.", which rejects `onSubmit` and unlocks the widget. Today a rejected submit unlocks silently (`widget.tsx:105`, `widget-block.tsx:27-33`): `WidgetBlockView.onSubmit` must catch the `ApiFailure`, show its text in a `role="alert"` line under the widget until the next submit or edit, and rethrow. On 409 "That step is done." it refetches the message so the widget shows frozen.
- The user's bubble for a scripted widget answer is the human label built by `script.ts` ("Organize my personal life and Automate tech projects", "That's right", "New York"), not the client's "From the widget:" text. It is stored with `data: { setup: true }`: it offers no rewind, and the daemon refuses a rewind to it (409), also after setup, since removing it would not bring the question back.
- `Options check` submits its value as the widget runtime writes it (read `web/components/claritee/catalog/inputs.tsx`). Parse in the daemon from `body.widget.values`, never from the text lines. "That's right" / "Change" are `Options switch … gap=2`, side by side; pressing the picked one unpicks it, so "Next" with neither is refused.
- The zone list is `Intl.supportedValuesOf("timeZone")`, plus `UTC` and the browser's zone if missing (browsers can return aliases such as `Asia/Calcutta`), with the browser's preselected. Validate with `new Intl.DateTimeFormat("en", { timeZone })` not throwing, which accepts aliases. `isTimeZone` lives in `packages/ui-api-schemas` and Settings' `timeZone` schema uses it too (today only `z.string().min(1)`).
- The browser zone comes in the `sign-in` answer (`zone`, from `Intl.DateTimeFormat().resolvedOptions().timeZone`), which every way past the welcome card sends: signed in, "Continue" and "Use the server's token for now". No separate route and no wait. The daemon keeps it in `answers.zone` only if `isTimeZone`, canonicalised; otherwise the config's zone. It goes into the card's text and source. "That's right" writes `answers.zone`, "Save" the picked one, both through `configStore.save({ timeZone })` (live, no restart).
- Zones are named by their city alone (`zoneName`, `zoneNames` in `time-zones.ts`: underscores as spaces, "(region)" only when two share a city), in the message, the Select and the bubble, so type-ahead on a city works. The Select lists the browser's zone first and the rest by those names, since the IANA order means nothing with the region hidden. Stored values and the Clot's summary note keep the IANA ID.
- App-native cards are a new message kind `setup` (the kind `onboarding` is the setup checklist and stays). `data` is a union by `card`: `sign-in` `{ clot, secondary?: true }`, `github-key` `{ unreachable?: true }`, `address` `{}`, `project` `{ account }`, `project-build` `{ clot }`, `composio` `{}`, `import` `{}`, `inbox` `{}`, each plus `state: "live" | "answered" | "withdrawn"`, when answered `outcome` (short text shown on the frozen card, e.g. "Signed in as …", "Skipped"), and `skipped: true` on a card withdrawn by "Skip setup". The copy text is the message's `text`; the web draws text and card together, and a card may say its own line instead (`CardProps.text`: the build card shows none once the build failed, and the Composio card drops its words once a restart is awaited).
- A scripted step posted again because more was learned (the GitHub card, the address card) withdraws the earlier card. An answer that finds nothing new keeps the card and is refused with the reason.
- The project card reuses New Clot's fields: move the name, icon and repository fields with their `/clots/validate` call and invite text into `clot-fields.tsx` and use it from both. The card's "Create" posts `POST /onboarding/answer { step: "project", name, repo, icon }`; the daemon calls `ClotCreator.create` (no tools, no about) and returns its errors in New Clot's shape, which the fields show inline. The repository field takes a github.com address as well as `owner/name` (`repoName` in `github-api.ts`), in New Clot too, and is not spellchecked.
- The project build: right after create, post a `project-build` card for that Clot (not a step, does not block). It reuses `build-progress.tsx` and `POST /clots/:clot/retry` (whose route asks `OnboardingChat.retryProject` for a build lost with a restart). On a failed build it shows the failure copy, the log and "Try again". A page reloaded after a daemon restart gets no build state from `GET /clots/:clot/build`: show done when the Clot exists in `/clots`. `BuildProgress` gets props for the failure heading and to hide "Start over", so the card has one primary "Try again"; New Clot's retry button is "Try again" too. The web app reads the Clots again on every `clot.build` event, so a Clot whose retried build succeeded is in the rail. `readableBuildFailure` ignores the "Command failed:" line, whose `--network` reads as a network failure.
- A frozen card: `answered` shows its `outcome`; `withdrawn` (a restart re-posted it) is dimmed with "Replaced below"*, never "Skipped", for app-native and Claritee cards alike. Every setup-card button is disabled with a spinner while its request runs. The Sign-in card in a live `sign-in` setup card whose Clot is already signed in on mount (a reload after the code, a sign-in from Settings, a kept volume) shows "Continue"*, which answers `{ signedIn: true }`: `SignInCard` only reports attempts it saw running (`sign-in-card.tsx:54-55`). A failed answer request shows "Try again". A signed-in card shows "Continue" alone, without "Use the server's token for now". `SignInCard` takes `children`, drawn in the row with "Sign in with Claude"; the row wraps on a phone. A lone "Skip" is outlined.
- The chat follows a card that grows: `useChatScroll` leaves the end only when the view moves up, and records where its own jump to the end put the view, so a scroll up before that event is handled still leaves the end. A scroll event handled after a card grew must not stop the following. It follows what is added too (`MutationObserver`): an error cleared and shown again within one frame leaves the height unchanged, so the `ResizeObserver` stays silent after the browser has moved the view up, and the error sits behind the message box.
- The project Clot's own sign-in card: posted from `ClotCreator`'s `onReady` path (wrap the daemon's `onReady`) when the ready Clot is `answers.project` and onboarding still runs. It is a `sign-in` card with `secondary: true`, not a step: its answers freeze it and let the import's card go out. Its message ID is kept in `answers.signInCard`. The Composio card stays above it: a restart that posts that card again posts a live sign-in card again below it (`onboarding:project-sign-in:<slug>:<gen>`). A retry of a failed build that succeeds after the import card is out puts the sign-in card below it, and is the one way the done copy's "still being set up" is reached.
- Composio before the import: its own step and `composio` card, entered only while Composio is not wired (`what-for` and `project` script answers carry `composio`), so the restart happens before the browser holds a scan. The card holds the key field (`KeyCard` for `COMPOSIO_API_KEY`) with "Skip", or, once a key is saved, the restart note with "Skip restart"; both answer `{ step: "composio", skip: true }`, which calls a coming restart off. A daemon start with the key wired answers the card ("Composio added").
- Import: the card (words and picker) is posted only once the project Clot's sign-in card is answered, or none will come (no project Clot, or it is neither configured nor being built). Until then the step is `import`, `snapshot.card` is the reserved ID with no message, and `OnboardingStatus.card` is absent. `postImport` posts it, from the secondary sign-in's answer, from `onClotReady` and from `OnboardingChat.onClotsChanged()` (a failed build, a change of `clots`), which the daemon calls without awaiting: it runs from a configuration change that an answer under way may be saving. The card holds `PickerCard`, and `onScanned` opens `ImportDialog` as Settings does, with the onboarding Clot first so the summary lands in its chat. `ImportDialogProps` takes an optional `onboarding` object `{ onImported(importId), onServices(names), onFinished() }`. The card answers `{ step: "import", importId?, services: string[] }` when the dialog closes after something was imported or set up, and `{ step: "import", services: [], skipped: true }` on Skip. Closing the dialog without importing leaves the card live; an accepted import counts as the card's answer. The import summary is a `note` posted by `service.ts`'s `say`: it must not be held (next bullets).
- The setup chat has no services step (spec 5.4): `useServiceSetup` with `auto` sets the ticked services up under the import's rows (`SetupServices` in the dialog). The dialog closes itself, through `onboarding.onFinished`, once the import has nothing left to say and every service is set up or only still starting; with no service and no failed row it closes as soon as the import is done. A failed row or service, one that did not start or one that needs a sign-in keeps it open with "Done". Closing with something unfinished asks first, also while the files still come in and ticked services wait.
- Notes for the first Clot while onboarding runs are held only when they are about queued work (the event notices from the pipeline and `Clot`'s queue): those paths pass `PostOptions.holdDuringSetup: true`, and `ConversationService`'s optional `holdNote(clot, text) => boolean` dep puts them in the snapshot's `heldNotes` instead of the chat. Everything else posts at once: MCP and Composio sign-in links (`tellServer` → `say`, `daemon.ts:346-371`; a held link expires in ten minutes and a new one is suppressed for an hour), integration results, the import summary. Asks are not held (they live in "Waiting for you" too).
- Queue hold: `Clot` gets a `held?: () => boolean` dep, checked at the top of the drain loop; nothing pending starts a turn while it is true. Ending onboarding calls `kick()`. The connector sweep's `held` (`daemon.ts:1414`) also holds while onboarding runs, or it starts a model session within a minute of the step-1 sign-in.

**Locks**
- `POST /clots/:clot/messages` for the onboarding Clot, in this order: a `body.id` already stored returns `{ message, duplicate: true }`; a `body.widget` naming a card that is not the live one gets 409 "That step is done." (before the existing `hasSubmission` check at `clots.ts:152`); `answerWidget` is one job on the chain: everything that can refuse comes before anything is stored, so a refused widget unlocks, and the bubble, the submission and the next card are written in the one transaction that advances the state, the answer above the reply. All of it runs before the "not running" 503 (the container may still be starting), and `clot.onMessage` is never called. Any other message to that Clot gets 409 "Answer above, or skip setup".
- `DELETE /clots/:clot` for the onboarding Clot: 409 "Finish setup first". Rewind of its chat: 409 with the same text as messages, and the web hides the rewind action there. Clots cannot be renamed (`clots-admin.ts`), so there is no rename to refuse.

**GitHub token and the account keys**
- `CLOT_GITHUB_TOKEN` is optional in `config.ts` (empty string when absent), but `loadConfig` still requires it, naming `.env`, when any configured Clot has a `repoUrl`: otherwise that Clot's clone fails inside the `startClot` loop and systemd restarts the daemon into the same failure. The daemon does not start then, so there is no Settings page to point at. `ensureContainer` already survives a failed `gh api user`. A repository check with no token at all says to add it under Settings, Integrations, Keys.
- The check (`github-token.ts`) builds on `githubRequest` (`src/github-api.ts`, 15 s timeout), which returns the response headers. The pasted value is trimmed, and a value no header can carry is refused as not accepted. `GET /user`: 200 with `x-oauth-scopes` split on commas holding both `repo` and `workflow` → `{ ok: true, login }` (a substring test takes `public_repo` for `repo`); a `github_pat_` token or a 200 with no scopes header → "This looks like a fine-grained token. Make a classic one under Tokens (classic)."*; 200 with other scopes → "The token needs the repo and workflow scopes."; 401 → "GitHub didn't accept this token."; any other status or no answer → "GitHub could not be reached. Check the internet connection."
- The `github-key` step is decided when what-for is answered, not at daemon start (the Pi's network may not be up at boot). An unreachable GitHub there shows the key card with the network copy and "Check again"* (`{ step: "github-key", check: true }`), not the create-an-account steps. The steps link `GITHUB_NEW_TOKEN_URL` (in the shared schemas) in a new tab. The frozen key card reads "Connected as {login}"*. The project card's `{account}` is that login. If the repository's owner is that login, the project card shows the personal-token warning under the repository field (it does not block "Create"): a user who pasted their own token instead of making the account the steps ask for would have Clots drop their pushes and comments as self-caused (`events/github.ts`).
- Both keys are written through `ConfigStore.setOnboardingKey(name, value)`: an allow-list of `CLOT_GITHUB_TOKEN` and `COMPOSIO_API_KEY` in the store itself, `setKey`'s line-break and empty-value checks, at most 512 characters, and `envSnapshot` refreshed as `setKey` does. The general `setKey` and `removeKey` refuse them. Then `liveEnv.reload()`.
- `OnboardingKeys` (`keys.ts`) does the checking and writing for both callers. `PUT /onboarding/keys/:name` (`OnboardingChat.setKey`) is accepted only while onboarding runs and its live card waits for that key (`github-key` for the GitHub token; the `composio` card for Composio while `.env` has no `COMPOSIO_API_KEY`); otherwise 409. Settings' `PUT /keys/:name` goes to `OnboardingChat.saveKey`, at any time.
- The GitHub token is read live: `Config` has no `githubToken`, and `daemon.ts` has one `githubToken()` accessor over `LiveEnv` (`githubCommentSender` and `inlineCommentReader` take the function). On a new token (`onGithubToken(login)`) `SdkRunner.setEnv` runs on every runner with `sessionEnv` (keeping each Clot's own-login state), and the daemon takes the login as the Clots' GitHub account for self-caused events. Commits in containers already running keep the earlier account's address until their next start.

**Composio key and the restart**
- Composio is wired at daemon start (`composioApi`, `integrationJobs`, the webhook handler...), so a new key needs a restart. The setup chat asks for it on a card of its own, before the import, so nothing in the browser is lost by it.
- `restartWhenIdle({ busy, cancelled? }, beforeExit?)` in `src/restart.ts` is used by it and by `restartKind`; `busy` includes `ClotCreator.isBuilding`. It waits until nothing runs, does `beforeExit`, waits a second, then looks again before exiting, so what started meanwhile is waited for. It gives up (false) after half an hour of something running only while nothing has been announced: once a `beforeExit` has run, the restart is always made. `cancelled()` calls it off at any of its looks, also just before the exit (false).
- `ComposioSetup` is `{ key, automatic, check, restart(cancelled) }`: `key` is what Composio was wired with at this start, so a replaced key waits for a restart too, and `automatic` is whether `process.env.INVOCATION_ID` is set (systemd). Saving answers `{ restart: "auto" }` and restarts when idle, or `{ restart: "manual" }`; saving the key already in force asks for none, and a second save while a restart is awaited starts no second wait. A start with the key wired answers a waiting `composio` card and goes on to the import. "Skip restart" is `OnboardingKeys.cancelRestart()`: the key stays saved, takes effect at whatever starts the daemon next, and reads as `gave-up` (Settings, Keys says to restart by hand), also during a build. Setup goes on without Composio, so the import adds services as MCP servers.
- A Composio key is checked before it is written with one read-only call, `toolkitInfo("github")` (`checkComposioKey`); a refusal answers 400 and writes nothing, since a wrong key would stop Composio at the next start. `OnboardingStatus.composio` means Composio is wired in this process, not that `.env` has the key, so the card does not move on before the restart.
- While a saved key is not the one in force, `pendingRestart()` says what it waits for (`waiting-build` with the Clot's name, `pending`, or `gave-up`, which is also what a daemon nothing would start again says). `ComposioRestart` (`{ waiting, poll, onSkip? }`) draws it, on the `composio` card and under Settings' Keys list (which has no `onSkip`): a failed poll shows "Restarting Clots to add Composio…", after 2 minutes of them the unreachable copy with "Try again"; `gave-up` shows the manual copy.

**Account keys in Settings** (spec 5.7)
- `GET /keys` lists both account keys first, set or not (`KeyRow`: `account`, `restart`, `waitingFor`; `last4` is `""` when unset). They are added or replaced, never removed. `PUT /keys/:name` sends them to `SettingsDeps.accountKeys` (`{ save, restart }`, from `saveKey` and `keyRestart`); "Add key" with one of their names goes the same checked way.
- `saveKey` runs on the chat's chain: a GitHub token answers a waiting `github-key` card, and either key emits `onboarding.changed`, so a waiting card follows.
- The Settings lists of Integrations and Keys show `RowSkeletons` until loaded; the key rows give the name the room (a narrow meta column, a tooltip on the name).
- Messages that tell the user where to put these keys name Settings, Integrations, Keys.

**Which services an import sets up** (spec 4.2, 4.6, 4.7)
- Every service plugin row has a box for the whole plugin, servers and skills, with a line per server. The box and the scope chosen in the table are the only choices about a service. `rows.ts` has `chosenServices` and `fileCount`; `ScannedService.pluginId` tells two plugins of one name apart.
- `serviceRows(manifest, match, chosen, current)` lists only the chosen plugins' services, with the table's Clot; `current.tools` carries `clot` and `shared`, and a connection counts only for whom it serves. A connection's status is not counted: setting a failed one up again would add a second entry beside it, and it is reconnected under Settings, Integrations.
- The services step has no checkboxes or scope selects (`ScopeSelect` is the table's alone). In Settings, services alone ticked go straight to it.
- "Already imported" also marks a plugin with no files whose servers are all set up for the row's Clot: an MCP server of that name, or a Composio tool named like the server or plugin, that is shared or that Clot's own ("All Clots" needs a shared one). `Current` has `mcpServers`.
- The importing, results and services rows have no dividers; "Finish connecting" sits at the right of its row.
- A note draws an https address as a link showing the whole address, taking `code` spans whole first.
- A service plugin starts ticked like any other, except one that would run a command (or is off, clashes by name, or is a snapshot with files).
- A service that did not start says why through `readableText`, never the library's message. `newServerNote` (`src/mcp/hub.ts`) says the server was added and that this does not mean it works.

**Public address** (spec 5.8)
- `src/public-address.ts`: `funnelAddress(status, port)`, `detectAddress`, `tailnetHost`, `fillAddressInFile` (before the first `loadConfig`, so a file naming services that need an address loads) and `PublicAddress` (`find`, `set`). It runs `tailscale status --json` and `tailscale funnel status --json`, 5 s each.
- Neither writer may overwrite an address set meanwhile: `fillAddressInFile` reads the file again after asking Tailscale (and leaves a file that is not a JSON object alone), `find` runs its looks one at a time and saves through `ConfigStore.update`.
- Shared, in `onboarding.ts` of the schemas: `isPlaceholderAddress`, `addressProblem`, `funnelSteps`, `FunnelProblem`, `AddressState`, `setAddressSchema` (`url`, `anyway?`), `NEEDS_ADDRESS`, `ADDRESS_UNREACHED`, `ADDRESS_THEN`. A typed address with a user name, password, `?` or `#`, a path, an IP address or `localhost` is refused, its origin is what is saved.
- A typed address is tried before it is saved. `addressProbe()` serves `GET /address-check?token=…` on the intake and answers a value only the daemon holds; the daemon asks the typed address for it with an 8 s limit, follows no redirect and shows nothing of the answer. It sends nothing (and so reads as not reached) for an IP address, `localhost`, a name with no dot, or an address with a user name, query or fragment. A name is not judged by what it resolves to: from the server a `*.ts.net` name resolves inside the tailnet, and only the signed-in owner can ask. So for such a name the try shows that Tailscale serves it, not that Funnel opens it to the internet.
- `PublicAddress.set(value, { anyway })`; `anyway` on the `address` answer and on `POST /public-address`, `addressAnyway` on `PUT /settings/general`, where a failed try saves none of the form. A refusal carries `unreached`, and the field offers "Save anyway" for what was sent. The address in force, an emptied field, an address read from Tailscale, a hand edit and a Clot's proposal are not tried.
- Routes `GET` and `POST /public-address` (the web proxy's `public-address` area). Connecting a tool or adding a sign-in server with no address to be had is refused 409 with `details.needsAddress`; the services step and the connect dialog's `address` step then show `AddressNeeded` (`address-form.tsx`: the words, `AddressForm` and the saving), which calls `onFound` once, and what waited goes on. Its first look changes only the words, so it never overwrites what the user has sent since. `useServiceSetup`'s `needsAddress` holds only while nothing runs, so the waiting rows are never set up beside a batch still running. The setup card uses `AddressForm`, which draws its own error.
- Applied live: `LiveTargets.publicUrl` calls `Composio.setPublicUrl` (the webhook subscription moves or is first made, unfinished OAuth logins are made again; `reconcileWebhook` runs one at a time, each with the address in force at its turn), `webPushSender`'s `subject` is a function, and `GET /clots/:clot/onboarding` returns `webhookUrl`, which the checklist card reads. A server already signed in keeps its tokens.
- An emptied field in Settings, General is left out of the file. Settings, General reloads on a `config.changed` naming `publicUrl`, so a page left open cannot save the empty address over a found one.
- `GET /identity` takes the web app's host from Tailscale (`ClotRouteDeps.tailnetHost`, cached a minute, the last name kept through a failed call), and `publicUrl`'s host only when Tailscale cannot be asked. From `publicUrl` alone, an install with no address would refuse every page in production, and an address under another name typed into a card would lock the user out.

**Web status**
- `GET /onboarding` → `OnboardingStatus` `{ running: boolean; clot?: string; step?: Step; card?: string; composio: boolean; restart?: "waiting-build" | "pending" | "gave-up"; project?: string }` (`project` is named by the waiting line). `use-onboarding.ts` puts it in app state, refreshes on `onboarding.changed` and on reconnect. The composer lock, "Skip setup", the delete locks and the setup cards read it. Add `onboarding` to `AREAS` in `web/app/api/d/[...path]/route.ts`, or every call 404s.
- While the status is still `undefined`, the first Clot's composer renders disabled. When a new live setup card arrives, focus moves to its first control; when onboarding ends, back to the composer.
- "Skip setup" sits outside the header's `max-md:hidden` group (`chat-view.tsx:80`), so a phone has it: with the composer locked it is the only way out.
- The delete lock's reason is visible text, not a tooltip: disabled context-menu items have `pointer-events-none` (`context-menu.tsx:151`) and touch has no hover. A muted "Finish setup first" line under "Delete Clot" in the rail menu, and beside the disabled button in Manage Clots.
- The fake daemon starts with `onboarding:done` set, so the existing e2e specs see no locks. A test route resets it to a fresh onboarding (every message deleted straight from its database, state cleared) for the onboarding specs. The onboarding fakes go in `web/e2e/fake-onboarding.mts`, as `fake-import.mts` and `fake-claude-login.mts` do. The web cards go one per file in `web/components/clots/setup/`, picked by an exhaustive `Record` on `data.card`.

## Tasks

### Task 1: Shared schemas and the pure script
**Files:** `packages/ui-api-schemas/src/onboarding.ts` (create), `packages/ui-api-schemas/src/index.ts`, `src/onboarding/script.ts` (create), `src/onboarding/time-zones.ts` (create), `tests/onboarding-script.test.ts`
**Interfaces:**
- Produces: `type Step = "sign-in" | "time-zone" | "time-zone-pick" | "what-for" | "github-key" | "address" | "project" | "composio" | "import" | "inbox" | "done"`; `type Use = "personal" | "projects"`; `OnboardingStatus`; `SetupCard` (the `data` union above); `SetupWidgetData`; `newClotIconSchema` (New Clot's icon, moved here); `onboardingAnswerSchema` (discriminated by `step`: `sign-in { signedIn: boolean; zone?: string }`, `github-key { check: true }`, `address { url?; anyway?: true; check?: true; skip?: true }`, `project { name; repo; icon? }`, `composio { skip: true }`, `import { importId?: string; services: string[]; skipped?: boolean }`, `inbox { connected: boolean }`); `onboardingAnswerRequestSchema`; `ONBOARDING_KEYS`, `onboardingKeySchema`, `OnboardingKeyResult`, `KeyRow`, `GITHUB_NEW_TOKEN_URL`; the address helpers (Key Decisions, Public address).
- Produces: `script.ts`: `interface ScriptState { step: Step; answers: Answers }`, `type Post = { kind: "clot"; text: string; widgets?: true } | { kind: "setup"; text: string; data: SetupCard }`, `start(clot): { state; posts }`, `answer(state, a: ScriptAnswer): { ok: true; state; posts; outcome? } | { ok: false; reason: "stale" | "invalid"; error: string }`, `cardFor(state, clot): Post | undefined`, `buildCard(name)`, `projectSignInCard(name)`, `bubbleOf(a)`, `signInOutcome(signedIn, email?)`, `doneText(answers, build?)`, `summaryNote(answers, { skipped? })`. `ScriptAnswer` carries what the service has resolved: `sign-in { signedIn; zone; email? }`, `time-zone { choice: "right" | "change" }`, `time-zone-pick { zone }`, `what-for { use: Use[]; token: "works" | "missing" | "unreachable"; login?; address?: AddressState }`, `github-key { token; login?; address? }` ("Check again" can find any of the three), `address { skip?; address? }`, `project { …; composio? }`, `composio { skipped? }`, `import`, `inbox { connected; address? }`.
- Produces: `time-zones.ts`: `zoneItems(browserZone?: string): { value: string; label: string }[]`; `canonicalTimeZone(zone)` and `isTimeZone(zone)` in `packages/ui-api-schemas`.

**Build:**
- All copy from Global Constraints lives here, the Claritee sources included.
- Branch order as in Key Decisions; the step-4 reply is posted together with the next card.
- `answer` refuses a step that is not the current one (409) and an empty `use` (400 "Pick one or both."), and an unknown zone (400 "Pick a time zone from the list.").

**Tests (behaviours):**
- Personal: sign-in → time-zone → what-for → import → inbox → done, with the Personal reply and done copy.
- Projects with a working token: … → project → import → done, no inbox; without one, `github-key` comes before `project`.
- Both: project and inbox both come; done copy names the project Clot.
- No public address: `address` comes before `project`; a found or typed one and "Skip" go on; a check that finds the same problem is refused, another problem posts a new card.
- "Change" leads to `time-zone-pick`, then to `what-for`.
- An answer for a step other than the current one → 409; empty `use` → 400 and the state is unchanged.
- Each Claritee source lints with no errors (`lint` from `@clots/claritee`).
- Each widget answer's bubble text is the human label; `doneText` with the project build not done or failed gives those variants.
- `isTimeZone` accepts `Europe/Zurich`, `UTC` and `Asia/Calcutta`, refuses `Mars/Base`. `zoneItems` puts the browser's zone first and names `America/New_York` "New York", adding the region only to two zones of one city.

**Done when:** `pnpm exec vitest run tests/onboarding-script.test.ts` and `pnpm run typecheck` pass.

- [x] Task 1 complete

### Task 2: The onboarding service, holds and locks in the daemon
**Files:** `src/onboarding/chat.ts`, `snapshot.ts`, `holds.ts` (create), `src/conversation/store.ts`, `src/conversation/conversation.ts`, `src/clot.ts`, `src/ui-api/routes/onboarding.ts` (create), `src/ui-api/routes/clots.ts`, `src/ui-api/routes/settings.ts`, `src/import/service.ts` (summary callback), `src/daemon.ts`, `CLAUDE.md`, `tests/onboarding-chat.test.ts`, route tests beside the existing ones
**Interfaces:**
- Consumes: everything from Task 1; `ClotCreator.create`, `ClaudeAccounts.account(clot)`, `Conversation.post`, `Store.getState/setState/addNote`.
- Produces: `class OnboardingChat { decide(): void; start(): Promise<void>; status(): OnboardingStatus; running(clot?: string): boolean; answerWidget({ clot, id, messageId, block, values, at }): Promise<WidgetResult>; answer(messageId, body): Promise<ChatResult>; skip(): Promise<void>; onClotReady(name): Promise<void>; imported(importId, summary): void; retryProject(clot): Promise<boolean>; holdNote(clot, text): boolean }`, with `OnboardingDeps`.
- Produces routes: `GET /onboarding` → `OnboardingStatus`; `POST /onboarding/answer { messageId, ...answer }`; `POST /onboarding/skip {}`. Event `onboarding.changed` with the status.
- Produces: `ConversationService.put`, `putUser` and `setData`, each returning what tells the UI after the commit; posting with a given ID; `PostOptions.holdDuringSetup?: true`; `ConversationDeps.holdNote?`; `ClotDeps.held?`; `ImportService`'s summary callback and `settingUp`.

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
- A widget answer to the live card advances; the bubble (with the human label, above the next card), the submission and the next card are stored in one transaction, so one that fails can be sent again; no rewind to it; a retried `body.id` returns `duplicate`; a stale card's answer gets "That step is done."; the Clot's `onMessage` is never called; a plain message to the first Clot → 409; to another Clot → delivered.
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
- Produces: `PUT /onboarding/keys/:name { value }` → `{ ok: true; restart?: "auto" | "manual"; login?: string } | { ok: false; error }`; `ConfigStore.setOnboardingKey(name, value)`; `checkGithubToken({ token, fetchFn? }) → { ok: true; login } | { ok: false; kind: "rejected" | "scopes" | "fine-grained" | "unreachable"; message }`; `OnboardingKeys { composioWanted, pendingRestart, setGithubToken, setComposioKey }`, `ComposioSetup`, `checkComposioKey`; `githubToken()`; `restartWhenIdle` in `src/restart.ts`; the validation's `warning?: string`.

**Build:**
- Key Decisions under GitHub token and the account keys, and Composio key and the restart; the what-for answer checks the token before handing `token` to the script.

**Tests (behaviours):**
- Key route: refused when no card waits for that key, after onboarding, and for Composio once `.env` has the key; accepted at `github-key` with a good token (fake fetch) → `githubToken()` and every runner's `GH_TOKEN` updated; a bad token → the 401 copy and nothing written; a value with a line break is refused.
- `checkGithubToken`: 200 with both scopes, 200 with `public_repo, workflow` (refused), a `github_pat_` token, 401, 403, network error; a value with a trailing newline is trimmed.
- What-for with GitHub unreachable → the key card with the network copy and "Check again".
- A Composio key the API refuses writes nothing; `status().composio` is false until Composio is wired; the restart helper waits for a build and reports `waiting-build`, then `gave-up` after its limit; once announced it exits however long the wait; called off, it does not exit.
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
- `setup` messages: text, then the card by `data.card`; a non-live card shows its `outcome` (or "Skipped" / "Replaced below") and no controls. Follow the UI preferences: one primary button per card, controls in one row of equal height, finished states in green, a spinner for work in progress.
- Sign-in card: `onSignedIn` answers `{ signedIn: true }`; the secondary option is an outline button with the caption under it.
- Chat view for the onboarding Clot: composer disabled with the placeholder, "Skip setup" in the header opening the confirm dialog. Every way past the welcome card sends the browser zone. Rewind hidden there.
- Delete locks in the rail menu and Manage Clots: disabled, with "Finish setup first" as visible text.
- The Composio card with its restart wait, and the import card's picker; the import dialog's `onboarding` prop (Key Decisions).
- Fake daemon: `OnboardingChat` wired with fakes (sign-in that succeeds on a code, a GitHub check that accepts `ghp_good`, the stub picker as in the Stage 2 specs); starts done; a test route to start fresh.
- Update the "Clots Web UI" mockup canvas (https://claude.ai/artifact/6cEazNWMA5h7eiTedSTuZw) with the onboarding chat: the welcome card, the time-zone and what-for widgets, the GitHub key card, the address card, the project card with build progress, the import card with its Composio key step, the inbox card, the starting, skipped and replaced states, the locked composer and "Skip setup"; the account keys under Integrations; the import table and the services rows waiting for an address. Read the canvas first and follow its conventions.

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
- Unit: `useChatScroll` keeps following a card that grows or whose content is swapped, and still lets a scroll up leave the end.
- e2e: the import's card comes only after the project Clot's sign-in card is answered; "Skip restart" goes on to it.

**Done when:** `pnpm --filter web run typecheck`, `pnpm --filter web run lint`, `pnpm --filter web run test`, `pnpm run test:e2e` pass.

- [x] Task 4 complete

### Task 5: The account keys in Settings
**Files:** `src/ui-api/routes/settings.ts`, `src/onboarding/{chat,keys}.ts`, `src/daemon.ts`, `web/components/clots/settings/{keys,integrations}.tsx`, `list-card.tsx`, `setup/composio-restart.tsx`, `import/services-step.tsx`, `tests/account-keys.test.ts`, `web/e2e/account-keys.spec.ts`
**Interfaces:**
- Consumes: Task 3's `OnboardingKeys` and Task 4's `ComposioRestart`.
- Produces: `OnboardingChat.saveKey(name, value)`, `keyRestart()`; `SettingsDeps.accountKeys`; `GET /keys`'s `KeyRow`s; `PUT /keys/:name` for both account keys.

**Build:** Key Decisions under Account keys in Settings. The add dialog for an account key says what to paste (the GitHub one links `GITHUB_NEW_TOKEN_URL`), has a masked Value field and no Name field, and shows a refusal in the dialog.

**Tests (behaviours):**
- Both are listed first, set or not; Replace or Add, never Remove (the API answers 409 to a delete).
- A refused token or key writes nothing, by either way in ("Add key" with the name included).
- A saved GitHub token answers a waiting `github-key` card; a saved Composio key shows what its restart waits for, also after a reload; the key in force asks for no restart.

**Done when:** `pnpm test`, both typechecks, web lint, web tests, `pnpm run test:e2e` pass.

- [x] Task 5 complete

### Task 6: Only what is ticked in an import is set up
**Files:** `web/lib/import/{rows,request,scan}.ts`, `web/components/clots/import/{checklist,import-dialog,services-step}.tsx`, `setup/import.tsx`, `src/mcp/hub.ts`, `web/tests/import-rows.test.ts`, `web/e2e/import.spec.ts`, `onboarding.spec.ts`, `picker.ts`
**Interfaces:**
- Produces: `chosenServices(manifest, choices)`, `fileCount`, `serviceRows(manifest, match, chosen, current)`, `ScannedService.pluginId`, `useServiceSetup({ …, auto? })`, `onboarding.onFinished`.

**Build:** Key Decisions under Which services an import sets up, and the setup chat's import under Messages and cards.

**Tests (behaviours):**
- Every service plugin row has a box; one that would run a command starts unticked; unticked, nothing of it is imported or set up.
- In Settings the services step lists only the ticked plugins' servers, with no boxes or selects; services alone go straight to it.
- In the setup chat there is no services step: ticked services are set up at once, the dialog closes itself when nothing is left, and stays with "Done" when something failed or needs a sign-in; closing early asks first.

**Done when:** web tests, web typecheck and lint, `pnpm run test:e2e` pass.

- [x] Task 6 complete

### Task 7: The public address
**Files:** `src/public-address.ts`, `src/ui-api/routes/{public-address,integrations,clots,settings}.ts`, `src/live-config.ts`, `src/composio/component.ts`, `src/push.ts`, `src/import/services.ts`, `src/onboarding/{script,chat}.ts`, `src/daemon.ts`, `web/components/clots/{address-form,onboarding-card}.tsx`, `setup/address.tsx`, `import/services-step.tsx`, `settings/general.tsx`, `tests/public-address.test.ts`, `tests/composio-component.test.ts`, route and e2e tests
**Interfaces:**
- Consumes: Task 1's address helpers and the `address` step.
- Produces: `fillAddressInFile`, `PublicAddress`, `detectAddress`, `funnelAddress`, `tailnetHost`; `GET`/`POST /public-address`; `LiveTargets.publicUrl`; `Composio.setPublicUrl`; `ClotRouteDeps.tailnetHost`; `details.needsAddress`; `webhookUrl` on the checklist route.

**Build:** Key Decisions under Public address; spec 5.8. README: the address needs no filling in by hand.

**Tests (behaviours):**
- Detection: a Funnel host forwarding `/` to the intake port gives `https://name[:port]`; one served to the tailnet only, another port or an IP gives none; each missing thing has its own problem.
- A set address is never replaced; the example's placeholder counts as none; an address saved while Tailscale is asked stands.
- A change applies with no restart: the webhook subscription moves, unfinished logins are made again, the checklist reads it; webhook writes land in order.
- With none to be had, connecting a tool or a sign-in server is refused with `needsAddress`; the services step and the connect dialog offer the form and go on.
- A typed address that answers with the daemon's value is saved; one that does not is refused with "Save anyway", from every field; an IP address or `localhost` sends nothing.

**Done when:** `pnpm test`, both typechecks, web lint, `pnpm run test:e2e` pass.

- [x] Task 7 complete

### Task 8: Docs and the live run
**Files:** `README.md`, `.env.example`, `CLAUDE.md`
**Build:**
- README Getting started: the example config needs no `publicUrl`; the last step is "open the web app; your first Clot walks you through the rest" for a fresh install, keeping the Settings route for an existing one; `CLOT_GITHUB_TOKEN` optional while no Clot has a repository; sections "The public address", "Setup chat" under Using Clots (what it asks, Skip setup, Settings covers it later) and "Keys" under Settings.
- `CLAUDE.md`: where the web app's allowed host and the public address come from.
- Then run the Manual Verification Checklist.

**Done when:** the checklist items the executor can run pass and the others are handed to the user.

- [x] Task 8 complete

## Manual Verification Checklist

**Shared setup:** Docker Desktop running, `docker info` ok; `pnpm install`; `pnpm run image`. For a fresh install, back up then move aside `data/` and `clots.config.json`, write a `clots.config.json` from `clots.config.example.json`'s minimal form with one Clot `home` and no repository, keep `.env` with `CLAUDE_CODE_OAUTH_TOKEN`, `GITHUB_WEBHOOK_SECRET`, `CLOTS_UI_SECRET` and the VAPID keys but no `CLOT_GITHUB_TOKEN` and no `COMPOSIO_API_KEY` (save their values). `pnpm run daemon` (background); `CLOTS_DAEMON_URL=http://127.0.0.1:8788 pnpm run web`; open `http://localhost:3000`. The laptop's `data/` and `clot-*` containers and volumes may be wiped for this; keep `.env` (back it up, restore it) and leave other volumes and the Pi alone. Restore the config when done.

A daemon on a machine with Tailscale Funnel reads the real public address. For checks that need none to be had, leave `publicUrl` out and give the config an intake port Funnel does not serve. The built-in browser has no folder picker: a stub overriding `showDirectoryPicker` (a temporary file under `web/public`, deleted afterwards) must be added before the picker card is drawn.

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
- **Expected:** both buttons in one row and the caption starting "I recommend signing in"; the card freezes with "Uses the server's token"; the time-zone message follows; Settings › General shows "Not signed in (uses the server's token)".
- **How the executor runs it:** built-in browser.

#### MV-5: Time zone, right and changed
- **Steps:** 1. "That's right", "Next". Check Settings › Schedule/General. 2. On another fresh run, "Change", "Next", pick `America/New_York`, "Save".
- **Expected:** the message, the list and the answer name cities ("Johannesburg", "New York"), and the two choices sit side by side, on a phone too; `timeZone` in `clots.config.json` is the browser's zone, then `America/New_York`; the what-for widget follows each time.
- **How the executor runs it:** built-in browser and reading the config file.

#### MV-6: Nothing picked is refused
- **Steps:** 1. At what-for, press "Next" with nothing picked.
- **Expected:** the two choices have a gap between them; "Pick one or both." shown; the widget stays usable; no step change.
- **How the executor runs it:** built-in browser.

#### MV-7: Projects without a GitHub token
- **Steps:** 1. Pick "Automate tech projects", "Next". 2. Paste `ghp_invalid` in the key card. 3. Paste the saved real `CLOT_GITHUB_TOKEN`.
- **Expected:** the Projects reply; the key card with the three steps as a list; "GitHub didn't accept this token." for the bad one; with the real one the project card appears naming the token's account. `.env` now has `CLOT_GITHUB_TOKEN`; it is not in any message's text or data, nor in the daemon log.
- **How the executor runs it:** built-in browser, `grep` of `.env` and the log, a query of `messages`.

#### MV-8: The project Clot
- **Steps:** 1. In the project card, type `home` as the name. 2. Type `Test`, pick an icon, repository `hacker4ofakind/chess-gpt`, "Create".
- **Expected:** "There is a Clot named home already." inline; then the build card reads "Setting up Test." and goes cloning → building → starting → "Test is set up." (also after a reload) while the import card is already shown; once up, "Sign Test in to Claude too. Each Clot signs in on its own." with its Sign-in card; Test's own chat has the four-step checklist. No personal-token warning under the repository (the token is `clots-dot-dev`'s); with a token of the repository's owner the warning shows and Create still works.
- **How the executor runs it:** built-in browser.

#### MV-9: A failed build does not block
- **Steps:** 1. On a fresh Projects run, create a project Clot with a repository the account can reach, and stop Docker's network or make the clone fail (e.g. rename the image tag in the config before "Create").
- **Expected:** the build card shows "{name} couldn't be set up." with the log and one "Try again", and no "Setting up" line; the import card is live regardless; "Try again" after restoring builds it, and the Clot is in the rail.
- **How the executor runs it:** built-in browser.

#### MV-10: The Composio key and the import's order
- **Steps:** 1. After "Create", at the Composio card, paste `not-a-key`, "Save". 2. Paste the saved `COMPOSIO_API_KEY`, "Save". 3. Restart the daemon by hand; then answer the project Clot's sign-in card. 4. On another fresh run, "Skip restart" on the restart note, and on a third "Skip" on the key field.
- **Expected (daemon not under systemd):** the project Clot's sign-in card sits below the Composio card, and no import words show; the bad key is refused and `.env` is unchanged; the good key shows the manual restart copy naming both commands ("on your server"), with "Skip restart". After the restart the Composio card reads "Composio added" (or "Replaced below" with a new sign-in card still below it); only once the sign-in card is answered do "Now let's bring over…" and the folder picker appear. Both skips freeze the card "Skipped" and lead to the same, also over a reload.
- **How the executor runs it:** built-in browser plus restarting the daemon. The `auto` path and calling its restart off are `[user-only]` on the server, or covered by the unit tests.

#### MV-11: The import from the chat
- **Setup:** a stub picker serving a small `.claude` with one skill, one rule and service plugins: one whose URL server works, one that does not start, one that runs a command.
- **Steps:** 1. "Choose folder". 2. In the table, scope the skill to the project Clot, untick the one that does not start, import. 3. On another fresh run, tick only the working one.
- **Expected:** the dialog is the Settings one (every plugin row has a box and lists its servers; the command one starts unticked; scopes include the project Clot); no services step and nothing to press: the ticked services are set up under the import's results, and the unticked ones are named nowhere. The summary appears in the first Clot's chat at once (not held), ending "Your Clots use them from their next session". With nothing left to do the dialog closes itself, the card reads "Imported" and the next card follows.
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
- **Expected:** composer enabled, "Skip setup" gone; the reply mentions the picks, the zone, the project Clot and the import (from the summary note) and does not present a server that did not start as working; held notes from during onboarding (if any) appear after the done message.
- **How the executor runs it:** built-in browser.

#### MV-15: Skip setup
- **Steps:** 1. On a fresh run, at the time-zone step, "Skip setup" → "Keep going" → "Skip setup" → "Skip setup".
- **Expected:** "Keep going" changes nothing; skipping posts "Setup skipped. Everything is in Settings when you want it.", the time-zone widget reads "Skipped", the composer works. A setup answer offers no rewind, and a rewind to it through `/api/d` answers 409; a message sent afterwards can be rewound.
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
- **Expected:** no turn starts during onboarding (no activity rows); after done, the event's turn runs. Routing and triage still run for it during setup (spec 5.5).
- **How the executor runs it:** curl to the intake with a signed payload, browser. If no event can be sent locally, cover it with the unit test and say so.

#### MV-19: Full fresh install end to end in Chrome
- **Steps:** the spec's live run: fresh local install, Both, real sign-in of the first Clot and the project Clot, the real folder picker on this machine's `~/.claude` (pro-skills from GitHub), one service plugin that needs a sign-in ticked and one unticked, inbox "Not now".
- **Expected:** every step as above; only ticked services are set up; "Finish connecting" reaches the sign-in link; pro-skills is in Settings › Skills and plugins as "Updates automatically".
- **How the executor runs it:** `[user-only]`: real Claude sign-ins and the native folder picker.

#### MV-20: On a phone
- **Steps:** 1. On a fresh run, set the built-in browser to the mobile preset and open the first Clot's chat. 2. Press "Next" at what-for with nothing picked. 3. "Skip setup".
- **Expected:** "Pick one or both." shows under the widget; "Skip setup" is in the header and skips.
- **How the executor runs it:** built-in browser, mobile preset.

#### MV-21: Typing during the first boot
- **Steps:** 1. Fresh setup. Start the daemon and open the first Clot's chat before its container is up. 2. Try to send "hi".
- **Expected:** a spinner with "Starting Home. This can take a minute." where the first card will be; the composer is disabled (or the send is refused with "Answer above, or skip setup"); once the Clot runs, the welcome card is there and onboarding runs.
- **How the executor runs it:** built-in browser and `fetch` from the page.

#### MV-22: The account keys in Settings
- **Setup:** a fresh run without either key; then the same on an install with both.
- **Steps:** 1. Settings, Integrations, Keys. 2. Add `ghp_invalid` for `CLOT_GITHUB_TOKEN` (also through "Add key" with that name) and `not-a-key` for `COMPOSIO_API_KEY`. 3. `DELETE /keys/<each>` through `/api/d`. 4. Add and remove a made-up key of another name.
- **Expected:** both listed first with what they are, "Not set" or the last four characters; each refusal in the dialog's words with `.env` unchanged and the value in no database row or log; the deletes answer 409; the other key can be removed; `GET /keys` never returns a value; nothing clipped at 800 px.
- **How the executor runs it:** built-in browser, a hash of `.env` before and after.

#### MV-23: A real token and key from Settings
- **Steps:** 1. With the setup chat at the GitHub key card, add the real `CLOT_GITHUB_TOKEN` in Settings. 2. Create the project Clot. 3. Add the real `COMPOSIO_API_KEY` in Settings, reload, restart the daemon by hand.
- **Expected:** the key card reads "Connected as {login}" and the project card follows; the project Clot clones with no restart; the Keys list says how to restart (still after the reload) and the chat's import card shows the same; after the restart the line is gone and the card has the folder picker.
- **How the executor runs it:** `[user-only]`: real key values.

#### MV-24: Replacing a wired key under systemd
- **Setup:** the deployed server.
- **Steps:** 1. Replace `COMPOSIO_API_KEY` with another valid one. 2. Replace the GitHub token; save the Composio key in force again.
- **Expected:** "Restarting Clots to add Composio…" (or the waiting-for-build line), the daemon restarts by itself and the line goes; step 2 restarts nothing. In a setup chat waiting for a build, "Skip restart" leaves the daemon running and Settings, Keys says to restart by hand.
- **How the executor runs it:** `[user-only]`: needs the Pi.

#### MV-25: An address is read from Tailscale
- **Setup:** Tailscale Funnel serving the intake port.
- **Steps:** 1. Fresh run with `publicUrl` left out, then with the example's placeholder, then with `https://mine.example.org`.
- **Expected:** the first two get the Funnel address written to the config, with a log line, shown in Settings, General; the third keeps its own, and Projects shows no address card.
- **How the executor runs it:** browser, the config and the daemon log.

#### MV-26: Asked in the setup chat only when it cannot be read
- **Setup:** fresh run, no address and none to be had, with a GitHub token.
- **Steps:** 1. Pick Projects. 2. "Check again". 3. Save `mine.example.org`, an `http://` address, an IP address and the example's. 4. Restart the daemon. 5. Save `https://mine.example.org`. 6. On another run, "Skip", create the project Clot, set the address under Settings, General from its checklist's link, change it, empty it. 7. On another, pick Personal only.
- **Expected:** the address card before the project card, with one primary button, whole at 1440, 800 and phone widths; "Tailscale still gives no address."; each typed one refused with the config unchanged; after the restart a new card; one that does not reach this server is refused with "Save anyway", which saves it; one that does reads "Using …" and applies with no restart; Settings, General behaves the same, saving none of the form on a refusal; skipped, the checklist's webhook step asks for the address and shows the Payload URL once set, with no restart notice for any of the saves; Personal is never asked.
- **How the executor runs it:** built-in browser and the config file.

#### MV-27: A service with no address
- **Setup:** no address to be had; a stub picker with a URL server that answers 401.
- **Steps:** 1. Import it in the setup chat. 2. "Check again", then save an address. 3. With both keys, connect a Composio tool under Settings, Integrations.
- **Expected:** the row reads "Waits for the public address" with the form above and nothing written for it; after saving (with "Save anyway" for a made-up one) it is set up and its sign-in link posted, as a link; the connect dialog asks for the address in the dialog, writes nothing meanwhile, and goes on connecting once it has one.
- **How the executor runs it:** built-in browser.

## Out of Scope

- A Claritee language change to make flags follow values.
- Rebuilding Composio without a restart.
- Onboarding for existing installs (they use Settings, as Stages 1 and 2 built).
- Anything in spec sections 3 and 4 beyond what is named here.

## Implementation Notes

**Checks.** The manual checks run with a stubbed folder picker and made-up keys passed. The real sign-ins, keys and folder picker (MV-3, MV-7 step 3, MV-10 step 2, MV-19, MV-23) were run by the user.

**Not verified.**
- `tailscale status` and `tailscale funnel status` as the Pi's `clots` user, with no sudo. Check at the next deploy.
- The address card against a real machine with Funnel off; the checks used an intake port Funnel does not serve.
- The systemd auto-restart for a Composio key, and "Skip restart" calling it off (MV-24): unit tests only.
- Whether a typed `*.ts.net` address is open to the internet: the try from the server stays inside the tailnet.
- "Finish connecting" with a real OAuth sign-in from the setup chat: the services in the live run all took API keys.

**Surprises.**
- A plugin with MCP servers and nothing else needs a box of its own, or nothing governs its servers.
- The web app's allowed host depended on `publicUrl`, so asking for the address late needed the host from Tailscale first.
- e2e runs on a loaded machine can time out in unrelated specs, which pass alone.

**Known rough edges.**
- A picked choice in a Claritee `Options` is faint, and `Options switch` and `check` buttons touch in a Clot reply unless it gives a `gap` (the shared toggle group's gap class has no effect); changing either moves the catalog's screenshot baselines.
- The setup chat's dialog closes at once on success, and its import notice names the files, not the services set up.
- A Composio write that times out and lands after a newer one is put right by the daily webhook job. A hand edit of the config inside the watcher's 300 ms debounce while an address is saved is lost.
- A server that signed in under an earlier address keeps its tokens; if that sign-in dies, it may need removing and adding again.
- A failed project build writes no daemon log line.

## Differences after polish

**Second round of the user's check**
- Settings, General: a refused public address says so on a row of its own under the whole setting, the message at the left and "Save anyway" at the right, centred on each other (spec 5.8). The button goes once the field holds something else; the message stays until the next save. The other places with "Save anyway" (`AddressForm`) already have the two on one row.
- A `removeChild` error page met after a refused address was not a fault in the app: it comes from elements moved by hand in the browser's inspector, which React then cannot remove. The same flow on an untouched page runs clean, and an e2e spec covers it. Nothing was changed for it.
- `useChatScroll` follows the end only through `follows()`: a view moved up (80 px or more from the end) counts as left even before its scroll event is handled, for new messages, resizes and added nodes alike.
