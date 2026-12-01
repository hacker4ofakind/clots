# Stop and Rewind Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: pro-skills:executing-plans. This plan gives structure and decisions, not code. You write the implementation (TDD per task). Track tasks with the checkboxes. After all tasks, run the **Manual Verification Checklist** (or hand it to the user if they asked to do it), then fill in **Implementation Notes**.

**Goal:** A Stop button that ends the Clot's running turn, a stop button per running worker, and a rewind button on each user bubble that removes that message and everything after it (chat and session), stops the workers those turns started, and puts the message back in the composer.
**Specs:** `.superpowers/specs/2026-12-01-clots-stop-and-rewind-design.md` (parent designs: `2026-11-23-clots-stage-4a-web-ui-design.md`, `2026-10-10-clots-design.md`).
**Architecture:** The daemon gets `Clot.stopTurn()` and `Clot.rewind()` (serialised against the drain loop), two UI routes plus a dry-run, a `message.removed` stream event, and `SdkRunner.rewindSession()` that truncates the Clot's SDK session. The web app adds a Stop state to the composer, a rewind button and confirm dialog on user bubbles, and a stop button on worker rows.
**Tech Stack:** Node + TypeScript daemon (vitest), `@anthropic-ai/claude-agent-sdk` (`resumeSessionAt`, `resumeDropsTurn`), better-sqlite3, zod schemas in `packages/ui-api-schemas`, Next.js web app (vitest, Playwright e2e against `web/e2e/fake-daemon.mts`).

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
- `src/agent/runner.ts` (modify): a deterministic UUID on every user message the runner sends (`promptId`), `TurnHandle.push` takes one, new `rewindSession`.
- `src/agent/container.ts` or the module that holds `sessionExists`/`deleteSession` (modify): a helper that reads a session's transcript in the container.
- `src/clot.ts` (modify): `stopTurn`, `rewindPlan`, `rewind`, a drain hold, the stopped branch of `process`.
- `src/store.ts` (modify): inbox row deletion, tail rebuild, session id replacement, notes after a given seq.
- `src/conversation/store.ts` (modify): list/delete rows from a seq, ask-history after a seq.
- `src/conversation/conversation.ts` (modify): `removeFrom` emitting `message.removed`.
- `src/ui-api/routes/clots.ts`, `src/ui-api/routes/workers.ts` (modify): the routes. `src/daemon.ts` (modify): pass `Workers`, `asks` and the Clot map to them.
- `packages/ui-api-schemas/src/index.ts` (modify): `message.removed` event, `stopped` status, rewind schemas.
- `web/components/clots/composer.tsx`, `chat-view.tsx`, `chat-parts.tsx`, `message-list.tsx`, `use-chat-stream.ts`, `worker-card.tsx` (modify); a new `use-rewind.ts` for the rewind flow.
- `web/e2e/fake-daemon.mts` (modify): the new routes and event.
- Tests: `tests/clot-stop.test.ts`, `tests/clot-rewind.test.ts`, `tests/runner-rewind.test.ts` (new), `tests/ui-api/` route tests, `web/tests/` unit tests, a `web/e2e/` spec.
- `README.md` (modify), both Claude Design artifacts (update).

## Key Decisions & Gotchas
- **The prompt UUID is the anchor.** Every user message the daemon feeds the session (first prompt of a turn, and mid-turn pushes) is sent with `SDKUserMessage.uuid` = a UUID derived deterministically from the chat message id (hash of the id into UUID shape, so it needs no storage). At rewind time the daemon finds that entry in the session transcript and takes its `parentUuid` as the truncation point (spec 3.4); no new columns. The spike (Task 1) confirms it; if the CLI does not keep the supplied UUID in the transcript, fall back to recording, per message, the UUID of the last session entry seen before the push, and update spec 3.4 in place.
- **Spike first (Task 1), against a real container,** answering: does the CLI keep a supplied user-message UUID; does `resume` + `resumeSessionAt` + `resumeDropsTurn` truncate in place or does it need `forkSession`; does cutting before a mid-turn push (a parent that may be an assistant `tool_use` or a `tool_result`) resume cleanly. If a mid-turn cut is not safe, the decided fallback is: a bubble pushed into a running turn rewinds to the first bubble of that turn, and the dialog and the restored composer text cover all bubbles of that turn (joined by blank lines). Update spec 3.1 and 3.4 in place if this happens.
- **`rewindSession(sessionId, promptId)` hides fork versus in-place.** It returns the session id to continue with; `Clot.rewind` stores it via a new `store.replaceSessionId(old, new)` only when it differs (the row keeps seed, roster state and counters). A prompt UUID that is not in the transcript (pushed but never consumed, or the session never responded) is not an error: nothing to cut. A CLI refusal (`Resume rejected by --resume-drops-turn:` prefix) is an error: nothing is removed.
- **Stop plumbing.** `Clot.live.stop()` makes `done` resolve with `ok: false`; `process()` then posts the failure note. Add a `stopRequested` flag set by `stopTurn()` and read in `process()` right after the turn: when set, post "Stopped." instead, set state `idle`, keep `store.setInterrupted(session.id, true)` (the failure branch does not set it for a plain failure, so set it explicitly), and `return true` so the drain loop goes on with pending rows. `finishRunning` already marks the running rows done, including mid-turn pushed ones. Ignore keep-warm turns (`liveKind === "keep-warm"`). Do not confuse this with the SDK `Stop` hook (`onStop`, the widget check).
- **Rewind must hold the drain.** After the live turn is stopped, `drain()` would immediately start the next pending row. Add a `holdDrain` flag: `drain()` returns early while set; `rewind` sets it, stops the turn, awaits the end of the running `process()` (wait until `draining` is false), does its work, clears the flag and calls `drain()`. `onMessage` during a rewind enqueues as usual and does not push into the dead turn. Everything `process()` posts after the stop (activity summary, "Stopped.") lands after the bubble, so the row deletion below removes it.
- **Which workers a rewind stops.** Deleted chat rows of kind `workers` carry `ref` = turn id; the workers to stop are `store.workersOfTurn(ref)` of each deleted `workers` row that are `queued`, `running` or `idle`. Workers started without a turn id are not reachable this way and are left alone. Stop them with `Workers.stop(clot, id)` in parallel (`Promise.allSettled`); a worker already stopped or closed is skipped. A pending inbox row of kind `worker` whose `worker_id` was stopped is deleted (the worker makes no report).
- **Asks.** For each open ask whose `ask` chat row is in the removed range, call `asks.withdraw(id, "rewound")` before the rows are deleted (it posts a note into the chat range and adds Clot notes; the rows go with the range; the notes added during the rewind, found by recording the highest `notes.seq` before the withdrawals, are deleted so the Clot is not told about asks it no longer remembers). An ask in state `busy` (being carried out) is never withdrawn; it is listed as irreversible.
- **Inbox, tail, notes.** Delete pending rows of kind `message` received at or after the bubble (the user's later messages), the bubble's own row, and pending `worker` rows of stopped workers. Pending `event`/`digest` rows stay: they are information the Clot has not seen yet. The routing tail has no timestamps, so clear it and refill it from the last four remaining `user`/`clot` chat messages in the same shape `appendTail` is called with. Notes pending from before the bubble stay (true statements the Clot has not read). Events and their store rows are never deleted.
- **Irreversible list (dry run).** `GET .../rewind` returns `{ irreversible: { kind: "ask" | "pull-request"; text: string }[] }`, built from `ask_history` rows closed after the bubble with an executed outcome (kind and summary; reuse the outcome words the ask kinds already record, and treat anything other than withdrawn, declined, blocked and failed as executed), asks that are `busy` now, and pull requests (`prUrl`) of the workers a rewind would stop. The POST recomputes nothing for the user: the web app confirms on the GET's answer, then POSTs.
- **Point of no return** is the truncation. Order: stop turn, hold, workers, asks, truncate, delete rows and inbox/tail, answer. Anything that fails before truncation aborts with nothing removed (workers already stopped stay stopped; say so in the log). After truncation, errors are logged and the rewind still answers with the text. Record the rewind target in `state` (`rewinding:<clot>` = bubble id) before truncating and clear it at the end; `Clot.init()` finishes a leftover one (delete rows after the bubble) before draining.
- **`message.removed` event** carries `{ clot, from: <message id> }`: every row at or after that message is dropped by the client. Resync (`resync` event) already refetches and merges, but the merge never deletes, so the stream handler must truncate `items` itself. A window that missed the event drops stale rows on its next full load; also make `refetch` in `use-chat-stream` drop items the server no longer has among the ids of its own range (page-limited: only for items newer than the oldest id the page returned).
- **Composer restore** goes through `edit()`/`writeDraft` (the draft path), so it survives navigating away; the existing draft is kept after the restored text with a blank line between. Pictures come back as data URLs (the daemon returns stored images base64-encoded as `data:` URLs, so `Draft.images` takes them unchanged; respect `MAX_IMAGES`).
- **Worker card.** `workerView` folds `stopped` into `pr-open` when a PR exists, else `stopped`. The stop button shows for `queued`/`running` rows only; the card's footer summary counts stopped separately ("N stopped").
- **Rewind from a stale window:** bubble from a closed session answers 409; unknown id 404. Bubble ownership is checked against the Clot in the URL.
- **Don't** add Escape-to-stop, undo of a rewind, or a rewind of non-user messages.

## Tasks

### Task 1: Spike and runner support
**Files:** `src/agent/runner.ts`, the container helper module, `tests/runner-rewind.test.ts`, a throwaway script in the scratchpad (not committed), `.superpowers/specs/2026-12-01-clots-stop-and-rewind-design.md` (section 3.4 and 3.1 updated in place with the findings).
**Interfaces:**
- Produces: `TurnRequest.promptId?: string`; `TurnHandle.push(text, effort?, images?, promptId?)`; `promptIdOf(messageId: string): string` (deterministic UUID); `AgentRunner.rewindSession(sessionId: string, promptId: string): Promise<{ sessionId: string; cut: boolean }>` (`cut` false when the prompt is not in the transcript).

**Build:**
- Run the spike on a real Clot container (Docker up, `docker info` succeeds): send two turns, then a third with a push mid-turn that involves a tool call; resume with `resumeSessionAt` set to the parent of a chosen prompt, with and without `resumeDropsTurn`, and with `forkSession`. Record in the spec what happened, per the Key Decisions questions.
- Send `promptIdOf(id)` as `uuid` on the first prompt and on pushes; `startTurn` takes `req.promptId`, `push` the fourth argument.
- Implement `rewindSession` on the confirmed mechanism, reading the transcript the way `sessionExists`/`deleteSession` already reach the container.
- Map the CLI's refusal (message prefix `Resume rejected by --resume-drops-turn:`) to a typed error the daemon treats as "nothing removed".

**Tests (behaviours):**
- `promptIdOf` is stable for one id, differs between ids and is a valid UUID.
- With a fake container transcript, a prompt present gives its parent as the cut point and `cut: true`; an absent prompt gives `cut: false` and no resume.
- A refusal from the CLI surfaces as the typed error, with nothing changed.

**Done when:** `pnpm exec vitest run tests/runner-rewind.test.ts` passes and the spec records the spike's findings.

- [x] Task 1 complete

### Task 2: Stop (daemon)
**Files:** `src/clot.ts`, `src/ui-api/routes/clots.ts`, `src/daemon.ts` (only if the route needs a dependency), `packages/ui-api-schemas/src/index.ts`, `tests/clot-stop.test.ts`, a route test.
**Interfaces:**
- Produces: `Clot.stopTurn(): Promise<void>` (no-op when no chat, event, digest, worker or choice turn is live); `POST /clots/:clot/stop` → `{ ok: true }` (404 for an unknown Clot).

**Build:**
- Implement per the Stop plumbing decision. After a stopped turn: note "Stopped.", state `idle`, session flagged interrupted, rows done, pending rows go on.
- A stopped event or digest turn is not retried (its events were taken when the turn began).
- Booked cost stays; unfinished widgets are settled by the existing end-of-turn path.

**Tests (behaviours):**
- Stop during a chat turn (fake runner): the "Stopped." note is posted, no failure note, state idle, `session.interrupted` true, the row is done.
- A second message queued behind runs after the stop; a message pushed mid-turn before the stop is done, not retried.
- Stop with no live turn changes nothing; Stop during a keep-warm turn changes nothing.
- After a stop, the next turn's prompt contains the interrupted note.
- Route: 404 for an unknown Clot; 200 with `{ ok: true }` otherwise.

**Done when:** `pnpm exec vitest run tests/clot-stop.test.ts tests/ui-api` passes.

- [x] Task 2 complete

### Task 3: Rewind (daemon)
**Files:** `src/clot.ts`, `src/store.ts`, `src/conversation/store.ts`, `src/conversation/conversation.ts`, `src/ui-api/routes/clots.ts`, `src/daemon.ts`, `packages/ui-api-schemas/src/index.ts`, `tests/clot-rewind.test.ts`, route tests.
**Interfaces:**
- Consumes: `AgentRunner.rewindSession`, `promptIdOf` (Task 1); `Clot.stopTurn` internals (Task 2); `Workers.stop`, `Asks.withdraw`.
- Produces: `Clot.rewindPlan(messageId): Promise<{ irreversible: { kind: "ask" | "pull-request"; text: string }[] }>`; `Clot.rewind(messageId): Promise<{ text: string; images: string[] }>` (images as `data:` URLs); `ConversationStore.deleteFrom(clot, seq): MessageRow[]`; `Conversation.removeFrom(clot, messageId)` emitting `message.removed` `{ clot, from }`; schemas `rewindPlanSchema`, `rewindResponseSchema`; `"message.removed"` in `UI_EVENT_TYPES`; routes `GET` and `POST /clots/:clot/messages/:id/rewind`.

**Build:**
- Implement the ordered operation and every decision in Key Decisions (hold, workers, asks, truncate, inbox/tail/notes, restart marker, irreversible list).
- Validation: unknown id or other Clot's message → 404; message not `user` kind → 404; bubble from a session other than the active one (`sessionId` differs) → 409 "That message belongs to a session that was closed."; a bubble still pending in the inbox, or in a session that has not started, skips truncation.
- `Clot.init()` finishes an interrupted rewind from the `rewinding:<clot>` marker.
- A pause for the usage limit: a rewind that removes the interrupted turn also removes the queued `resume-*` continuation row and clears `interrupted`.

**Tests (behaviours):**
- Rewind to a middle bubble deletes exactly that bubble and every later row (including `workers`, `ask`, `activity`, `note`) and images; earlier rows stay; `message.removed` is emitted once with `from` = the bubble.
- Workers of removed turns that are running are stopped; a worker from an earlier turn keeps running; a worker with no turn id is untouched; pending report rows of stopped workers are deleted.
- Open asks in the range are withdrawn and the Clot is not given notes about them; a `busy` ask is listed as irreversible and not withdrawn.
- Pending later user messages are deleted; pending events stay; the tail holds only remaining exchanges; the interrupted flag and the usage-limit continuation row are cleared.
- Rewind while a turn is live: the turn is stopped, nothing new starts until the rewind ends, no "Stopped." note survives, and the drain resumes afterwards.
- The returned text and images are the bubble's; an images-only bubble returns empty text and its images.
- A refusal or an error before truncation removes nothing and returns an error; an error after truncation still deletes the rows and answers.
- A restart with the `rewinding` marker set finishes the deletion.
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
- The route finds the worker, takes its Clot from the row (404 if unknown) and calls `Workers.stop`; a worker already stopped or closed answers 200 with the existing "already" message.
- `workersUpdated` is announced so cards redraw (find how stop already triggers `workers.updated`; if it does not, emit it from the route's dependency).

**Tests (behaviours):**
- Stopping a running worker marks it stopped, removes its worktree (existing behaviour) and emits `workers.updated`.
- `workerView` for stopped with and without a PR; unknown worker → 404; stopping twice → 200 both times.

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
- Produces: `UserBubble` prop `onRewind?: () => void` (button shown only when given); `Composer` ref/prop `restore(text: string, images: string[])` (a `restoring` prop with a counter key, or an imperative handle, whichever fits the existing patterns).

**Build:**
- `use-rewind`: on click, GET the plan; if `irreversible` is empty, POST at once; else open `ConfirmDialog` with the list, and POST on "Rewind". On success call `composer.restore(text, images)`; on any failure `toast("Could not rewind. Nothing was removed.")` and leave the chat as is. Disable the button while a rewind is in flight.
- `MessageList` offers `onRewind` only for user bubbles that are not dimmed and have no `status`.
- `use-chat-stream`: on `message.removed` for this Clot, drop the item with id `from` and every item after it (list order is by `createdAt`/arrival; use the position of `from` in `items`); on `refetch`, drop local items the server no longer returns within the range the page covers.
- `Composer.restore`: text via the draft path with the existing draft after it and a blank line between; pictures appended up to `MAX_IMAGES`; focus the textarea and place the caret at the end of the restored text.
- Button: `ArrowCounterClockwiseIcon`, ghost `icon-xs`, `aria-label="Rewind to here"`, hover/focus reveal on pointer devices and always visible on touch (`(pointer: coarse)`), the same quiet colour as `CopyReply`.

**Tests (behaviours):**
- Rewind with an empty plan POSTs straight away and restores text and pictures; with a non-empty plan the dialog lists each line and only the "Rewind" button posts; "Cancel" posts nothing.
- A failed GET or POST shows the toast and keeps every message.
- `message.removed` removes the bubble and everything after it and keeps earlier items; a second window (a second hook instance) gets the same result.
- Restore keeps an existing draft after the restored text; restored images respect the limit of six.
- No rewind button on dimmed, sending or failed bubbles.

**Done when:** `pnpm --filter web exec vitest run`, `pnpm --filter web run typecheck` and `pnpm --filter web run lint` pass.

- [x] Task 6 complete

### Task 7: e2e, docs and design artifacts
**Files:** `web/e2e/fake-daemon.mts`, a new `web/e2e/stop-rewind.spec.ts`, `README.md`, the two Claude Design artifacts.
**Interfaces:** the fake daemon implements the four routes and `message.removed` the way the real daemon answers (same status codes and shapes, imported schemas from `@clots/ui-api-schemas`).

**Build:**
- e2e: stop during a turn (the Stop button appears, click, the note "Stopped." appears, the arrow returns); rewind of an earlier bubble without the dialog (text back in the composer, later rows gone); rewind with the dialog (list shown, cancel keeps everything, confirm removes); stop one worker (confirm dialog, row shows stopped).
- README: a "Stop and rewind" section in the chat part of the usage guide, in the README's voice for newcomers (no code internals): what Stop does and does not stop, what rewind removes, what it cannot undo.
- Claude Design (CLAUDE.md rule): update **"Clots Web UI"** (https://claude.ai/artifact/6cEazNWMA5h7eiTedSTuZw) with the Stop state of the composer, the rewind button on a bubble (hover and touch), the confirm dialog with its list, and the worker row stop button with its confirm; update **"Clots"** (https://claude.ai/artifact/C2iquQj5wikdWzjyFDaYmQ) only for new icon usage (stop square, counter-clockwise arrow) and the outline Stop button. Read each artifact first (`action: "read"`) and build on the live version.
- Documentation sync per working-standards: check README, `CLAUDE.md` (no new gotcha expected; add one only if the build teaches one), memory, example config (none expected), and name what changed in the final report.

**Tests (behaviours):** the e2e specs above.

**Done when:** `pnpm run test:e2e -- stop-rewind` passes; the README section exists; both artifacts show the new screens.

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
- **Steps:** 1. Send a normal message. 2. While the Clot works, type a second message and press Enter. 3. With the daemon stopped, send a message, then start it and press Retry.
- **Expected:** all three behave as before this change: the mid-turn message is delivered into the running turn; the failed one shows "Not sent." and sends on Retry.
- **How the executor runs it:** built-in browser.

## Out of Scope
- Undoing a rewind; undoing what removed turns did outside the Clot (emails, PRs, browser actions).
- Escape-to-stop, stopping from the rail or notifications, a "stop everything" button.
- Rewinding to non-user messages, editing a message in place, or branching a conversation.
- Stopping Teach recordings or browser takeover (their own controls stay).

## Implementation Notes
_Filled in by the executor; the full list of deviations is under "Differences in execution" below._

- The session is cut by truncating its transcript file in the container (`src/agent/rewind.ts`: `promptIdOf`, `planCut`, `RewindRefusedError`; `container.ts`: `readSession`, `truncateSession`; `SdkRunner.rewindSession`), not by `resumeSessionAt`/`resumeDropsTurn`. Spec 3.4 records the spike's findings.
- A pushed mid-turn message is stored by Claude Code as a `queued_command` attachment whose `source_uuid` is the UUID the daemon sent, so it can be rewound on its own (no fallback to the turn's first bubble was needed).
- `Clot` gained `stopTurn`, `rewindPlan`, `rewind`, `RewindError`, optional `workers` and `asks` dependencies, a `holdDrain` flag and a `rewinding:<clot>` state marker; `Conversation` gained `removeFrom`; the stream gained `message.removed`.
- Web: `Composer` takes `working`, `onStop` and a `ref` (`ComposerHandle.restore`); `UserBubble` takes `onRewind`; `use-rewind.ts` holds the flow; the app's proxy allow-list (`web/app/api/d/[...path]/route.ts`) gained `workers`.
- `pnpm run test:e2e -- <name>` runs every spec with this pnpm (the `--` is passed on); use `pnpm run test:e2e <name>`. CLAUDE.md is corrected.
- `tests/claritee-pool.test.ts` timed out once under load during a full `pnpm test` run and passed alone and on the next run (unrelated).

## Differences in execution

- **Task 1, spec 3.4 / Key Decisions (truncation mechanism).** The plan had `rewindSession` resume with `resumeSessionAt` (+ `resumeDropsTurn`, or `forkSession`). The spike (real container, Haiku session with a tool call and a mid-turn push) showed: the supplied user-message UUID is kept (turn-start prompt: a `user` entry with that `uuid`; mid-turn push: an `attachment` of type `queued_command` with `source_uuid` = that UUID); `resume` + `resumeSessionAt` truncates in place (same session ID; `forkSession` gives a new ID) and a cut after a `tool_result` resumes cleanly; but it only takes effect together with a prompt (a prompt-less resume writes nothing, so the cut is lost) and so would cost a model call; and `resumeDropsTurn` (which must name the turn-start entry's `uuid`) refuses a range that holds a queued push (even the daemon's own) and refuses a push as the turn start. So `rewindSession(sessionId, promptId)` reads the transcript and keeps the file's lines up to the parent of the anchor (`head -n`, the removed part kept as `<id>.jsonl.rewind-backup`); resuming from the cut file was checked for a turn-start cut and a mid-turn cut. The daemon's own guard: `RewindRefusedError` (nothing changed) when the discarded part holds a `queued_command` with no `source_uuid`. Consequences: the result is `{ sessionId, cut, empty? }` and `sessionId` is always the same (no `store.replaceSessionId`); `AgentRunner.rewindSession` is optional on the interface (the test fakes of other suites do not have it); the CLI's `Resume rejected by --resume-drops-turn:` mapping does not apply (there is no CLI call), the typed error is `RewindRefusedError`.
- **Task 1, empty session.** A prompt that opened its session has no parent: `rewindSession` deletes the transcript (`empty: true`) and the daemon resets the session (`store.resetSessionStart`: not started, with the recap it began with). To restore the recap `sessions` gained a `first_seed` column (set by `markSessionStarted`). Not in the spec.
- **Task 1 spike leftovers.** The spike's throwaway sessions (about twenty, `-workspace` project folder, under `/home/clot/.claude/projects/-workspace/` in `clot-encryptify`) were left there: the cleanup command was refused by the permission check. They are harmless test transcripts.
- **Task 2, Stop keeps streamed text.** A stopped turn may leave text that was streamed with no final text; the stopped branch of `process()` posts it (under the ID its deltas used) so it stays in the chat, as spec 2.2 says. Added `Clot.streamed`.
- **Task 2, routes.** `POST /clots/:clot/stop` answers `{ ok: true }` for a known Clot that is not running (nothing to stop) and 404 for an unknown one. The web app's failure toast text ("Could not stop. Try again.", "Could not stop the worker. Try again.") is mine; the spec gives none.
- **Task 3, interrupted flag.** After a cut: the flag is cleared (and the queued `resume-*` rows removed) unless the stopped turn began before the message (`turn.receivedAt < bubble.createdAt`, i.e. the message was pushed into it), in which case it stays set so the Clot is told the turn was cut off. The spec only says a rewind that removes the interrupted turn clears it.
- **Task 3, irreversible list.** Pull requests listed are those of every worker of the removed turns that has one (not only the ones the rewind stops): their pull requests stay in either case. Ask lines read `<summary>: <outcome>` (or `<summary> (being carried out now)`). "Executed" for an ask history row is `result === "approved"` (rows from before results were kept: an outcome not starting with withdrawn/declined/blocked/failed).
- **Task 3, restart window.** The `rewinding:<clot>` marker is set before the truncation and recovery re-runs `rewindSession` (a second cut finds the prompt gone, so it is a no-op). A crash in the instants between the cut and the deletion of an `empty` rewind would leave the session marked started with no transcript; accepted, not handled.
- **Task 3, `ClotDeps`.** `workers?` and `asks?` (optional) were added to `ClotDeps` instead of passing `Workers`/`Asks` to the route; `daemon.ts` wires `workers.stop` and `asks.withdraw`. `Conversation.removeFrom` returns the removed rows; a rewind with the Clot not running answers 503 from the route.
- **Task 4.** `registerWorkerRoutes(api, { store, workers? })`: `workers` is optional (503 without it) so the existing callers need no change. The app's proxy had to allow `workers` (`AREAS`), which the plan did not list.
- **Task 5/6, web.** `Composer.restore` is an imperative handle (`ref` prop, `ComposerHandle`), the restored pictures are appended to the ones already attached. The refetch in `use-chat-stream` drops local messages the server no longer returns from the page's first message on, except those the stream brought while the request was in flight (tracked by id, not by time) and ones not sent yet; a `message.removed` for a message the window does not hold triggers a refetch.
- **Task 7, e2e.** The fake daemon needed a "slowly" turn (streams until stopped), `rewindSession`, a `workers` stub and a `/worker` control; the real routes and `Clot` are used otherwise. `pnpm run test:e2e stop-rewind` (no `--`), see Implementation Notes.
- **Task 7, Claude Design.** "Clots Web UI": new artboards `StopRewind`, `RewindDialog`, `WorkerStop` (desktop page) and `MStopRewind` (mobile page); `Workers` now shows the stop buttons and a stopped worker. "Clots": the Composer README/preview (outline Stop), WorkerCard README/preview (stop button, stopped row), a new `UserBubble` component (rewind button), and two icons (`stop.svg`, `arrow-counter-clockwise.svg`) copied from the canvas's assets; the Icons README names them. No dark-theme artboards were added.
- **Documentation sync.** README ("Stop and rewind" under Using Clots), CLAUDE.md (architecture paragraph; e2e filter example corrected), both Claude Design artifacts. No config key, memory file or example config is affected. The spec's header still says "design, not yet built" (left for the consolidation).

## Differences after verification

One verifier round (MV-1 to MV-15, real Clot `encryptify`): everything passed except the two defects below, plus one gap the verifier saw. MV-15 step 3 ("Not sent." with Retry) could not be reproduced: once the "Can't reach the Clots daemon. Retrying…" banner shows, Send is disabled, so the failed-send path was not reached (not changed by this stage); MV-14's real-phone part was not run.

- **Spec 2.2 / 3.2 (Stop and rewind end the turn), `TurnHandle.stop()`.** It closed the input and interrupted the session, and nothing more. A running tool (a worker's `sleep 150`) held the interrupt back, so `Workers.stop` (`endLive` awaits the turn) and with it a rewind that stops workers did not finish until the command did (about 90 s for a stop, about 2 minutes for a rewind), and the card showed "stopped" while the bubble stayed. Now `stop()` also arms a timer (`RunnerOptions.stopKillMs`, default 5 s) that kills the turn's Claude Code process in the container (`killSession` on the id it started or resumed) if the turn has not ended by then; a turn that ends in time clears it. `tests/runner-stop.test.ts`.
- **Spec 2.2 (Stop with a turn being prepared), `Clot.stopTurn`.** The Stop button appears as soon as the Clot is `working`, but `process()` still runs `beforeTurn` and the routing before the session starts; `stopTurn` found no live turn and did nothing, so the turn streamed in full. Now a stop asked for while a row is being processed (`liveRow` set, no live turn) is remembered (`stopRequested`), and the new `Clot.begin` (used by the four main-session turn starts) stops the turn as it starts, so the usual "Stopped." path follows. Test in `tests/clot-stop.test.ts`.
- **Spec 2.3 (stop button on a worker row), `POST /workers/:id/stop`.** The Clot was not told: it kept mentioning the stopped worker and said it had "disappeared without sending a report". The route now adds a note ("The user stopped worker <id> ("<title>") with the stop button on its card. It makes no report; its branch stays.") when the worker was running, queued or idle. A rewind adds none (the Clot forgets those turns). Test in `tests/ui-api/workers-prefs.test.ts`.
- **Not changed.** About 40 s between sending a message and "is working" appeared once and could not be repeated. A mobile "Stop" tap that was not answered could not be told from a missed tap; the early-Stop fix above is the likely cause. Enter does not send in the mobile layout (the arrow does), taken as intended.
- **Not re-checked by a verifier after the fixes** (checked by unit tests, typecheck, lint and the stop-rewind e2e only): the kill fallback against a real running command, stop-while-preparing against a real Clot, and the Clot's reaction to the new stopped-worker note.

## Differences after review rounds

One CodeRabbit Plus round (full review of `7d2114f`, 13 findings).

Applied:
- **Task 1, `truncateSession`.** The shortened transcript is written to `<id>.jsonl.rewind-tmp` and moved over the live file, so an interrupted cut cannot leave a half-written transcript.
- **Task 1, `readSession`.** Returns `undefined` only when no transcript exists (the exec script exits 44 with `no-such-transcript`); a timeout, permission failure or full buffer now throws, so the rewind fails with nothing removed.
- **Task 3, session revalidated.** `doRewind` looks the bubble and the active session up again after the turn has ended, so a `/close` or rollover during the wait cannot make it cut the old transcript or delete the successor's chat.
- **Task 3, which prompt to cut at.** `Clot.cutSession` tries the range's user messages in order and cuts at the first one the transcript knows (a bubble that was an ask's feedback never reached the session); used by `doRewind` and `recoverRewind`.
- **Task 3, inbox cleanup.** `removeInboxAfter` takes `userIds` (the chat's user messages in the removed range) and starts from the first one that has an inbox row, so a feedback bubble (chat row, no inbox row) no longer leaves later pending messages behind.
- **Task 3, digest loop.** The digest's chunk loop checks `holdDrain` before each chunk, so a rewind does not see further turns started from a digest.
- **Task 5/6, `use-chat-stream`.** A `message.removed` bumps a counter and a page requested before it is dropped; an empty page with no older messages now clears the window's server-known rows (a reconnect after the whole chat was rewound).
- **Task 5/6, `Composer.restore`.** Restored pictures are no longer cut at the limit (nothing is lost before the rewind's message is gone); sending is disabled while more than `MAX_IMAGES` are attached, so the user removes some first.

Declined:
- **Validate the cut before stopping workers/withdrawing asks; reject messages arriving during a rewind.** A refusal needs a queued message with no `source_uuid` in the range, which the daemon never produces (spec 3.4); it would need a dry-run mode on the runner for a case that cannot happen from the daemon's own traffic. Messages sent during a rewind are part of "everything after" and are removed with it, as the spec's dialog says.
- **Durable recovery / one transaction for the commit.** The marker plus a repeated cut already finishes an interrupted rewind (recorded under Differences in execution as accepted); a database failure after the cut is logged, and a restart or the next rewind attempt finishes it. A larger redesign is out of scope for this stage.
- **Suppress only the rewind's own notes (`clearNotesAfter`).** A note written in the same few seconds by something else is rare, and the Clot loses only a status note; not worth tracking note ids.
- **Preview acknowledgement on POST.** The dialog already lists the irreversible effects at the time it opens; a change in between is a seconds-wide race and the spec does not ask for a recheck.
- **Widget submissions keyed to the surviving widget.** Needs a schema change (answer message id on `widget_submissions`); a widget answered by a removed message stays submitted. Left for a follow-up.

Second round (review of `8f4e99f`, 9 findings).

Applied:
- **Task 1, transcript lookup.** Reading and truncating share one lookup: the script exits with an error when the projects folder is not there (45) or more than one transcript matches (46); only "no match in a readable folder" is `undefined`/no cut (44).
- **Task 3, session not marked started.** The rewind now tries the cut whatever `started` says (a first turn that was stopped may have written its prompt before the SDK returned a result); an emptied transcript resets the session's start only when it was marked started, so an unused recap is kept.
- **Task 5/6, `Composer.addFiles`.** Newly added pictures are limited to the room left, instead of cutting the whole list (restored pictures were lost).
- **Task 5/6, `use-chat-stream`.** Only the newest refetch's page is applied (overlapping requests share one arrivals set); an empty authoritative page also clears streaming fragments the stream did not bring in the meantime.

Declined:
- **Delivery IDs for a Choice ask's typed feedback (`choice-answer`).** Mapping a chat bubble to the synthetic ID it was forwarded under needs a delivery record the daemon does not keep; the cut still lands at the first later prompt the transcript knows, and a feedback message is rare to be rewound with nothing after it. Left for a follow-up.
- **One database transaction for the commit; recovery that tells a finished cut from an undelivered prompt.** Same as the first round: a larger redesign, with the crash windows recorded as accepted under Differences in execution.
- **Older-page pagination vs. rewind.** The pagination request is not in this hook; a delayed older page after another tab's rewind is a narrow race, and the next resync repairs it.
