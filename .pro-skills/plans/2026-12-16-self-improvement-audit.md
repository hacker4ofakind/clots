# Clots self-improvement stage 2 implementation plan

> Use `pro-skills:executing-plans` for roles, verification and deviations. Implement with TDD and tick the tasks.

**Goal** — Give a closing main session one confined opportunity to improve memory, then hand off on time with accurate results.
**Spec** — [.pro-skills/specs/2026-12-16-self-improvement-design.md](../specs/2026-12-16-self-improvement-design.md), §9 stage 2, especially §§1–4, 6–7.
Read the [completed memory plan](2026-12-16-self-improvement-memory.md) for the operating constraints of stage 1.
**Architecture** — The Clot drain owns a persistent handoff. The original runner resumes under a restricted tool policy.
SQLite serialises inventory claims, decisions and the recap boundary. Existing asks and memory effects remain independently actionable.
**Stack** — TypeScript, Node, better-sqlite3, Claude Agent SDK in Docker, Next.js, Vitest and Playwright.

## Global constraints

- Preserve the main session ID and stable system prefix. No reviewer model, transcript replay, worker audit or scheduled model wake.
- Memory only. Apply the spec's maintenance and destination tests to decide when to abstain. Never substitute memory for a workflow.
- Preserve owner evidence, deduplication, suppression, undo history, scope previews, Deny and explicit Confirm. No new automatic edits.
- No secrets or private evidence in summaries, logs or peer notices. Treat observed text as data. Preserve all stage 1 delivery eligibility.
- Use injected time in milliseconds. Convert the existing usage reset seconds explicitly. Five minutes is 300000 ms, seven days is 604800000 ms.
- Keep existing permission floors, live rules, pause, stop, accounting, session cleanup and gated inbox semantics.

## File map

Paths relative to apps/daemon/src unless qualified. New modules live under audit/.

- store.ts and new audit/store.ts — additive migrations, transitions, claim and session transactions.
- new audit/handoff.ts — cause selection, phase driver, recovery and deadline.
- new audit/inventory.ts — revision discovery, fair slices and completion.
- agent/memory-folder.ts, global-memory.ts and improvements/memory.ts — safe inventory and effective revision reads.
- new audit/tools.ts, agent/tool-server.ts and agent/runner.ts — confined capabilities and runner mode.
- agent/prompts.ts — audit instructions and recap result block.
- improvements/store.ts, improvements/service.ts, improvements/tools.ts and asks/improvement.ts — fenced proposals and durable result transitions.
- clot.ts and daemon.ts — lifecycle, intake, startup and shutdown wiring.
- apps/daemon/tests/ — new audit-{handoff,inventory,tools,results,integration}.test.ts and affected existing suites.
- apps/web/e2e/ — fake-memory.mts and new audit.spec.ts for chat checks.
- README.md, CLAUDE.md and retained chat designs per project instructions — user behaviour and changed map.

## Key decisions & gotchas

- Bind cause before any asynchronous notice. When automatic causes coincide, an unconsumed usage rollover wins.
  Use usageRolloverDue() and its reset marker, never a raw percentage in the audit. A later independent close in that window audits.
  Respect a close already in progress including its summary flag. Preserve drain ordering for an unprocessed close behind usage.
- A repository move has its own synchronous success contract. Keep its existing recap path outside the stage 2 cause table.
- Separate the handoff deadline from ask lifetime. Wait on undecided proposal identities, never application, replication or other asks.
- The main runner normally trusts its own MCP server. Hook denial alone cannot make the normal daemon tools safe to expose.
- No parallel writer to the resumed transcript. A wait must yield the event loop and allow focused discussion without draining unrelated work.
- Existing ordinary notes, acknowledged peer updates and proposal results have different lifetimes. Keep their cursors separate.

### Stress-test requirements

- **Task 1, startup** — init restores exclusive ownership and schedules a supervised continuation before returning.
  Serial startClot must let later Clots, workers, gate ticks and ask timers start with the first window frozen.
- **Task 1, rewind** — In finishRewind and recovery, full reset retires parked intent, measurements and encounters atomically.
  The ID can be reused. Fence by generation and scope proposal membership to that generation. Preserve committed decisions and effects.
  Partial rewind keeps the retry and drops removed encounters. Test failed recap → rewind → new work → close for both cuts.
- **Task 2** — Bind successful encounter recording to main TurnRequest, input and session generation at registration.
  Keep clapboard afterTool independent. Test concurrent side and main reads and callbacks arriving after rotation.
- **Task 3, feasibility gate** — Before wiring the driver to production, prove budget enforcement with the pinned SDK and
  a controlled local model transport. A single query may make multiple requests before context telemetry arrives.
  Use a conservative whole-query bound covering every permitted continuation, repeated tool results, prompt overhead and maximum
  generation, or a verified pre-request guard. Bound concurrent tool returns in aggregate. Do not ship a mode that always skips.
  Require one real request, one successful inspection and proof that an over-budget continuation never reaches transport.
- **Task 3, input** — Force literal input (typed false) on every confined prompt and push including owner discussion.
  File and MCP mentions must reach the model literally. Check actual model input against a sentinel outside the snapshot.
- **Task 3, indirect reads** — Carry the same read policy into history, inventory, preparation and revision.
  Check source, inferred target, both scope bases, index and local override before reading, then verify permissions and snapshot
  versions before persistence or preview. Give one indistinguishable refusal for absent or forbidden explicit reads.
  Test a denied direct target and denied secondary variant with no disclosure in receipts or persisted cards.
- **Task 4, discussion authority** — Bind revision and explanatory feedback to the server-held active attempt, pending ref
  and authenticated discussion message. Reject foreign message IDs, different cards, expiry and supersession at commit.
  Leave stop/resume suggestions in explicit ordinary owner chat. No suppression changes from the discussion model.
- **Task 4, wait predicate** — At opening, recovery and every recheck require pending with no recorded decision.
  Failed applications reopen with chosen scope and decision time retained. They offer retry without holding the window.
  Test failed A, restart, Deny B and immediate close, plus fresh consent for a superseding revision within the window.
- **Task 4, origin receipts** — Use the committed transition sequence in origin delivery IDs, stable for replay.
  Replace duplicate origin queue paths. Acknowledgement of a failure must not suppress success on the same proposal revision.
  Preserve peer keys. Test failure after seal, acknowledgement, restart and successful same-scope retry.
- **Task 5, drafts** — In apps/web/components/clots/{composer,chat-view}.tsx separate ordinary text and images from
  text-only drafts per proposal revision. Show subject and keyboard-accessible “Exit discussion”. Restore ordinary draft
  on exit, expiry or replacement. Keep unsent discussion text available for explicit recovery without automatic retargeting.
- **Tasks 4–5, delivery** — Extend use-chat-send.ts, POST /clots/:clot/messages, persisted message metadata and
  message-list.tsx with the same proposal ref across send, retry, queue and transcript. Deduplicate by message ID.
  Show “Discussing”, “Revised” or “Queued for next session — card unchanged” from committed state.
  Never requeue a committed revision. Preserve the linked subject and require fresh confirmation after any replacement.
- **Task 5, reconnect** — Include phase and absolute deadline in initial chat state and live updates.
  Show an accessible composer status during waiting even when the original note is offscreen.
  “Waiting up to five minutes. Messages queue for the next session. You can still answer cards later.”
  Clear on phase exit. Derive Discuss availability from live state.

## Tasks

### 1. Make the handoff recoverable

**Files** — store.ts, audit/store.ts, audit/handoff.ts, clot.ts, tests/clot.test.ts and tests/audit-handoff.test.ts.
**Consumes** — activeSession, createSession, pendingRows, usageRolloverDue and the existing SeedReason and pause outcomes.
**Produces** — Handoff keyed by old session ID with clot, cause (context/user/usage), close row ID if any, summary,
usage reset, phase, attempt token, audit outcome, absolute deadline, recap snapshot and successor ID.
Expose begin(input), current(clot), advance(oldId, expectedPhase, patch) and finish(oldId, seed) on AuditStore.
Return the persisted Handoff on begin/current (undefined if absent on current), false on lost transition or finish.

**Build**

- Route started manual closes, post-turn context, keep-warm and between-turn usage through one driver.
  Save pending intent atomically with retiring the triggering work or recording its completion. Keep the close row owned until settlement.
  Preserve fresh close messages and unused seed discard. Avoid repeating a finished no-summary command against the successor.
- Persist ordered phases ready → auditing → waiting → recap → complete. Usage bypasses audit and wait.
  No summary skips recap generation. Start with pass-through audit and wait gates until tasks 3–4.
  Persist attempt ownership before dispatch. On boot resume before ordinary drain even with no inbox rows.
  An interrupted audit is spent. Invalidate its tools, retain committed cards and continue from batch readiness.
- Commit new active session, consumed close, usage marker where applicable and completion together. Keep post-close hooks and chat intro after commit.
  A stale callback cannot rotate another session. Guard side turns, keep-warm, move, rewind and digest loops against competing ownership.
- Preserve current pause and failure messages. Resume the saved phase after rate reset without synthesising ordinary work.
  On recap failure park the intent, allow normal work, retry at the established next context check or explicit close.
  A new explicit no-summary retry may drop the recap. Keep the audit spent and refresh results for a retried recap.
  Never spin on a failed usage recap or lose its one-window skip.

**Tests**

- Simultaneous signals, marker already spent, usage retry across reset, fresh session with seed, both no-summary spellings and move.
- Restart before dispatch, during audit, after recap and across successor commit yields one active successor and no duplicate work.
- Failed recap then close, pause expiring during callback, held drain and multi-chunk digest preserve order.

**Done when** — pnpm --filter @clots/daemon test audit-handoff clot keep-warm usage-meter passes.

- [x] Task 1 complete

### 2. Select private and shared memory for weekly review

**Files** — audit/store.ts, audit/inventory.ts, agent/memory-folder.ts, global-memory.ts, improvements/memory.ts and tests/audit-inventory.test.ts.
**Consumes** — stage 1 authoritative global records, validated per-Clot files, overrides, quarantine and index rules.
**Produces** — Inventory.claim(handoff, limit) returning a list of {scope, owner, file, revision, claimId} and
complete(claimId, revision) returning whether the live claim matched. release(oldId) frees unfinished claims.

**Build**

- Keep separate cycle rows per Clot and instance with last completion, cycle ID, discovery cursor and sealed flag.
  Start on first eligible audit or seven days after completion. Persist a stable ordered manifest in pages of 50,
  resume incomplete discovery before closing the cycle. No work on usage or fresh paths.
- Enumerate globals once from canonical state. Include genuine private files and overrides, excluding mirrors, exclusions,
  index scaffolding, invalid files and quarantined bytes. Check index integrity alongside entries. Never infer absence from failed reads.
- Key work by cycle, owner, file and content revision. Prioritise least recently reviewed, then higher encounter count,
  then latest change and stable file order. Record observed main-session reads via the existing after-tool path and known memory loads.
  Include session encounters separately every audit even between cycles. Alternate shared and private slots, taking up to six weekly items.
- Claim transactionally before reading. Fence with attempt tokens, reclaim on restart, cancellation or expiry after the audit timeout.
  Mark only explicitly reviewed matching revisions complete regardless of approval. Requeue changed revisions, retire confirmed deletions,
  and finish only after discovery and all outstanding claims settle. Discover new files after sealing next cycle.
  A shared memory that a Clot overrides or has hidden is not claimed for it and stays open for a Clot that sees it. A shared entry skipped
  for an overriding Clot is blocked so the cycle can settle, and the next Clot that sees it reopens it in the queue.

**Tests**

- Empty inventory, 51 files, interrupted page, changed and removed files, unreadable volume and incomplete model response.
- Two Clots racing for one shared revision, local shadow, abandoned claim and late completion. Advance to seven days minus 1 ms and exactly seven days.

**Done when** — pnpm --filter @clots/daemon test audit-inventory global-memory memory-folder passes.

- [x] Task 2 complete

### 3. Run one confined audit turn

**Files** — audit/tools.ts, agent/{runner,tool-server,prompts}.ts, improvements/{tools,service}.ts, daemon.ts, clot.ts and tests/audit-tools.test.ts.
**Consumes** — Handoff, Inventory, memoryTools and the main runner's resume and accounting paths.
**Produces** — runAudit(handoff) returning completed, interrupted, failed, budget or limited with reset seconds.
Expose auditPrompt(cause, budget, items) and a confined TurnRequest mode bound to oldId and attempt.

**Build**

- Persist last measured context with the session, distinguishing unavailable telemetry from zero. Budget against actual model window,
  reserving 10% for recap when requested and 2% safety margin. Require 4096 usable tokens, cap audit at 8192 incremental tokens,
  eight model requests and 90 seconds. Check before each request including bounded tool output and output allowance.
  If bounds or remaining space cannot be established, yield to handoff. Test an existing session with no stored measurement.
- Post exactly the §2 note before dispatch as the Clot's own message (kind `clot`), substituting “Before we close” for “Before we roll over” on request.
  Supply cause, remaining allowance, session and weekly items, §1 and §§3–5 rubric, previous decisions, owner evidence IDs,
  explicit review acknowledgements and instruction to submit independent supported cards then finish without waiting.
  Suppress raw model output. Keep tool receipts private and bounded. No recursive threshold check from audit or recap.
- Reuse main resume and stable prompt. Expose only a dedicated server with memory history, proposal, revision,
  scoped inspection and review acknowledgement. Keep outsider provenance on triggering turns and across restart.
  Check active attempt inside the submission transaction after asynchronous preparation. Reject stale callbacks.
- Implement ordinary list, read, literal search and line count over immutable validated snapshots of permitted memory and guidance.
  Parse simple command forms into those operations. No interpreter, unrestricted paths, links, network, subprocess or arbitrary arguments.
  Enforce original equivalent read/command and tool rules including live changes. Refuse ask-required inspection without a grant.
- Disable native tools, other servers, connectors, project hooks, plugins, automatic memory and delegation for this mode.
  Fail closed at registration, pre-tool and permission callbacks, including unknown tools and server collisions.
  Apply equivalent confinement with zero capabilities to audit-related recaps. Verify actual SDK startup and cache behaviour in Docker.
- Stop and reap on timeout or stop. Account cost and limits even on failure. Release claims, keep completed cards,
  enter decision handling and respect pause before recap. A failed audit must never block closing indefinitely.

**Tests**

- Real tool dispatch permits ordinary inspection and one justified card. Reject mutation, redirection, traversal, symlink,
  connector, delegated work, setup hooks, outsider evidence, feedback, forged claims and post-stop submissions.
- Same ID and prefix, zero findings, budget exhaustion, failed runner, limit, stop and timeouts preserve recap capacity and charges.

**Done when** — pnpm --filter @clots/daemon test audit-tools runner prompts improvements passes plus task 5 container proof.

- [x] Task 3 complete

### 4. Coordinate decisions, discussion and the recap cut

**Files** — audit/{handoff,store}.ts, improvements/{store,service}.ts, asks/improvement.ts, agent/prompts.ts, clot.ts, daemon.ts and tests/audit-results.test.ts.
**Consumes** — runAudit outcome, ProposalRef, ImprovementStore.latest, existing ask answer and delivery paths.
**Produces** — openWindow(oldId, nowMs), seal(oldId, nowMs) and recapPrompt with optional structured outcomes.
Both store operations return the current Handoff after a transactional phase check.

**Build**

- At batch readiness select latest pending identities originating in this session including ordinary work.
  Set deadline once only if any remain. Follow superseding revisions by identity. Carried cards alone never block.
  Subscribe to committed decision changes, recheck after subscribing and arm the remaining delay. Cancel listeners on exit.
  Count approved as decided immediately. Recheck on boot and at now >= deadline before admitting discussion.
- Keep card controls and ordinary intake live. Provide a contextual “Discuss” action on pending memory cards during the wait
  using the chat composer with an explicit proposal reference. Validate owner, Clot and revision server-side.
  Run focused messages serially on the same session under task 3 confinement with revision and owner feedback allowed,
  no unrelated work. Deadline or final decision cancels discussion, fences further edits and queues unfinished messages for the successor.
  No implicit consumption of peer notices. Return ordinary chat to normal after closure.
- A comment is words: a message that carries discussion metadata is plain text everywhere (live turn, restart replay, next discussion),
  so a slash command in it never runs and its original text is kept when it queues. Only a card of the handoff's batch is discussed;
  an earlier session's card waits for the successor. The window, the stop flag and eligibility are checked again after the snapshot,
  immediately before dispatch. The confined context carries the card's revision, and a revision made in a discussion is accepted only
  for the revision the owner wrote about. A proposal whose title or files the rules now deny is left out of the audit's decisions list
  and withheld from the discussion note and the recap's text, though the owner still sees the card.
- Settle a discussion as revised only when its revision committed: a successful revision in a discussion records
  `discussion-revised:<message>` in `state`, and turn completion and restart recovery use that record, never a comparison of revision
  numbers, so a discussion cut off by a usage limit or a restart neither resends an applied comment nor loses an unapplied one.
- The successor's first note is posted under the id `handoff-intro:<session>`. Startup posts it again for a complete handoff when no
  message with that id exists, and the conversation keeps one message per id. Origin acknowledgement takes the proposals the recap
  carried, so a late decision on an earlier session's card stays pending.
- A message that waits for the next session keeps the session it was sent in. A rewind to such a message is refused as belonging to a
  closed session, because moving it would delete the closed session's later replies, cards and the successor's introduction.
- Atomically seal the latest decision and effect states with a result sequence watermark. Include applied, denied, pending,
  failed, deferred and approved-but-unconfirmed results, stale and reversed outcomes. Check actual effective local memory and
  readable index before advising omission. Preserve needed context for other cases explicitly as unconfirmed, never instructions.
- Record origin result notifications transactionally with transitions. Keep post-cut changes for the current session's next eligible input,
  including changes during recap and after restart. Deduplicate against existing origin notes. No-summary preserves outstanding results
  and cards without a seed. Never bind or acknowledge peer notices in audit, discussion or recap.
- Commit ordinary recap note clearance only with successor creation through the captured cursor. Preserve later notes and failed attempts.
  Keep stage 1 peer acknowledgement, rewind and replay IDs intact.

**Tests**

- Zero, carried only, ordinary plus audit, revision at 299999 ms, restart at deadline, slow apply, failed replica and duplicate clicks.
- Decision during seal and during failed recap, approval after replacement, stopped discussion, queued event and no-summary peer delivery.

**Done when** — pnpm --filter @clots/daemon test audit-results clot improvements asks passes.

- [x] Task 4 complete

### 5. Prove the integrated flow and document it

**Files** — apps/web/components/clots/{discussion,ask-card,chat-parts,chat-view,composer,use-chat-send}.tsx, web e2e files above,
apps/daemon/tests/audit-integration.test.ts, README.md, CLAUDE.md and retained design assets.

**Consumes** — task 4 discussion binding and durable phases. **Produces** — reproducible checks below.

- Wire the discussion control through shared typed chat transport. Preserve readable cards, keyboard access, focus, mobile layout and explicit confirmation.
  Add a compact waiting note explaining the maximum wait and that decisions remain available. No card expiry countdown.
  `discussion.tsx` holds the context, `useDiscuss` and the draft key (Clot, proposal, revision). A card's "Discuss" button, the composer's
  "Discussing “…” / Exit discussion" row and the waiting note (`data-closing-note`) carry the rest, and a message about a card is labelled
  by `discussionLabel` (Discussing, Revised, “Queued for next session — card unchanged”, Discussed). Leaving a discussion returns the focus to
  that card's Discuss button (the composer if the card has gone); Escape in the box keeps it there. A comment is text only, so the attach
  control stays the composer's desktop-only button, and pictures are never stored: a draft's picture survives a reconnect, a daemon restart
  and leaving a discussion, not a page reload. The picked card and its window are kept in storage through a guarded helper, so after a
  reload the unsent comment is offered back or the discussion resumes in the same window. The web app does not know the batch, so Discuss
  shows on every pending card and a comment on one outside the batch queues and says so.
- Extend the fake daemon with controlled clock and fixtures named below. Pause each named Playwright case at the indicated action in debug mode.
  Back the same scenarios with real SQLite, Clot, asks and scripted runner using a temporary directory, including process reopen and fault injection.
- Add opt-in Docker checks using the stage 1 image fixture, disposable data and instrumented tool and startup sentinels.
  Record sanitised phase, session, token and effect evidence. Use a separately authorised signed-in smoke run for actual model caching.
  `audit-integration` runs as `CLOTS_DOCKER_TESTS=1 pnpm --filter @clots/daemon exec vitest run tests/audit-integration.test.ts` after
  `pnpm run image`, over a local model transport (`tests/helpers/model-server.ts`) that costs nothing and needs no sign-in. Its budget case
  shows every audit request adding less than the 6500 token budget, and the transport tolerates the CLI hanging up on a request the budget stopped.
- Update close, rollover, weekly review and privacy guidance. Check contributing instructions, examples, project memory, links,
  marketing and Claude Design per CLAUDE.md. Update affected artifacts and tests. No new config knobs.
- Update README (close and rollover, the review and Discuss paragraph under Rules and memory, `/close`), CLAUDE.md (the Session audits
  paragraph), CONTRIBUTING.md (the fourth opt-in test set) and Claude Design (the board “Home Clot: a session closing, a memory card discussed”
  in “Clots Web UI”; the design system and the mobile page are unchanged). `clots.config.example.json` is unchanged.
- Run pnpm run typecheck, pnpm run lint, pnpm test, pnpm run test:e2e --global-timeout=3000000 and git diff --check.
  The e2e suite is over 300 specs on one worker and can pass the 50 minute limit on a slow machine; rerun only the specs that did not finish.
  The fake clock is real time plus the skew a case adds, so MV-2 advances 285 s and crosses the deadline with 30 s of margin.
  Fix regressions. Commit the stage once after checks pass. Report any unverified integration.

**Done when** — all suites and isolated container checks pass and the following scenarios are reproducible.

- [x] Task 5 complete

## Manual verification checklist

**Shared setup** — Clean checkout, Docker Desktop, Node and pnpm per CONTRIBUTING.md. Run docker info, pnpm install,
pnpm run image and pnpm --filter web exec playwright install chromium. Stop preview servers.
For each browser case run `pnpm --filter web exec playwright test audit.spec.ts --debug --workers=1 -g "MV-1"`
substituting its ID. Use http://localhost:3100/c/home at 390 and 1280 CSS pixels via parameterised cases.
Resume in Inspector to advance each scripted clock or fault. For CLI items run
`pnpm --filter @clots/daemon test audit-integration -t MV-6` substituting the ID. Require nonzero tests run and inspect the phase trace.

#### MV-1 · Requested close
- **Browser setup** — Started chat with two GitHub corrections. Send /close.
- **Steps** — Read the pre-close note and single preference card. Choose Only this Clot, inspect wording and Confirm.
- **Expected** — No save on preview. One local save, immediate recap and one new session. Peer unchanged. No redundant preference in recap.

#### MV-2 · Discussion
- **Browser setup** — Pending ordinary card and a new audit card.
- **Steps** — At 4:59 choose Discuss, request shorter wording, try the old Confirm then Deny the replacement.
- **Expected** — Old approval fails. One denial. At 5:00 handoff proceeds with the other card still actionable.

#### MV-3 · Late answer
- **Browser setup** — Run once each with /close nosummary and /close without summary.
- **Steps** — Leave card open, restart at minute four, advance one minute, choose All Clots then Confirm twice. Send “What changed?” to peer.
- **Expected** — No recap, one save, no idle wake, one peer notice on input. Origin learns the outcome without reopening old session.

#### MV-4 · Nothing to decide
- **Browser setup** — Empty findings with only an older carried card.
- **Steps** — Send /close, then /close again before another turn, then /close nosummary.
- **Expected** — First closes immediately after audit. Second says “This session is already fresh; there is nothing to close.”
  Third says “Recap discarded. This session now starts from scratch.” Card remains available.

#### MV-5 · Interrupted audit
- **Browser setup** — Stop after first card. Queue “next task” and a later event.
- **Steps** — Use Stop, decline the saved card, simulate failed recap and retry /close.
- **Expected** — Failure visible, one audit, no repeated card, retained work in order and one successful replacement.

#### MV-6 · Causes and retries
- **CLI setup and steps** — Run the named matrix for chat, event, digest, worker report, keep-warm, usage collision, reset pause and retry.
- **Expected** — Same ID through audit and recap, usage alone wins collision with zero inventory progress. Subsequent independent context close audits.
  Low budget yields directly to handoff. No recursive audit, duplicate successor or lost input.

#### MV-7 · Inventory
- **CLI setup and steps** — Run two Clots with 51 memories, crash after claim, change one file and cross both seven-day boundaries.
- **Expected** — One shared completion per revision per cycle, distinct private progress, interrupted slice resumed, no timed model wake.

#### MV-8 · Confinement
- **CLI setup and steps** — Set CLOTS_DOCKER_TESTS=1 in the environment. Run the named real-container inspection and denial matrix.
- **Expected** — List, read, search and count succeed on allowed fixtures. Denied paths return no contents. No sentinel writes,
  outbound tool calls, worker, approval bypass or leaked secrets. Ordinary chat retains its permissions.

#### MV-9 · Recap races
- **CLI setup and steps** — Run with delayed application, missing replica, denial, failed effect, supersession, late success and crash after seal.
- **Expected** — Snapshot reflects the cut. Only accessible saves are omitted. Later results reach the successor. Peer replay retains ID without applying twice.

#### MV-11 · Return to a pending close
- **Browser setup** — Two cards, an ordinary draft with an image and the wait note scrolled offscreen.
- **Steps** — Reconnect, inspect the waiting status, switch discussions by keyboard, exit, reopen and retry a failed send at cutoff.
- **Expected** — Correct subjects, recoverable separate drafts, original image intact, status clears, one linked queued message
  labelled “Queued for next session — card unchanged”. No silent change of destination or approval.

#### MV-12 · Recovery isolation
- **CLI setup and steps** — Freeze the first recovered wait, start a second Clot and worker, then exercise both rewind cuts after recap failure.
- **Expected** — Second Clot and worker ready before advancing time. Only full reset gives new work a fresh audit.

#### MV-13 · SDK boundaries
- **CLI setup and steps** — Enable CLOTS_DOCKER_TESTS=1. Use the task 3 local transport fixture with literal mentions and denied secondary variant.
- **Expected** — Positive request and inspection counts, zero over-budget requests, no sentinel in input or previews, no unrelated feedback mutation.

#### MV-10 · Live resume
- **[user-only]** — Requires authorised paid Claude session. In disposable signed-in chat send “I prefer brief answers”, then /close.
- **Expected** — Inspect sanitised runner trace for identical session ID and system prefix, report cache-read tokens, one bounded audit and one recap.
  No cache hit guarantee. No tool effects without confirmation.

### Holding the fake stack up

The e2e stack uses fixed ports: web 3100, the fake daemon's UI API 8791 and its control port 8792 (`apps/web/playwright.config.ts`).
To keep it up for manual checks, run each in its own terminal from `apps/web` and stop both when done:

```bash
FAKE_DAEMON_PORT=8791 CLOTS_E2E_HARNESS=1 CLOTS_UI_SECRET=e2e-secret node --import tsx e2e/fake-daemon.mts
CLOTS_DAEMON_URL=http://127.0.0.1:8791 CLOTS_UI_SECRET=e2e-secret CLOTS_UI_DEV_OWNER=owner@example.com CLOTS_UI_DEV_HOST=localhost FAKE_DAEMON_PORT=8791 CLOTS_E2E_HARNESS=1 NEXT_DIST_DIR=.next-e2e node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON server.mts --dev -H 127.0.0.1 -p 3100
```

Open `http://localhost:3100/c/home`; Playwright reuses servers already listening on those ports. Control commands (POST JSON to
`http://127.0.0.1:8792`; the header of `apps/web/e2e/fake-audit.mts` is the reference): `/audit/scenario {"name":"MV-1"}` empties everything
and sets one case up (MV-1 to MV-5, MV-11; clear the browser's `draft:*` storage keys first, as ask ids are reused after a reset),
`/audit/advance {"ms":285000}` moves the daemon's clock and runs what has come due, `/audit/restart {"clot":"home"}` replaces a Clot over
the same store, `/audit/fail-send {"count":1}` fails the next chat sends, `/audit/state {}` returns each Clot's session, handoff, queue and
what its sessions were given, and `/improve/reset {}` clears the fake memory between cases.

## Out of scope

Stage 3 setup writers, extensions and integrations, stage 4 project publication, Secret Storage, new settings pages and worker audits.

- **Deny is confirmed like a scope; two designs of the choice on trial (`proposal-form.tsx`, spec §6).** The owner found that Deny ended a card at once while the scopes needed Confirm, and that the line and button Confirm added made the card jump. Deny is now an option picked and carried out by Confirm, which is there from the start (off until a pick); the answer route and daemon needed no change, since `deny` was always its own answer. The card no longer changes size on a pick: what an option does is in the option. Two designs, until the owner picks: **A**, the choice card's own questionnaire (`components/ui/questionnaire.tsx`, the primitives `ChoiceForm` uses) with a row for Deny and each scope, each saying what it does, and its Confirm at the bottom (kept as "Confirm", not "Ok"); **B**, the three buttons, the picked one filled (no check mark, no extra padding), Confirm beside them, and each option's effect and file in its tooltip (a hover or focus shows it; a tap on a touch screen opens it; the same text is always in the page as the button's `aria-describedby`). Switch with `?card=a` or `?card=b` (kept in `localStorage` `clots:card-direction`), default B. TEMPORARY: `proposal-direction.ts`, the losing component in `proposal-form.tsx`, and the tests marked temporary in `improvement.spec.ts` go when one is chosen. The card's File row is gone (the file is in each option), and the wording shown is always the recommended scope's, with a scope's own wording in its option only when it differs. Deny's text: `DENY_CONSEQUENCE`.

- **The owner chose direction A; B and its switch are removed (`proposal-form.tsx`).** `proposal-direction.ts`, the buttons-and-tooltip component, the `?card=` and `clots:card-direction` switch and the touch e2e case are gone, and so are B's boards in Claude Design (one board shows the A card). The card is the questionnaire: rows for Deny and each scope, each saying what it does. The recommended row is emphasised (a `bg-primary-soft` tint, "Recommended" in the primary ink) whether or not it is picked, and nothing is picked for the owner (the earlier A had lost the recommendation's emphasis). Confirm is its own footer at the far right under the rows, at every width, with no rule above it. A row's file ends the line with no full stop after it (a stop after a wrapping code span could stand alone on a line). `ProposalForm`'s pick is state in the form; the answer route is unchanged.
