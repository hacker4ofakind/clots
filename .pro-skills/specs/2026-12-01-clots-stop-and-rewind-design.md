# Clots: stop and rewind

Date: 2026-12-01
Status: implemented on the pull request `stop-and-rewind`.
Follow-up to the web UI (`2026-11-23-clots-stage-4a-web-ui-design.md`) and to the worker design in the first design
document (`2026-10-10-clots-design.md`). Those stay as built; this one adds two controls to the chat.

## 1. What it delivers

A typo in a prompt, or a change of mind halfway through a turn, should cost nothing. Two controls:

- **Stop** ends the Clot's running turn. It is the button in the composer while the Clot works.
- **Rewind** is a button on each of the user's own message bubbles. It stops the Clot, stops the workers that
  turn started, removes that message and everything after it from the chat and from the Clot's memory of the
  session, and puts the message's text and pictures back in the composer to be edited and sent again.

Claude Code's own rewind ends every background task the moment it runs and starts the session over at that
message. Clots does neither. Workers belong to the daemon, not to the main session, so stopping or rewinding the main
session touches a worker only where this document says so (section 2 for Stop, section 3 for Rewind).

## 2. Stop

**Scope.** Stop ends the main session's turn and nothing else. Workers keep running. Each worker that is running or
queued gets its own stop button on the worker card (section 2.3).

### 2.1 The composer

While the Clot's state is `working` there is a Stop button: a square icon in a quiet style, not the primary colour. While
the box holds no text and no picture it replaces the send arrow. As soon as something is typed or attached the arrow is
there too, after Stop, because a message sent into a running turn is delivered to it (the existing mid-turn push) and Enter
already does that. The button is a plain control with the label "Stop" for assistive tools. Escape does nothing new.

### 2.2 The daemon

`POST /clots/:name/stop` (body `{}`) ends the live main-session turn, whatever started it (a chat message, an event, a
digest, a worker's report, a choice). It answers `{ ok: true }` for a known Clot, whether or not a turn is live (404
for an unknown one); with no turn live it does nothing.

- The turn is ended with the runner's `TurnHandle.stop()`, which closes the turn's input and interrupts the session.
  A running tool (a worker's `sleep`, say) holds an interrupt back, so `stop()` also arms a timer
  (`RunnerOptions.stopKillMs`, 5 seconds) that kills the turn's Claude Code process in the container if the turn has
  not ended by then; a turn that ends in time clears it. Without it a stop, and a rewind waiting on the turn, would
  last as long as the command.
- The Stop button shows as soon as the Clot is `working`, but a turn takes about eight seconds to prepare before any
  text can come: the memory sync (about 3 s), the routing call (about 4 s) and the start of the session (about 2 s from
  the process spawn to its `init` message). Stop works through all of it:
  - A stop asked for while the router decides does not wait for the routing call (`Clot.decide` races it against the
    stop, for chat, event and digest turns). The memory sync before it is still waited for.
  - A stop asked for before a session exists is remembered, and `Clot.begin` (used by every main-session turn start)
    then starts no session at all: the message never reaches the session, and the usual "Stopped." path follows. The
    session is not flagged interrupted then (nothing was cut off; an earlier mark stays).
  - An interrupt sent to the SDK before the session's `init` message is a no-op, so `TurnHandle.stop()` holds the
    interrupt until `init` has been seen and sends it then; the kill fallback is armed at `stop()` as before. An
    interrupt sent after `init` ends a turn that is still thinking in tens of milliseconds, so reasoning is no obstacle.
  - After the interrupt the runner still reads the context usage (about 2 s), so "Stopped." shows two to three seconds
    after the press even for a running session.
- A stopped turn is not a failed one. The drain loop is told the turn was stopped by the user, so it posts the note
  "Stopped." in the chat (kind `note`) instead of "Something went wrong", sets the Clot's state to `idle`, and does
  not retry the row. The row that was running is marked done. An event or digest that was being looked at is not
  looked at again (its events were taken when the turn began, as for any ended turn).
- The session is flagged interrupted (`setInterrupted`), so the next prompt starts with the existing "your previous
  turn was cut off" note and the Clot checks the state of its work before going on.
- Messages that were already pending, and anything that arrives later (including a worker's report), are handled in
  turn as usual. Stop ends one turn, not the Clot's work queue.
- Text the Clot had already streamed or posted stays in the chat: text that was streamed without its final text
  arriving is posted under the ID its deltas used (`Clot.streamed`). An unfinished widget is settled like any turn's.
- Costs already booked stay booked.

### 2.3 Workers

Each row of the worker card whose worker is `running` or `queued` gets a ghost icon button ("Stop worker"). It opens the
existing confirm dialog, because stopping removes the worker's worktree (its branch and any pull request stay), so
whatever it had not committed is lost. Confirming calls `POST /workers/:id/stop` (body `{}`), which runs the
existing `Workers.stop(clot, id)` (the one `stop_worker` uses); the daemon checks that the worker belongs to a Clot
the user can see, as every route does. When the worker was running, queued or idle, the Clot is told in a note ("The
user stopped worker <id> ("<title>") with the stop button on its card. It makes no report; its branch stays."), so it
does not go on mentioning the worker or wait for its report. A rewind adds no such note: the Clot forgets those turns.

`WorkerView.status` gains `stopped`. A stopped worker with a pull request still reads as `pr-open`; one without reads
`stopped`, shown with the card's quiet "stopped" wording and no stop button, and the card's summary counts it
separately from `done`.

## 3. Rewind

### 3.1 The button

Every user bubble of the current session gets a ghost icon button (arrow counter-clockwise, "Rewind to here"). It is
shown on hover and on keyboard focus on a pointer device, and always on a touch device, in the same quiet style as the
copy button under a Clot reply. A bubble that is dimmed because it belongs to a session closed by `/close` has no
button: that session's history no longer exists for the Clot to be rewound into. A bubble that has not been sent
(`sending` or `failed`) has none either; its Retry stays.

Rewinding is allowed while the Clot is working, and from any bubble, not only the latest: it removes that bubble and
everything after it.

### 3.2 What a rewind does

`POST /clots/:name/messages/:id/rewind` (body `{}`) runs as one operation on the Clot, serialised with the drain loop
(no new turn starts while it runs), and in this order:

The operation looks the bubble and the active session up again once the turn has ended, so a `/close` or a rollover
during the wait cannot make it cut the old transcript or delete the next session's chat. A digest's turns check the
hold before each chunk, so a rewind never sees further turns started from a digest.

1. **Stop the live turn** as in section 2.2, without posting "Stopped.".
2. **Stop the workers** whose `turn_id` belongs to the bubble's turn or any turn after it (`Workers.stop`; branches
   and pull requests stay). Workers started earlier keep running, and so do queued ones that no removed turn
   started.
3. **End the open asks** that rows after the bubble opened: they are withdrawn, leave "Waiting for you" and cannot be
   answered. An ask that is being carried out cannot be taken back; it is counted in section 3.3.
4. **Truncate the Clot's session** to the entry just before the first prompt of the removed range that the
   transcript knows (section 3.4); that is the bubble's own prompt unless the bubble never reached the session (it
   was feedback to an open ask), when it is the next user message that did. A bubble that is still pending in the
   inbox, or whose turn never got a response, has nothing to truncate: its inbox row is deleted and the rest of the
   operation goes on. The cut is tried whatever the session's `started` flag says (a first turn that was stopped may
   have written its prompt before the SDK returned a result).
5. **Delete chat rows**: every message of that Clot from the bubble onward (replies, activity, notes, worker cards, ask
   cards, teach cards) and their images. Also removed: the user messages sent after the bubble that are still pending, the pending reports of
   the workers stopped in step 2, and the notes the rewind itself left in step 3 (the inbox cleanup starts from the
   first user message of the range that has an inbox row, so a bubble that was ask feedback leaves no later pending
   message behind). The routing call's recent-exchange
   tail is rebuilt from the remaining chat. Pending events and digests stay (the Clot has not seen them), notes that
   were already waiting stay, and events the removed turns looked at stay in the event store, so they do not arrive
   again.
6. **Answer** with the bubble's text and pictures. The web app replaces the composer with them: the text becomes
   exactly the bubble's text and the attached pictures exactly the bubble's pictures; whatever was typed or attached
   is discarded.

The daemon broadcasts the removal on the Clot's chat stream, so every open window drops the same rows, and the
composer restore happens only in the window that asked.

If any step before the truncation fails, nothing after it is done and the bubble stays; the web app shows a toast
("Could not rewind. Nothing was removed."). The truncation is the point of no return: once it succeeds, the chat rows
are deleted even if a later step errors, and the error is logged.

### 3.3 What a rewind does not undo

Whatever the removed turns did outside the Clot stays done: an email sent, a pull request opened or merged, a browser
action, a configuration or memory change, a Composio write. The confirm dialog says so before anything happens. It is
shown only when something after the bubble did such a thing, and lists it:

- asks after the bubble that were carried out (from the ask history: a row whose result is `approved`, or, for rows
  from before results were kept, an outcome that does not start with withdrawn, declined, blocked or failed), as
  `<summary>: <outcome>`, and asks being carried out right now, as `<summary> (being carried out now)`;
- pull requests of every worker a removed turn started that has one (the running ones are stopped; the pull requests
  stay either way).

Title "Rewind to here?", body "This removes everything after this message. It does not undo: ", the list, buttons
"Rewind" and "Cancel". With nothing to list, the rewind happens at once.

### 3.4 Truncating the session

The Clot's main session is a resumed SDK session whose transcript (one JSON entry per line) Claude Code keeps in the
Clot's container. A live check against a real container (a Haiku session with a tool call and a message pushed mid-turn)
settled how a rewind cuts it:

- **The anchor.** Every user message the daemon feeds the session, whether it starts a turn or is pushed into a
  running one, carries a UUID derived from the chat message's ID (`SDKUserMessage.uuid`; `promptIdOf`). Claude Code
  keeps it: a message that starts a turn is a `user` entry with exactly that `uuid`; one pushed into a running turn is
  stored as an `attachment` entry of type `queued_command` whose `source_uuid` is that UUID (its own `uuid` is new).
  The entry's `parentUuid` is the last entry the session had before it: an assistant reply or an attachment for a
  turn start, a `tool_result` for a push that arrived after a tool call. A message whose entry is not in the
  transcript (pushed but never read, or a session that has not answered yet) has nothing to cut. A prompt that opened
  the session has no parent.
- **The cut is made on the transcript file**, with no model call: the runner's `rewindSession(sessionId, promptId)`
  reads the transcript in the container, finds the anchor's parent, and keeps the file's lines up to and including
  it. The shortened transcript is written to `<id>.jsonl.rewind-tmp` and moved over the live file, so an interrupted
  cut cannot leave a half-written transcript; the removed part is kept beside it as `<id>.jsonl.rewind-backup` (one
  backup, overwritten by the next cut). Reading the transcript fails loudly: only "no transcript" or "no match in a
  readable folder" mean there is nothing to cut; a missing projects folder, more than one matching transcript, a
  timeout or a permission failure make the rewind fail with nothing removed. The session ID does not change. When the
  prompt opened the session the transcript is removed and the session begins again under the same ID (`empty`): the
  daemon resets the session's start (not started, with the recap it began with, kept in the session's `first_seed`),
  but only when it was marked started, so an unused recap is kept. A resumed session sees only what was kept: it forgets the removed messages
  and what was done under them, and a cut after a `tool_result` resumes cleanly, so a bubble pushed into a running turn
  can be rewound by itself.
- **Why not `resumeSessionAt`.** The SDK's `resume` with `resumeSessionAt` does truncate in place (and with
  `forkSession` into a new ID), but it only takes effect with a prompt, so applying it costs a model call; a resume with
  no prompt writes nothing and the cut is lost. Its `resumeDropsTurn` guard refuses a range that holds a queued message
  absorbed mid-turn, even one the daemon sent, and refuses a push as the dropped turn's start; the guard was no use for
  a turn with pushes.
- **The guard the daemon keeps instead.** The cut is refused, and nothing changed, when the part to discard holds a
  queued message that is not the daemon's (a `queued_command` with no `source_uuid`): something the session absorbed
  that the daemon never saw. The user sees the toast of section 3.2. It is not retried.

The Clot's next turn needs no special prompt: its session simply does not contain what was removed. Notes not yet
given to it (`addNote`) from before the bubble stay.

## 4. The web app

- `Composer` takes the Clot's working state and an `onStop`; it shows Stop under the rule in section 2.1 and exposes a
  restore (text, pictures) the chat view calls after a rewind, through an imperative handle (`ComposerHandle`). The
  restore replaces the box (text and pictures) and goes through the same draft path as typing, so it survives leaving
  the chat; the caret goes to the end of the restored text. Restored pictures are not cut at the limit of six (nothing
  is lost before the message is gone); sending is disabled while more than six are attached, so the user removes some
  first, and pictures added later are limited to the room left.
- `use-chat-stream` drops the removed message and everything after it on `message.removed` (a message the window does
  not hold triggers a refetch). Only the newest refetch's page is applied (overlapping requests share one set of
  arrivals); local messages the server no longer returns from the page's first message on are dropped, except those the
  stream brought while the request was in flight and ones not sent yet; an empty page with no older messages clears
  what the window knew of the server's rows, and streaming fragments the stream did not bring since.
- The web app's proxy allow-list (`web/app/api/d/[...path]/route.ts`) includes `workers`.
- `UserBubble` gets the rewind button; `MessageList` and `chat-view` pass the handler. The confirm dialog is the
  existing `confirm-dialog`.
- `WorkerCard` gets the per-row stop button and the `stopped` wording.
- New schemas in `packages/ui-api-schemas`: the stop and rewind responses (rewind: `text`, `images` as stored
  attachments the composer can re-attach, `irreversible` list for the dialog) and the `stopped` worker status. The
  dialog's list is produced by a dry-run request, `GET /clots/:name/messages/:id/rewind`, so the confirmation is
  decided on the daemon's data and the POST then does the work.
- Body-less POSTs pass `body: {}` (the 415 rule).

## 5. Errors and edge cases

- **Stop with no live turn**, or a second Stop: a no-op.
- **Rewind of an unknown bubble**: 404. **Of a bubble from a closed session**: 409 with a clear message. The web app
  offers no button for it, but a stale window can still send the request.
- **Rewind while a rewind runs**: the second request waits for the first, then finds its bubble gone and answers 404.
- **A message sent while a turn is being stopped**: if the turn took it first, it is part of that turn; otherwise it is
  a pending row handled in order. A rewind removes it only if it came after the bubble.
- **The daemon restarts mid-rewind**: before truncation the bubble stays; after it, the leftover chat rows after the
  bubble are removed on the next start (the rewind records its target under `rewinding:<clot>` in the store until it
  finishes, and recovery repeats the cut, which finds the prompt gone and does nothing).
- **A usage-limit pause**: Stop and rewind still work; after a cut the interrupted flag and the queued `resume-*`
  continuation rows are cleared, unless the stopped turn began before the message (the message was pushed into it),
  in which case the flag stays set so the Clot is told its turn was cut off.
- **Stopped workers' reports**: a worker stopped by a rewind makes no report to the main session.
- **A Clot that is not running**: the stop route answers `{ ok: true }` and the rewind routes answer 503.

### 5.1 Known limits

- A message sent while a rewind runs is part of "everything after" and is removed with it.
- A rewind is not one database transaction. A failure after the cut is logged, and a restart or the next rewind
  attempt finishes it. A crash in the instants between the cut of an `empty` rewind and the deletion that follows leaves
  the session marked started with no transcript.
- The confirm dialog shows what was irreversible when it opened; a change in the seconds before the POST is not
  rechecked.
- A widget answered by a removed message stays marked submitted.
- Typed feedback to a choice ask is delivered to the session under an ID the daemon does not record, so a rewind cuts
  at the first later prompt the transcript knows.
- A note another part of the daemon writes in the few seconds of a rewind is removed with the rewind's own notes.
- A delayed older page, requested before another window's rewind, can show removed messages until the next resync.

## 6. Testing and documentation

- **Daemon unit tests** (`tests/`, fake runner): Stop posts "Stopped." and no failure, flags the session interrupted,
  leaves later pending rows to run; Stop with no turn is a no-op; Rewind deletes exactly the rows from the bubble
  on, ends the right asks, stops only workers of removed turns, keeps earlier ones, rebuilds the routing tail, clears
  the interrupted state, returns the text and images; the irreversible list is correct; failure before truncation
  removes nothing; a bubble of an older session is refused.
- **Web unit tests**: Composer swaps Stop and arrow under the rule; restore fills text and pictures and keeps a
  draft; bubble button visibility; worker row stop with confirm; `stopped` status wording.
- **e2e** (`web/e2e`, fake daemon): stop during a turn; rewind from an earlier bubble with and without the
  dialog; stop one worker. The fake daemon streams a "slowly" turn until it is stopped. Run with
  `pnpm run test:e2e stop-rewind` (no `--`, which this pnpm passes on, so every spec would run).
- **Runner and stop tests**: the kill fallback after the grace time and the stop asked for while a turn is prepared
  have their own tests (`tests/runner-stop.test.ts`, `tests/clot-stop.test.ts`).
- **Live checks** on a real Clot, as the plan's Manual Verification: rewind mid-turn, rewind with a running worker
  from the bubble that started it and from a later bubble, stop with workers running, and a rewind followed by a message
  that shows the Clot has no memory of what was removed.
- **Documentation**: README gets a "Stop and rewind" section in the chat part of the usage guide, in the README's
  voice. Both Claude Design artifacts are updated (the Clots Web UI mockups with the Stop state, the rewind button, the
  confirm dialog and the worker stop; the design system with the new icon usage).
