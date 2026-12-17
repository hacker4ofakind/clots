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
- Post exactly the §2 note before dispatch, substituting “Before we close” for “Before we roll over” on request.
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

**Files** — apps/web/components/clots/{ask-card,ask-actions}.tsx and existing composer/send contract, web e2e files above,
apps/daemon/tests/audit-integration.test.ts, README.md, CLAUDE.md and retained design assets.

**Consumes** — task 4 discussion binding and durable phases. **Produces** — reproducible checks below.

- Wire the discussion control through shared typed chat transport. Preserve readable cards, keyboard access, focus, mobile layout and explicit confirmation.
  Add a compact waiting note explaining the maximum wait and that decisions remain available. No card expiry countdown.
- Extend the fake daemon with controlled clock and fixtures named below. Pause each named Playwright case at the indicated action in debug mode.
  Back the same scenarios with real SQLite, Clot, asks and scripted runner using a temporary directory, including process reopen and fault injection.
- Add opt-in Docker checks using the stage 1 image fixture, disposable data and instrumented tool and startup sentinels.
  Record sanitised phase, session, token and effect evidence. Use a separately authorised signed-in smoke run for actual model caching.
- Update close, rollover, weekly review and privacy guidance. Check contributing instructions, examples, project memory, links,
  marketing and Claude Design per CLAUDE.md. Update affected artifacts and tests. No new config knobs.
- Run pnpm run typecheck, pnpm run lint, pnpm test, pnpm run test:e2e --global-timeout=3000000 and git diff --check.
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

## Out of scope

Stage 3 setup writers, extensions and integrations, stage 4 project publication, Secret Storage, new settings pages and worker audits.

## Differences in execution

Tasks 1–4 were built by an earlier executor session; this section covers Task 5 and what its checks turned up.

- **Task 5 files.** The discussion control is `apps/web/components/clots/discussion.tsx` (a context, `useDiscuss`, and the draft key) wired into `ask-card.tsx`, `chat-parts.tsx`, `chat-view.tsx`, `composer.tsx` and `use-chat-send.ts`; `ask-actions.tsx` needed no change. The waiting note is in the composer (`data-closing-note`), a card's "Discuss" button and the composer's "Discussing “…” / Exit discussion" row (`data-discussing`) carry the rest, and a message about a card is labelled by `discussionLabel` (`Discussing`, `Revised`, `Queued for next session — card unchanged`, `Discussed`; `data-discussion`).
- **Opt-in Docker check.** `audit-integration` runs as `CLOTS_DOCKER_TESTS=1 pnpm --filter @clots/daemon exec vitest run tests/audit-integration.test.ts` after `pnpm run image`. It uses a local model transport (`tests/helpers/model-server.ts`), so it costs nothing and needs no sign-in. The seven cases passed; MV-13 "sends nothing past its budget" shows each audit request adding less than its budget (for example 3 requests adding at most 406, 776 and 983 of 6500 tokens, and 4 requests at most 861 for a call cut off at its limit). A first run passed all seven cases but exited 1 on an unhandled `ECONNRESET`: the CLI hangs up on a request the budget has stopped, and the model server's handler threw on the aborted read. The handler now catches it and destroys the response. No container or volume of its own is left behind.
- **MV-2 timing (e2e).** The fake clock is real time plus the skew a test adds, so advancing 299 s left a real second for the click and the send and failed on a slower machine (the message queued instead of revising the card). The case now advances 285 s and crosses the deadline with 30 s. MV-2 is about the window not moving, not about the last second; that edge (revision at 299999 ms) is covered in `audit-results.test.ts`.
- **The first e2e run's exit 1 with no output.** A full run is 318 specs on one worker and takes longer than the 50 minute limit on this machine: it stopped at the limit with 199 passed, 10 failed and 109 not run, and Playwright's summary only prints at the end, so a log read earlier showed nothing. The ten failures were timing under load (the Claritee screenshots timed out, the choice-ask frame count, accessibility scans and a skeleton height) and passed when their files were rerun alone; the 109 unrun specs passed in a second run (135 passed, one accessibility case that passed on its rerun). As CLAUDE.md says, rerun only what did not finish, and do not run the unit tests or a Docker build alongside.
- **Docs.** README (close and rollover, the review and Discuss paragraph under Rules and memory, `/close`), CLAUDE.md (a "Session audits" paragraph in Architecture) and CONTRIBUTING.md (the fourth opt-in test set). No new config key, so `clots.config.example.json` is unchanged. Claude Design: a new board "Home Clot: a session closing, a memory card discussed" (`MemoryProposalClosing.dc.html`, desktop page, listed in `canvas.json`) in "Clots Web UI"; the design system "Clots" is unchanged (Discuss is the existing ghost button). The mobile page has no board for it; the layout is the same card and composer rows at a narrow width, checked by the phone project of `audit.spec.ts`.

### Holding the fake stack up

The e2e stack uses fixed ports: web 3100, the fake daemon's UI API 8791 and its control port 8792 (`apps/web/playwright.config.ts`). To keep it up for manual checks, run each in its own terminal from `apps/web` and stop both when done:

```bash
FAKE_DAEMON_PORT=8791 CLOTS_E2E_HARNESS=1 CLOTS_UI_SECRET=e2e-secret node --import tsx e2e/fake-daemon.mts
CLOTS_DAEMON_URL=http://127.0.0.1:8791 CLOTS_UI_SECRET=e2e-secret CLOTS_UI_DEV_OWNER=owner@example.com CLOTS_UI_DEV_HOST=localhost FAKE_DAEMON_PORT=8791 CLOTS_E2E_HARNESS=1 NEXT_DIST_DIR=.next-e2e node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON server.mts --dev -H 127.0.0.1 -p 3100
```

Playwright reuses servers already listening on those ports (`reuseExistingServer` outside CI), and a case can be paused with `playwright test audit.spec.ts --debug --workers=1 -g "MV-1 "`. Open `http://localhost:3100/c/home` with the header `tailscale-user-login: owner@example.com`.

Control commands (POST JSON to `http://127.0.0.1:8792`; the header of `apps/web/e2e/fake-audit.mts` is the reference):

- `/audit/scenario {"name":"MV-1"}` empties everything and sets one checklist case up (MV-1 to MV-5, MV-11).
- `/audit/advance {"ms":285000}` moves the daemon's clock and runs what has come due. The clock also runs in real time, so leave seconds before a deadline for the steps that follow.
- `/audit/restart {"clot":"home"}` replaces a Clot with a new one over the same store, as a daemon restart does.
- `/audit/fail-send {"count":1}` makes the next sends from the chat fail.
- `/audit/state {}` returns each Clot's session and handoff, its queue and what its sessions were given.
- `/improve/reset {}` clears the fake memory between cases.

A full local e2e run does not fit the 50 minute limit on a slow machine (318 specs on one worker); rerun only the specs that did not finish.

## Differences after verification

Round 1 (revision `51c58c6`): 12 checks passed, none failed. The verifier's observations were decided against the spec (§2 "Keep approvals and discussion available during the wait", §6 keyboard and mobile access) as follows.

- **Focus after leaving a discussion (fixed).** Leaving with the "Exit discussion" button removed the focused button, so the focus fell to `<body>`. `chat-view.tsx` now sends the focus back to the Discuss button of the card that was discussed (`data-discuss="<proposal>:<revision>"` on the button in `ask-card.tsx`), or to the composer if that card has gone. Escape in the box still leaves the focus in the box. `audit.spec.ts` MV-11 asserts both on the desktop and phone projects. No mockup shows focus, so Claude Design is unchanged.
- **Attach control hidden at 390 px (no change).** `max-md:hidden` on the attach button has been the chat composer's rule since the monorepo move (the composer's own comment says "attach (desktop)"); a phone attaches through the same hidden file input or by paste, which the MV-11 e2e case uses. A comment on a card is text only on every width, so the discussion has nothing to attach. The spec does not ask for image attachment on a phone.
- **Stale drafts (no change, reasoned).** A draft is text in the box, so it can only be sent by the person who sees it there, with Send or Enter. It is never read by an approval (buttons carry the answer, proposal and revision), and a discussion comment is keyed by `discussionDraftKey` (Clot, proposal, revision) and sent with that proposal and revision, which the daemon checks (a revised or answered card makes it a queued note, never an approval). A comment left when the window ends comes back as the "unsent comment" notice and is never sent by itself. The ordinary draft is not read in a discussion and the other way round (`discussion.test.ts`, MV-11). The leftover seen by the verifier came from the fake stack reusing ask ids across scenario resets plus a draft typed earlier: in a real install proposal ids never repeat, and `/close` typed after a draft is the person's own text in the box, as for any slash command.
- **Image after a full page reload (acceptable, no change).** Images are never stored on the web side (`lib/draft.ts` keeps text only; the spec does not ask for stored pictures), so a picture survives a reconnect, a daemon restart and a leave-and-return within the page, and not a reload. Storing pictures would put image data in browser storage that nothing else in the chat does.
- **MV-2 old approval.** The old card is replaced in the page once the discussion revises it, so its Confirm cannot be clicked; the answer route refuses a late yes with 409 `withdrawn` and saves nothing. This is the intended result.

## Differences after review rounds

Round 1 (CodeRabbit Plus, revision `c205a87`): nine findings, all valid in part; fixes in one commit.

- **Comments are words (`clot.ts`).** `commandOf` treats a message that carries discussion metadata as plain text in `onMessage`, `process`, restart replay and `nextDiscussion`, so `/memory undo` in a comment is not run, and the original text is kept when the comment is queued.
- **Batch and revision (`clot.ts`, `audit/tools.ts`, `improvements/service.ts`).** `nextDiscussion(h)` takes only a card of the handoff's batch; an earlier session's card waits for the successor. `discuss` checks the window, the stop flag and `discussable` again after `upToDate` and the snapshot, immediately before dispatch. `ConfinedContext.discussion` gained `revision`, and `Improvements.revise` takes `onlyRevision`, so `memory_revise` in a discussion refuses wording the owner did not write about. (Showing Discuss only on eligible cards was not changed: the web app does not know the batch; an out-of-batch comment queues and is labelled "Queued for next session".)
- **Read rules (`clot.ts`, `audit/tools.ts`).** New `memoryReadable` and `proposalReadable`: a proposal with a file the rules now deny is left out of the audit's decisions list, its wording is withheld from the discussion note and the recap's "kept" text. The owner still sees the card.
- **Revision committed before a stop (`clot.ts`, `store.ts`).** A discussion cut off by a usage limit is settled as `revised` when its revision committed, and a restart does the same for rows still `discussing` (`discussingIds`), so an applied comment is not sent to the successor.
- **Session of a waiting message (not changed after round 2).** Round 1 moved a queued message to the session that runs it; round 2 took that back, because a rewind to it would then delete the closed session's later replies, cards and the successor's introduction. A rewind of such a message is refused as belonging to a closed session, which loses nothing.
- **Acknowledgement (`improvements/store.ts`, `audit/store.ts`).** `ackOrigin` takes the proposals the recap carried; a late decision on an earlier session's card stays pending.
- **Inventory (`audit/inventory.ts`).** A shared memory the Clot overrides or has hidden is not claimed for it (it stays open for a Clot that sees it); `audit-inventory.test.ts` expects that instead of both claims.
- **Successor's first note (`audit/handoff.ts`, `audit/store.ts`, `clot.ts`).** Posted under the id `handoff-intro:<session>`; `Clot.init()` posts it again for a complete handoff whose successor has not started (`introPending`), and the conversation keeps one message per id.
- **Unsent comment after a reload (`web discussion.tsx`, `chat-view.tsx`).** The picked card and its window are kept in storage (`readPicked`, `writePicked`), so after a reload the comment is offered back, or the discussion resumes in the same window; leaving a discussion clears the pointer. No mockup shows it: Claude Design is unchanged.

Round 2 (revision `21b8065`): seven findings.

- **Titles (`clot.ts`).** The read check covers a proposal's title as well as its wording: a denied proposal is "a memory the rules now hide" in the discussion note and the recap.
- **Which message revised a card (`audit/tools.ts`, `clot.ts`).** A discussion's successful `memory_revise` records `discussion-revised:<message>` in `state`; turn completion and restart recovery use that record, not a comparison of revision numbers, so a newer revision made some other way never consumes a comment.
- **Rewind (`conversation/store.ts`, `clot.ts`).** Round 1's `setSession` is removed (see above).
- **Legacy `command` rows (declined).** The version that could leave a discussion comment in `command` state exists only on this unmerged branch; no deployed install has such a row.
- **Inventory (`audit/inventory.ts`).** A shared entry skipped for an overriding Clot is blocked, so the cycle can settle; the next Clot that sees it reopens it in `queue`.
- **Introduction (`audit/store.ts`, `clot.ts`).** `introPending` no longer needs the successor to be unstarted; startup posts the note when no message with its id exists. A note stored under a generated id by the branch's earlier version is not recognised (unmerged, no deployed install).
- **Storage (`web discussion.tsx`).** `localStorage` is reached in a guarded helper, as `lib/draft.ts` does.
