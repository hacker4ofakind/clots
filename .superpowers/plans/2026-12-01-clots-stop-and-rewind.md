# Stop and Rewind Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: pro-skills:executing-plans. This plan gives structure and decisions, not code. You write the implementation (TDD per task). Track tasks with the checkboxes. After all tasks, run the **Manual Verification Checklist** (or hand it to the user if they asked to do it), then fill in **Implementation Notes**.

**Goal:** A Stop button that ends the Clot's running turn, a stop button per running worker, and a rewind button on each user bubble that removes that message and everything after it (chat and session), stops the workers those turns started, and puts the message back in the composer.
**Specs:** `.superpowers/specs/2026-12-01-clots-stop-and-rewind-design.md` (parent designs: `2026-11-23-clots-stage-4a-web-ui-design.md`, `2026-10-10-clots-design.md`).
**Architecture:** The daemon gets `Clot.stopTurn()` and `Clot.rewind()` (serialised against the drain loop), two UI routes plus a dry-run, a `message.removed` stream event, and `SdkRunner.rewindSession()` that truncates the Clot's SDK session. The web app adds a Stop state to the composer, a rewind button and confirm dialog on user bubbles, and a stop button on worker rows.
**Tech Stack:** Node + TypeScript daemon (vitest), `@anthropic-ai/claude-agent-sdk` (user messages carry a UUID; the session transcript is cut in the container), better-sqlite3, zod schemas in `packages/ui-api-schemas`, Next.js web app (vitest, Playwright e2e against `web/e2e/fake-daemon.mts`).

## Global Constraints
- Stop ends the main session's turn only. Workers keep running unless a rewind removes the turn that started them.
- Stop button: square icon, secondary/outline style (not primary), shown only while the Clot's state is `working` and the box has no text and no picture; the arrow returns as soon as something is typed or attached.
- Stopped turn posts the note "Stopped." (kind `note`), never "Something went wrong"; the session is flagged interrupted.
- Rewind button: ghost icon button, label "Rewind to here"; none on dimmed (closed-session) bubbles or on bubbles that are `sending` or `failed`.
- Confirm dialog: title "Rewind to here?", body "This removes everything after this message. It does not undo: " + list, buttons "Rewind" and "Cancel"; shown only when the list is non-empty.
- Failure toast: "Could not rewind. Nothing was removed."
- Worker stop confirm (existing `ConfirmDialog`); `WorkerView.status` gains `stopped`.
- Routes: `POST /clots/:clot/stop`, `GET` and `POST /clots/:clot/messages/:id/rewind`, `POST /workers/:id/stop`. Body-less POSTs from the web app pass `body: {}`.
- Line endings: everything LF except `src/commands.ts` and `tests/commands.test.ts` (CRLF); do not touch those.
- Web verification in dev mode only (`pnpm run web` with `CLOTS_DAEMON_URL=http://127.0.0.1:8788`, opened at `http://localhost:3000`). No extra build folders or ports.
- Finish every bullet; if one cannot be built, stop at that point, say why, and update spec and plan in place. Specs and plans read as the design as built (no "changed from" notes).

## File Map
- `src/agent/rewind.ts` (create): `promptIdOf`, `planCut` (finds a prompt's entry and its parent in a transcript), `RewindRefusedError`.
- `src/agent/runner.ts` (modify): a deterministic UUID on every user message the runner sends (`promptId`), `TurnHandle.push` takes one, `rewindSession`, and the kill timer of `stop()` (`RunnerOptions.stopKillMs`).
- `src/agent/container.ts` (modify): `readSession` and `truncateSession` (atomic cut with a backup) beside `sessionExists`/`deleteSession`.
- `src/clot.ts` (modify): `stopTurn`, `begin` (starts every main-session turn and honours an early stop), `rewindPlan`, `rewind`, a drain hold, the stopped branch of `process`, `streamed`.
- `src/store.ts` (modify): inbox row deletion, tail rebuild, `resetSessionStart` and the `sessions.first_seed` column (set by `markSessionStarted`), notes after a given seq.
- `src/conversation/store.ts` (modify): list/delete rows from a seq, ask-history after a seq.
- `src/conversation/conversation.ts` (modify): `removeFrom` emitting `message.removed`.
- `src/ui-api/routes/clots.ts`, `src/ui-api/routes/workers.ts` (modify): the routes (`registerWorkerRoutes(api, { store, workers? })`). `src/daemon.ts` (modify): wires `workers.stop` and `asks.withdraw` into `ClotDeps` (`workers?`, `asks?`) and `Workers` into the worker routes. `web/app/api/d/[...path]/route.ts` (modify): the proxy allow-list gains `workers`.
- `packages/ui-api-schemas/src/index.ts` (modify): `message.removed` event, `stopped` status, rewind schemas.
- `web/components/clots/composer.tsx`, `chat-view.tsx`, `chat-parts.tsx`, `message-list.tsx`, `use-chat-stream.ts`, `worker-card.tsx` (modify); a new `use-rewind.ts` for the rewind flow.
- `web/e2e/fake-daemon.mts` (modify): the new routes and event.
- Tests: `tests/clot-stop.test.ts`, `tests/clot-rewind.test.ts`, `tests/runner-rewind.test.ts`, `tests/runner-stop.test.ts` (new), `tests/ui-api/` route tests, `web/tests/` unit tests, a `web/e2e/` spec.
- `README.md` ("Stop and rewind" under Using Clots), `CLAUDE.md` (architecture paragraph, e2e filter example), both Claude Design artifacts (update).

## Key Decisions & Gotchas
- **The prompt UUID is the anchor.** Every user message the daemon feeds the session (first prompt of a turn, and mid-turn pushes) is sent with `SDKUserMessage.uuid` = a UUID derived deterministically from the chat message id (hash of the id into UUID shape, so it needs no storage). At rewind time the daemon finds that entry in the session transcript and takes its `parentUuid` as the truncation point (spec 3.4); no new columns. Claude Code keeps the UUID: a turn-start prompt is a `user` entry with that `uuid`; a mid-turn push is an `attachment` of type `queued_command` whose `source_uuid` is it.
- **The cut is made on the transcript file, not with the SDK's `resumeSessionAt`** (it takes effect only with a prompt, so it costs a model call, and its `resumeDropsTurn` guard refuses ranges holding the daemon's own pushes). Spec 3.4 records the spike's findings, which Task 1 reproduces on a real container: the UUID is kept, a cut after a `tool_result` resumes cleanly (so a pushed bubble can be rewound alone, with no fallback to the turn's first bubble), and a resumed session sees only what was kept.
- **`rewindSession(sessionId, promptId)`** returns `{ sessionId, cut, empty? }`; the session id never changes. `cut` is false when the prompt is not in the transcript (pushed but never consumed, or the session never responded): nothing to cut, not an error. It is optional on the `AgentRunner` interface (other suites' fakes lack it). A discarded range holding a `queued_command` without `source_uuid` raises `RewindRefusedError`: nothing is removed. Reading the transcript throws on anything but "no transcript" or "no match in a readable folder" (exit codes: 44 none, 45 projects folder missing, 46 several matches). `empty: true` (the prompt opened the session) deletes the transcript and the daemon calls `store.resetSessionStart` (only if the session was marked started; the recap comes back from `sessions.first_seed`).
- **Which prompt to cut at.** `Clot.cutSession` tries the removed range's user messages in order and cuts at the first one the transcript knows (a bubble that was an ask's feedback never reached the session); `doRewind` and `recoverRewind` both use it, and it tries the cut whatever `started` says.
- **Stop plumbing.** `Clot.live.stop()` makes `done` resolve with `ok: false`; `process()` then posts the failure note. Add a `stopRequested` flag set by `stopTurn()` and read in `process()` right after the turn: when set, post "Stopped." instead, set state `idle`, keep `store.setInterrupted(session.id, true)` (the failure branch does not set it for a plain failure, so set it explicitly), and `return true` so the drain loop goes on with pending rows. `finishRunning` already marks the running rows done, including mid-turn pushed ones. Ignore keep-warm turns (`liveKind === "keep-warm"`). Do not confuse this with the SDK `Stop` hook (`onStop`, the widget check). Text streamed without its final text is posted under the id its deltas used (`Clot.streamed`). A stop asked for while a row is being processed but no turn is live yet is remembered (`stopRequested`) and `Clot.begin`, which starts all four main-session turn kinds, stops the turn as it starts. `TurnHandle.stop()` also arms a kill of the turn's Claude Code process in the container after `RunnerOptions.stopKillMs` (5 s) unless the turn has ended: a running tool otherwise holds the interrupt back and delays `Workers.stop` and a rewind.
- **Worker stop tells the Clot.** `POST /workers/:id/stop` adds a note for a running, queued or idle worker so the Clot does not wait for its report; a rewind adds none.
- **Rewind must hold the drain.** After the live turn is stopped, `drain()` would immediately start the next pending row. Add a `holdDrain` flag: `drain()` returns early while set; `rewind` sets it, stops the turn, awaits the end of the running `process()` (wait until `draining` is false), does its work, clears the flag and calls `drain()`. `onMessage` during a rewind enqueues as usual and does not push into the dead turn. The digest chunk loop checks `holdDrain` before each chunk. After the turn has ended the bubble and the active session are looked up again (a `/close` or rollover meanwhile must not cut the old transcript or delete the successor's chat). After a cut the interrupted flag and queued `resume-*` rows are cleared unless the stopped turn began before the bubble (a push into it), when the flag stays. Everything `process()` posts after the stop (activity summary, "Stopped.") lands after the bubble, so the row deletion below removes it.
- **Which workers a rewind stops.** Deleted chat rows of kind `workers` carry `ref` = turn id; the workers to stop are `store.workersOfTurn(ref)` of each deleted `workers` row that are `queued`, `running` or `idle`. Workers started without a turn id are not reachable this way and are left alone. Stop them with `Workers.stop(clot, id)` in parallel (`Promise.allSettled`); a worker already stopped or closed is skipped. A pending inbox row of kind `worker` whose `worker_id` was stopped is deleted (the worker makes no report).
- **Asks.** For each open ask whose `ask` chat row is in the removed range, call `asks.withdraw(id, "rewound")` before the rows are deleted (it posts a note into the chat range and adds Clot notes; the rows go with the range; the notes added during the rewind, found by recording the highest `notes.seq` before the withdrawals, are deleted so the Clot is not told about asks it no longer remembers). An ask in state `busy` (being carried out) is never withdrawn; it is listed as irreversible.
- **Inbox, tail, notes.** Delete pending rows of kind `message` received at or after the bubble (the user's later messages; `removeInboxAfter` takes the chat's user message ids of the range and starts from the first with an inbox row), the bubble's own row, and pending `worker` rows of stopped workers. Pending `event`/`digest` rows stay: they are information the Clot has not seen yet. The routing tail has no timestamps, so clear it and refill it from the last four remaining `user`/`clot` chat messages in the same shape `appendTail` is called with. Notes pending from before the bubble stay (true statements the Clot has not read). Events and their store rows are never deleted.
- **Irreversible list (dry run).** `GET .../rewind` returns `{ irreversible: { kind: "ask" | "pull-request"; text: string }[] }`, built from `ask_history` rows closed after the bubble that were executed (`result === "approved"`; for older rows an outcome not starting with withdrawn, declined, blocked or failed), lines `<summary>: <outcome>`; asks that are `busy` now (`<summary> (being carried out now)`); and pull requests (`prUrl`) of every worker of the removed turns that has one. The POST recomputes nothing for the user: the web app confirms on the GET's answer, then POSTs.
- **Point of no return** is the truncation. Order: stop turn, hold, workers, asks, truncate, delete rows and inbox/tail, answer. Anything that fails before truncation aborts with nothing removed (workers already stopped stay stopped; say so in the log). After truncation, errors are logged and the rewind still answers with the text. Record the rewind target in `state` (`rewinding:<clot>` = bubble id) before truncating and clear it at the end; `Clot.init()` finishes a leftover one (repeats the cut, which is a no-op once the prompt is gone, then deletes rows after the bubble) before draining. The crash windows the spec lists under known limits are accepted, not handled.
- **`message.removed` event** carries `{ clot, from: <message id> }`: every row at or after that message is dropped by the client. Resync (`resync` event) already refetches and merges, but the merge never deletes, so the stream handler must truncate `items` itself. A `message.removed` for a message the window does not hold triggers a refetch. `refetch` in `use-chat-stream` applies only the newest request's page and drops local items the server no longer returns from the page's first message on (except those the stream brought meanwhile, tracked by id, and ones not sent yet); an empty page with no older messages clears the server-known rows and stray streaming fragments.
- **Composer restore** is an imperative handle (`ComposerHandle.restore`) that goes through `edit()`/`writeDraft` (the draft path), so it survives navigating away; the existing draft is kept after the restored text with a blank line between. Pictures come back as data URLs (so `Draft.images` takes them unchanged) and are appended to the attached ones, never cut at `MAX_IMAGES` (sending is disabled above it; `addFiles` limits new pictures to the room left).
- **Worker card.** `workerView` folds `stopped` into `pr-open` when a PR exists, else `stopped`. The stop button shows for `queued`/`running` rows only; the card's footer summary counts stopped separately ("N stopped").
- **Rewind from a stale window:** bubble from a closed session answers 409; unknown id 404. Bubble ownership is checked against the Clot in the URL.
- **Don't** add Escape-to-stop, undo of a rewind, or a rewind of non-user messages.

## Tasks

### Task 1: Spike and runner support
**Files:** `src/agent/rewind.ts` (create), `src/agent/runner.ts`, `src/agent/container.ts`, `tests/runner-rewind.test.ts`, `tests/runner-stop.test.ts`, a throwaway spike script in the scratchpad (not committed), `.superpowers/specs/2026-12-01-clots-stop-and-rewind-design.md` (section 3.4 records the findings).
**Interfaces:**
- Produces: `TurnRequest.promptId?: string`; `TurnHandle.push(text, effort?, images?, promptId?)`; `promptIdOf(messageId: string): string` (deterministic UUID); `AgentRunner.rewindSession?(sessionId: string, promptId: string): Promise<{ sessionId: string; cut: boolean; empty?: boolean }>` (`cut` false when the prompt is not in the transcript; `empty` when it opened the session); `RewindRefusedError`; `RunnerOptions.stopKillMs` (default 5000).

**Build:**
- Run the spike on a real Clot container (Docker up, `docker info` succeeds): send two turns, then a third with a push mid-turn that involves a tool call; check whether the supplied UUID is kept in the transcript, what `resumeSessionAt` (with and without `resumeDropsTurn`, and `forkSession`) does, and whether a cut before a push resumes cleanly. Record the findings in spec 3.4.
- Send `promptIdOf(id)` as `uuid` on the first prompt and on pushes; `startTurn` takes `req.promptId`, `push` the fourth argument.
- `rewindSession` reads the transcript in the container (`readSession`, with the exit codes of the Key Decisions), plans the cut (`planCut`), and truncates through a temp file moved over the live one, keeping a backup (`truncateSession`).
- `TurnHandle.stop()` closes the input, interrupts the session and arms the kill of the turn's process after `stopKillMs`; a turn that ends in time clears the timer.

**Tests (behaviours):**
- `promptIdOf` is stable for one id, differs between ids and is a valid UUID.
- With a fake container transcript, a prompt present gives its parent as the cut point and `cut: true`; an absent prompt gives `cut: false`; the opening prompt gives `empty: true`; a range holding a `queued_command` without `source_uuid` raises `RewindRefusedError` and changes nothing.
- Reading fails (and nothing is removed) on a missing projects folder, several matching transcripts, a timeout or a permission failure; only "no transcript" and "no match in a readable folder" give "nothing to cut".
- A stopped turn whose process does not end is killed after the grace time; one that ends in time is not.

**Done when:** `pnpm exec vitest run tests/runner-rewind.test.ts tests/runner-stop.test.ts` passes and the spec records the spike's findings.

- [x] Task 1 complete

### Task 2: Stop (daemon)
**Files:** `src/clot.ts`, `src/ui-api/routes/clots.ts`, `src/daemon.ts` (only if the route needs a dependency), `packages/ui-api-schemas/src/index.ts`, `tests/clot-stop.test.ts`, a route test.
**Interfaces:**
- Produces: `Clot.stopTurn(): Promise<void>` (no-op when no chat, event, digest, worker or choice turn is live; remembers a stop asked for while a turn is being prepared); `Clot.begin` (starts every main-session turn); `POST /clots/:clot/stop` → `{ ok: true }` (also for a Clot that is not running; 404 for an unknown Clot).

**Build:**
- Implement per the Stop plumbing decision. After a stopped turn: note "Stopped.", state `idle`, session flagged interrupted, rows done, pending rows go on.
- A stopped event or digest turn is not retried (its events were taken when the turn began).
- Booked cost stays; unfinished widgets are settled by the existing end-of-turn path.

**Tests (behaviours):**
- Stop during a chat turn (fake runner): the "Stopped." note is posted, no failure note, state idle, `session.interrupted` true, the row is done.
- A second message queued behind runs after the stop; a message pushed mid-turn before the stop is done, not retried.
- Stop with no live turn changes nothing; Stop during a keep-warm turn changes nothing.
- After a stop, the next turn's prompt contains the interrupted note.
- A stop asked for while the turn is still being prepared ends the turn as it starts, with the same "Stopped." path.
- Text streamed without its final text is posted and stays after a stop.
- Route: 404 for an unknown Clot; 200 with `{ ok: true }` otherwise.

**Done when:** `pnpm exec vitest run tests/clot-stop.test.ts tests/ui-api` passes.

- [x] Task 2 complete

### Task 3: Rewind (daemon)
**Files:** `src/clot.ts`, `src/store.ts`, `src/conversation/store.ts`, `src/conversation/conversation.ts`, `src/ui-api/routes/clots.ts`, `src/daemon.ts`, `packages/ui-api-schemas/src/index.ts`, `tests/clot-rewind.test.ts`, route tests.
**Interfaces:**
- Consumes: `AgentRunner.rewindSession`, `promptIdOf` (Task 1); `Clot.stopTurn` internals (Task 2); `Workers.stop`, `Asks.withdraw`, wired into the optional `ClotDeps.workers` and `ClotDeps.asks` by `daemon.ts`; `store.resetSessionStart`.
- Produces: `Clot.rewindPlan(messageId): Promise<{ irreversible: { kind: "ask" | "pull-request"; text: string }[] }>`; `Clot.rewind(messageId): Promise<{ text: string; images: string[] }>` (images as `data:` URLs); `ConversationStore.deleteFrom(clot, seq): MessageRow[]`; `Conversation.removeFrom(clot, messageId)` emitting `message.removed` `{ clot, from }`; schemas `rewindPlanSchema`, `rewindResponseSchema`; `"message.removed"` in `UI_EVENT_TYPES`; routes `GET` and `POST /clots/:clot/messages/:id/rewind`.

**Build:**
- Implement the ordered operation and every decision in Key Decisions (hold, workers, asks, truncate, inbox/tail/notes, restart marker, irreversible list).
- Validation: unknown id or other Clot's message → 404; message not `user` kind → 404; bubble from a session other than the active one (`sessionId` differs) → 409 "That message belongs to a session that was closed."; a bubble still pending in the inbox, or whose prompt the transcript does not hold, skips truncation; a Clot that is not running answers 503.
- `Clot.init()` finishes an interrupted rewind from the `rewinding:<clot>` marker.
- A pause for the usage limit: after a cut the `resume-*` continuation rows are removed and `interrupted` cleared, unless the stopped turn began before the bubble.

**Tests (behaviours):**
- Rewind to a middle bubble deletes exactly that bubble and every later row (including `workers`, `ask`, `activity`, `note`) and images; earlier rows stay; `message.removed` is emitted once with `from` = the bubble.
- Workers of removed turns that are running are stopped; a worker from an earlier turn keeps running; a worker with no turn id is untouched; pending report rows of stopped workers are deleted.
- Open asks in the range are withdrawn and the Clot is not given notes about them; a `busy` ask is listed as irreversible and not withdrawn.
- Pending later user messages are deleted; pending events stay; the tail holds only remaining exchanges; the interrupted flag and the usage-limit continuation row are cleared.
- Rewind while a turn is live: the turn is stopped, nothing new starts until the rewind ends, no "Stopped." note survives, and the drain resumes afterwards.
- The returned text and images are the bubble's; an images-only bubble returns empty text and its images.
- A refusal or an error before truncation removes nothing and returns an error; an error after truncation still deletes the rows and answers.
- A restart with the `rewinding` marker set finishes the deletion.
- A `/close` or rollover while the rewind waits for the turn makes the rewind refuse instead of cutting the old transcript; a bubble that was ask feedback (never in the transcript) cuts at the next prompt the transcript knows; a prompt that opened the session resets it to its recap.
- A digest does not start another chunk while a rewind holds the drain.
- Dry run lists executed asks after the bubble, busy asks and the PRs of workers it would stop, and nothing else; the list is empty for a plain exchange.
- 404 for unknown, other-Clot and non-user messages; 409 for a closed-session bubble; a second concurrent rewind of the same bubble ends with 404.

**Done when:** `pnpm exec vitest run tests/clot-rewind.test.ts tests/ui-api tests/conversation-store.test.ts`, `pnpm test` and `pnpm run typecheck` pass.

- [x] Task 3 complete

### Task 4: Worker stop (daemon) and schema
**Files:** `src/ui-api/routes/workers.ts`, `src/daemon.ts`, `packages/ui-api-schemas/src/index.ts`, `tests/ui-api/` worker route test.
**Interfaces:**
- Consumes: `Workers.stop(clot, id): Promise<string>`.
- Produces: `POST /workers/:id/stop` → `{ ok: true, message: string }`; `WORKER_STATUSES` gains `"stopped"`; `workerView` maps a stopped worker without a PR to `stopped`, with a PR to `pr-open`.

**Build:**
- The route finds the worker, takes its Clot from the row (404 if unknown) and calls `Workers.stop` (the `workers` dependency is optional: 503 without it); a worker already stopped or closed answers 200 with the existing "already" message. For a worker that was running, queued or idle it also adds the note that tells the Clot (spec 2.3).
- The web app's proxy allow-list gains `workers`.
- `workersUpdated` is announced so cards redraw (find how stop already triggers `workers.updated`; if it does not, emit it from the route's dependency).

**Tests (behaviours):**
- Stopping a running worker marks it stopped, removes its worktree (existing behaviour) and emits `workers.updated`.
- `workerView` for stopped with and without a PR; unknown worker → 404; stopping twice → 200 both times.
- Stopping a running worker leaves the note for the Clot; stopping an already stopped one adds none.

**Done when:** `pnpm exec vitest run tests/ui-api` passes.

- [x] Task 4 complete

### Task 5: Web: Stop button and worker stop
**Files:** `web/components/clots/composer.tsx`, `chat-view.tsx`, `worker-card.tsx`, `web/tests/` composer and worker card tests; the `stopped` wording in `workersSummary`.
**Interfaces:**
- Consumes: `POST /clots/:clot/stop`, `POST /workers/:id/stop`, `WorkerView.status` `stopped`.
- Produces: `Composer` props `working: boolean`, `onStop: () => void`.

**Build:**
- Composer: when `working` and no text and no pictures, render the Stop button instead of Send (outline variant, `StopIcon` from Phosphor, `aria-label="Stop"`); otherwise the arrow as today. `chat-view` passes `working = state?.state === "working"` and an `onStop` that POSTs with `body: {}`; a failed request shows a toast.
- Worker card: a ghost stop icon button (`aria-label="Stop worker"`) on `queued`/`running` rows only, opening `ConfirmDialog` ("Stop this worker?", body: its title is kept as a branch, uncommitted work is lost; confirm "Stop worker"); a stopped row has a quiet "stopped" label; the footer counts stopped.
- Keep the row's link to its PR working beside the new button.

**Tests (behaviours):**
- Composer shows Stop when working and empty; the arrow when working with text, when working with only a picture, and when idle; clicking Stop calls `onStop` once.
- Worker row: stop button only for queued/running; confirming calls the route with the worker id; cancelling does nothing; `workersSummary` words for stopped.

**Done when:** `pnpm --filter web exec vitest run` and `pnpm --filter web run typecheck` and `pnpm --filter web run lint` pass.

- [x] Task 5 complete

### Task 6: Web: rewind
**Files:** `web/components/clots/chat-parts.tsx`, `message-list.tsx`, `chat-view.tsx`, `composer.tsx`, `use-chat-stream.ts`, new `use-rewind.ts`, web tests.
**Interfaces:**
- Consumes: `GET`/`POST /clots/:clot/messages/:id/rewind`, `message.removed` event.
- Produces: `UserBubble` prop `onRewind?: () => void` (button shown only when given); `Composer` `ref` of type `ComposerHandle` with `restore(text: string, images: string[])`.

**Build:**
- `use-rewind`: on click, GET the plan; if `irreversible` is empty, POST at once; else open `ConfirmDialog` with the list, and POST on "Rewind". On success call `composer.restore(text, images)`; on any failure `toast("Could not rewind. Nothing was removed.")` and leave the chat as is. Disable the button while a rewind is in flight.
- `MessageList` offers `onRewind` only for user bubbles that are not dimmed and have no `status`.
- `use-chat-stream`: on `message.removed` for this Clot, drop the item with id `from` and every item after it (use the position of `from` in `items`); `refetch` behaves as in Key Decisions.
- `Composer.restore`: text via the draft path with the existing draft after it and a blank line between; pictures appended and not cut (sending disabled above `MAX_IMAGES`, `addFiles` limited to the room left); focus the textarea and place the caret at the end of the restored text.
- Button: `ArrowCounterClockwiseIcon`, ghost `icon-xs`, `aria-label="Rewind to here"`, hover/focus reveal on pointer devices and always visible on touch (`(pointer: coarse)`), the same quiet colour as `CopyReply`.

**Tests (behaviours):**
- Rewind with an empty plan POSTs straight away and restores text and pictures; with a non-empty plan the dialog lists each line and only the "Rewind" button posts; "Cancel" posts nothing.
- A failed GET or POST shows the toast and keeps every message.
- `message.removed` removes the bubble and everything after it and keeps earlier items; a second window (a second hook instance) gets the same result.
- Restore keeps an existing draft after the restored text; restored pictures are kept, sending is disabled above six and new pictures fill only the room left.
- Only the newest refetch's page is applied; an empty page with no older messages clears the server-known rows.
- No rewind button on dimmed, sending or failed bubbles.

**Done when:** `pnpm --filter web exec vitest run`, `pnpm --filter web run typecheck` and `pnpm --filter web run lint` pass.

- [x] Task 6 complete

### Task 7: e2e, docs and design artifacts
**Files:** `web/e2e/fake-daemon.mts`, a new `web/e2e/stop-rewind.spec.ts`, `README.md`, the two Claude Design artifacts.
**Interfaces:** the fake daemon implements the four routes and `message.removed` the way the real daemon answers (same status codes and shapes, imported schemas from `@clots/ui-api-schemas`), uses the real routes and `Clot`, and adds a "slowly" turn (streams until stopped), `rewindSession`, a `workers` stub and a `/worker` control.

**Build:**
- e2e: stop during a turn (the Stop button appears, click, the note "Stopped." appears, the arrow returns); rewind of an earlier bubble without the dialog (text back in the composer, later rows gone); rewind with the dialog (list shown, cancel keeps everything, confirm removes); stop one worker (confirm dialog, row shows stopped).
- README: a "Stop and rewind" section in the chat part of the usage guide, in the README's voice for newcomers (no code internals): what Stop does and does not stop, what rewind removes, what it cannot undo.
- Claude Design (CLAUDE.md rule): **"Clots Web UI"** (https://claude.ai/artifact/6cEazNWMA5h7eiTedSTuZw) has the artboards `StopRewind`, `RewindDialog`, `WorkerStop` (desktop) and `MStopRewind` (mobile), and its `Workers` artboard shows the stop buttons and a stopped worker; **"Clots"** (https://claude.ai/artifact/C2iquQj5wikdWzjyFDaYmQ) has the Composer README/preview (outline Stop), the WorkerCard README/preview (stop button, stopped row), a new `UserBubble` component (rewind button) and the icons `stop.svg` and `arrow-counter-clockwise.svg` (named in the Icons README). Dark-theme artboards were not added.
- Documentation sync per working-standards: README ("Stop and rewind" under Using Clots), `CLAUDE.md` (architecture paragraph "Stop and rewind"; the e2e filter example has no `--`), memory and example config (none affected).

**Tests (behaviours):** the e2e specs above.

**Done when:** `pnpm run test:e2e stop-rewind` passes (no `--`: this pnpm passes it on and every spec would run); the README section exists; both artifacts show the new screens.

- [x] Task 7 complete

## Manual Verification Checklist

**Shared setup:** Docker Desktop open and `docker info` succeeding. From the repo root:
```
pnpm install
pnpm run image
pnpm run daemon
```
In a second terminal: `$env:CLOTS_DAEMON_URL="http://127.0.0.1:8788"; pnpm run web`, then open `http://localhost:3000` in the built-in browser. Use a test Clot with a repository (the test repo from the dev-environment memory) so workers can run. Send `/close` to the Clot first so it starts from a session built by the new code.

#### MV-1: Stop replaces the arrow while the Clot works
- **Setup:** none.
- **Steps:** 1. Send "Write a 500-word essay on tide pools". 2. While "is working" shows, look at the composer. 3. Type "x" in the box. 4. Delete it.
- **Expected:** step 2 shows an outline square button labelled "Stop" where the arrow was (not the primary colour); step 3 shows the arrow; step 4 shows Stop again. When the turn ends the arrow returns.
- **How the executor runs it:** built-in browser, screenshot and `find`.

#### MV-2: Stop ends the turn without an error
- **Steps:** 1. Send the same essay prompt. 2. Click "Stop" after text starts streaming. 3. Send "What did you just do?".
- **Expected:** text streamed so far stays; the note "Stopped." appears; no "Something went wrong"; the Clot's state is idle (no "is working"); the next reply acknowledges that the earlier turn was cut off. The Clot answers the new message normally.
- **How the executor runs it:** built-in browser.

#### MV-3: Stop leaves workers running
- **Steps:** 1. Ask: "Start a worker to add a one-line comment to the README, then tell me when it is done." 2. When the worker card shows "1 worker running", click "Stop" on the composer.
- **Expected:** the main turn stops ("Stopped."); the card still reads "1 worker running" and the worker keeps going; its report arrives later and the Clot replies to it.
- **How the executor runs it:** built-in browser plus `docker exec` to see the worker's process, if needed.

#### MV-4: Stop one worker
- **Steps:** 1. Start a worker as in MV-3. 2. Click the stop icon on its row ("Stop worker"). 3. Click "Cancel", then click the icon again and "Stop worker".
- **Expected:** the dialog explains the branch stays and uncommitted work is lost; Cancel changes nothing; confirming marks the row "stopped" with no stop button; a later check shows the worker's worktree is gone (`docker exec` into the Clot's container, `ls /workspace/worktrees`).
- **How the executor runs it:** built-in browser and a shell.

#### MV-5: Rewind a typo
- **Steps:** 1. Send "Whats the capitl of Frnace". 2. Wait for the reply. 3. Hover the bubble and click "Rewind to here".
- **Expected:** no dialog; the bubble and the reply vanish; the composer holds exactly "Whats the capitl of Frnace" with the caret at its end; sending a fixed version gets a normal answer.
- **How the executor runs it:** built-in browser.

#### MV-6: The Clot forgets what was rewound
- **Steps:** 1. Send "Remember the word pineapple". 2. Send "Now remember the word walrus". 3. Rewind the second bubble (step 2's). 4. Send "What two words did I ask you to remember?".
- **Expected:** the Clot knows only "pineapple" and does not mention walrus.
- **How the executor runs it:** built-in browser.

#### MV-7: Rewind restores pictures and keeps a draft
- **Steps:** 1. Attach a PNG and send "describe this". 2. Type "draft text" in the box. 3. Rewind that bubble.
- **Expected:** the composer shows "describe this", a blank line, then "draft text", and the picture thumbnail is attached.
- **How the executor runs it:** built-in browser.

#### MV-8: Rewind while the Clot works
- **Steps:** 1. Send the essay prompt. 2. While it streams, rewind that bubble.
- **Expected:** the turn stops, the bubble and partial reply vanish, the composer has the prompt, and no "Stopped." note remains; the Clot's state is idle.
- **How the executor runs it:** built-in browser.

#### MV-9: Rewind stops the workers of the removed turn only
- **Steps:** 1. Send "Start worker A to add a comment to the README" and wait for its card. 2. Send "Start worker B to add a comment to CONTRIBUTING.md". 3. While both run, rewind the step 2 bubble.
- **Expected:** worker B is stopped and its card is gone with the rest; worker A keeps running and its card stays. Rewinding the step 1 bubble instead removes both cards and stops both.
- **How the executor runs it:** built-in browser plus a worktree listing.

#### MV-10: The confirm dialog lists what stays done
- **Steps:** 1. Have the Clot open a pull request via a worker (ask it to make a one-line change and open a PR) and let it finish. 2. Rewind the bubble that asked.
- **Expected:** the dialog "Rewind to here?" lists the pull request; "Cancel" keeps everything; "Rewind" removes the rows and the pull request on GitHub stays open.
- **How the executor runs it:** built-in browser and `gh pr list` on the test repository.

#### MV-11: Bubbles of an older session have no button
- **Steps:** 1. Send `/close`. 2. Look at bubbles above the new session's start.
- **Expected:** older bubbles are dimmed and show no rewind button on hover or focus; new ones do.
- **How the executor runs it:** built-in browser.

#### MV-12: Two windows stay in step
- **Steps:** 1. Open the chat in two browser tabs. 2. Rewind a bubble in tab one.
- **Expected:** tab two drops the same bubble and later rows without a reload; its composer is unchanged.
- **How the executor runs it:** built-in browser, two tabs.

#### MV-13: Failure leaves the chat intact
- **Steps:** 1. Stop the daemon. 2. Click rewind on a bubble.
- **Expected:** a toast "Could not rewind. Nothing was removed."; every message still shows; after restarting the daemon, the chat is unchanged.
- **How the executor runs it:** built-in browser plus stopping and restarting the daemon (kill what listens on 8787).

#### MV-14: Touch visibility
- **Steps:** 1. Resize the pane to the mobile preset (375x812). 2. Open a chat with bubbles.
- **Expected:** the rewind button is visible on every eligible bubble without hovering; Stop and the composer fit at that width. Reset the viewport to desktop afterwards.
- **How the executor runs it:** `resize_window` in the built-in browser. A check on a real phone is `[user-only]` (needs the user's device).

#### MV-15: Regression: sending, retrying, mid-turn messages
- **Steps:** 1. Send a normal message. 2. While the Clot works, type a second message and press Enter. 3. Make a send fail without the unreachable banner (the web app's send route answering an error, as the e2e fake daemon can), then press Retry.
- **Expected:** the first two behave as before this change: the mid-turn message is delivered into the running turn. In step 3 the message shows "Not sent." and sends on Retry. (Stopping the daemon does not reach this path: Send is disabled once the "Can't reach the Clots daemon" banner shows.)
- **How the executor runs it:** step 3 is covered by the web unit tests; steps 1 and 2 in the built-in browser.

## Out of Scope
- Undoing a rewind; undoing what removed turns did outside the Clot (emails, PRs, browser actions).
- Escape-to-stop, stopping from the rail or notifications, a "stop everything" button.
- Rewinding to non-user messages, editing a message in place, or branching a conversation.
- Stopping Teach recordings or browser takeover (their own controls stay).

## Implementation Notes
- The session is cut by truncating its transcript file in the container (`src/agent/rewind.ts`: `promptIdOf`, `planCut`, `RewindRefusedError`; `container.ts`: `readSession`, `truncateSession`; `SdkRunner.rewindSession`). Spec 3.4 records why the SDK's `resumeSessionAt` is not used.
- A pushed mid-turn message is stored by Claude Code as a `queued_command` attachment whose `source_uuid` is the UUID the daemon sent, so it can be rewound on its own.
- `Clot` has `stopTurn`, `begin`, `rewindPlan`, `rewind`, `RewindError`, optional `workers` and `asks` dependencies, a `holdDrain` flag and a `rewinding:<clot>` state marker; `Conversation` has `removeFrom`; the stream has `message.removed`.
- Web: `Composer` takes `working`, `onStop` and a `ref` (`ComposerHandle.restore`); `UserBubble` takes `onRewind`; `use-rewind.ts` holds the flow.
- The failure toasts of the stop buttons ("Could not stop. Try again.", "Could not stop the worker. Try again.") are not in the spec.
- The spike's throwaway sessions (about twenty, under `/home/clot/.claude/projects/-workspace/` in `clot-encryptify`) are harmless test transcripts left in that container.
- Verified live on `encryptify` in one clean-context round (MV-1 to MV-15, except the real-phone part of MV-14 and step 3 of MV-15, which stopping the daemon cannot reach). The kill fallback against a real running command, stop while a turn is prepared, and the Clot's reaction to the stopped-worker note were checked by tests only.
- `tests/claritee-pool.test.ts` can time out under load in a full `pnpm test` run; it passes alone (unrelated).
- Left for a follow-up: widget submissions of removed messages, delivery ids for a choice ask's typed feedback, a single database transaction for the commit (spec 5.1).

## Differences after polish

- **Rewind replaces the composer** (spec 3.2 step 6 and section 4; plan Key Decisions "Composer restore", Task 6 Build and its restore test, MV-7). Said: the restored text first, the draft that was already typed after it with a blank line between, and the restored pictures appended to those already attached (never cut at six). Now: `ComposerHandle.restore(text, images)` replaces the box. The text becomes exactly the rewound message's text and the attached pictures become exactly its pictures (typed text and attached pictures are discarded; a message with no pictures clears the attached ones). Still through `edit()`/`writeDraft`, the caret still goes to the end of the restored text and the textarea is focused. The rest of the picture rule stands: restored pictures are not cut at `MAX_IMAGES`, sending is disabled above it, `addFiles` fills only the room left. Why: the user decided a rewind puts the message back as it was, not merged with whatever was in the box. MV-7 now expects the composer to hold exactly "describe this" with the picture attached and "draft text" gone. Tests: `web/tests/composer-stop.test.tsx` (typed text replaced, attached pictures replaced, a picture-less restore clears them). README "Stop and rewind" says what was typed or attached is replaced.
- **Stop during the Clot's preparation of a turn** (spec 2.2 bullet "The Stop button shows as soon as the Clot is `working`, but a turn is still being prepared", the Testing line for the stop asked for while a turn is prepared; plan Key Decisions "Stop plumbing", Task 2 test "A stop asked for while the turn is still being prepared ends the turn as it starts"). Root cause, found live: before a main-session turn's SDK session exists the Clot spends about 8 s preparing it (memory sync 3 s, routing call 4 s, then 1.8 s from process spawn to the session's `init` message), all with the state `working` and no text. A stop in that time was remembered and applied by `begin` right after `startTurn`, but an SDK `interrupt()` sent before the session's `system/init` message is a no-op (it resolved before init), so the turn ran on, streamed text, and ended only when the 5 s kill fallback fired. Pressing Stop again after text began worked, which is what the user saw. Extended thinking is not the cause: an interrupt sent after `init`, while the model is thinking, ends the turn in about 35 ms. Now: (1) `TurnHandle.stop()` in the runner holds the interrupt until the session's init message has been seen (`begun`) and sends it then; the kill fallback is armed at `stop()` as before. (2) `Clot.begin` no longer starts a session when a stop was asked for during preparation: it returns a finished handle (`ok: false`), the message never reaches the session, and `process()` takes the usual "Stopped." path. In that case the session is not flagged interrupted (nothing was cut off; an earlier mark stays, since its note was never delivered) (`turnNotStarted`). (3) A stop asked for while the router decides does not wait for the routing call: `Clot.decide` races it against the stop (`wakeOnStop`), used by the chat, event and digest turns. The memory sync before it is still waited for (at most about 3 s). Measured on `encryptify` through the UI API: Stop at 1 s took 2.1 s to idle (waits out the memory sync), at 5 s 0.5 s, at 9 s (session starting) 3.7 s; from the composer in the browser, Stop at 3.0 s showed "Stopped." at 3.8 s. Before the fix a stop at 3 s took 10 to 12 s and the Clot streamed text meanwhile. Tests: `tests/runner-stop.test.ts` (the fake session now announces itself and ignores an earlier interrupt; a stop before the session has begun sends no interrupt until it has) and `tests/clot-stop.test.ts` (a stop during preparation starts no session and leaves no interrupted mark; a stop during routing does not wait for the router; an earlier mark is kept). The existing prepared-turn test no longer expects a runner call or `stops: 1`.
- Left as is: after the interrupt the runner still asks for the context usage (about 1.9 s), so even a stop of a running session shows "Stopped." about 2 to 3 s after the press.
