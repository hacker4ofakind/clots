# Clots self-improvement stage 1 implementation plan

> Use pro-skills:executing-plans for session roles, manual verification and recording deviations. The executor implements with TDD and tracks the task checkboxes.

**Goal** — Let the owner review a proposed memory in ordinary chat, choose its audience and see the result survive session replacement.

**Spec** — [Self-improvement](../specs/2026-12-16-self-improvement-design.md), section 9 stage 1 and sections 1, 3, 4, 6 and 7.

**Architecture** — The TypeScript daemon owns a durable proposal record and is the only writer of every Clot's memory. Sessions read memory and change it only through proposals. Chat asks present decisions. The web client renders server-provided choices. SQLite records effects and peer notes across restarts. Use existing Node, Docker, Next.js, shared schemas and Playwright infrastructure.

## Global constraints

- Keep the main session working while a decision is outstanding. No audit turn, timer, weekly scan, other destination or repository publication in this stage.
- Preserve existing non-improvement asks and user commands. Do not repurpose the outsider memory ask as the proposal.
- Approval applies to one immutable revision and audience. Only owner input through authenticated decision routes can approve.
- Never trust model-provided actor identity, recipient roster, current contents, filesystem locations or claims of prior approval.
- No raw transcript capture, credentials or private evidence in shared messages. Use synthetic fixtures.
- Use the project's installed toolchain and existing design components. Run the checks in CONTRIBUTING.md.

## File map

Paths below are relative to the repository root. New business logic is grouped in apps/daemon/src/improvements/.

| Path | Responsibility |
| --- | --- |
| apps/daemon/src/store.ts | Schema installation, migration, persistent asks and transaction integration |
| apps/daemon/src/improvements/store.ts | Versioned proposals, decisions, outcomes, quarantine and peer notes |
| apps/daemon/src/improvements/service.ts | Admission, history, revision, suppression, outcome lines and reconciliation |
| apps/daemon/src/improvements/memory.ts | Prepare exact scope variants and apply approved memory changes |
| apps/daemon/src/improvements/screen.ts, types.ts and tools.ts | Credential screening, shared types and the main-session tools |
| apps/daemon/src/agent/memory-folder.ts and agent/container.ts | The memory volume, its migration, and confined reads and checked writes |
| apps/daemon/src/agent/command-check.ts and agent/runner.ts | Sessions' memory access and `autoMemoryDirectory` |
| apps/daemon/src/global-memory.ts and memory-index.ts | Serialisation, distribution, the local file journal, index ownership and undo |
| apps/daemon/src/asks.ts, asks/improvement.ts and asks/memory.ts | Persistent asks, validated owner choices and questions left by earlier versions |
| apps/daemon/src/import/index.ts and import/memories.ts | Imported memories through the daemon's writer |
| packages/ui-api-schemas/src/index.ts | Shared view and answer contracts |
| apps/daemon/src/agent/prompts.ts and agent/tool-server.ts | Main-session guidance and scoped tools |
| apps/daemon/src/daemon.ts and clot.ts | Construction, restart recovery and input delivery |
| apps/web/components/clots/ask-card.tsx, proposal-form.tsx, diff-block.tsx and inline-code.tsx | Proposal content, actions, outcomes and accessibility |
| apps/daemon/tests/improvements.test.ts, global-memory.test.ts and clot.test.ts | Decision, persistence, distribution and concurrency tests |
| apps/daemon/tests/memory-integration.test.ts and scripts/spike-memory.ts | Real-container enforcement and a live check of read-only memory |
| apps/web/tests/ask-outcome.test.tsx, e2e/improvement.spec.ts and e2e/fake-memory.mts | Rendering, complete owner flows and the fake daemon's memory |
| deploy/backup.sh | Backs up the memory volumes |
| README.md, CLAUDE.md and CONTRIBUTING.md | Owner behaviour, project map and e2e time limit |

## Decisions and traps

- Under a Clot's home volume a session owns the folders above memory and can replace them. Each Clot therefore has a volume of its own, `clot-<slug>-memory`, mounted at `MEMORY_ROOT` = `/var/lib/clots/memory`, root-owned, given to main and worker sessions as `autoMemoryDirectory`. A container without the mount is recreated at start.
- Earlier memory is copied in once from `~/.claude/projects/<cwd>/memory` (`DockerMemoryFolders.migrate`) and the old files stay. A file whose name has other characters than letters, digits, `.`, `_` and `-` is left behind and named in the chat. `memoryDir()` takes no argument; `legacyMemoryDir(cwd)` is the old path.
- There is one memory root per Clot whatever its working directory, so repository adoption copies no memory: `recloneWorkspace`'s `adopt` is a boolean and only the workspace files move.
- `GlobalMemory` promotes nothing from a folder. Text there that was never in force is quarantined (`store.improvements.quarantined`) and said in that chat. `afterTurn(clot)` takes no outsider flag.
- A shared change applies once because changes run in one queue and compare exact text, so there is no claim table.
- DockerMemoryFolders lists globals and the index. Do not interpret its filtered view as a complete local inventory.
- A missing global file can be interpreted as deletion. Keep per-Clot exclusions out of the shared deletion path.
- The existing memory ask can restore already-written outsider text on rejection. Improvement proposals exist before any target write, and the writer's copy of a pending pre-upgrade outsider memory is put back at once, since the question holds the text.
- Asks.openOne and the view builder default missing deadlines to a timeout. Persistent asks are explicit (`user_asks.persistent`, `AskSnapshot.deadline` null) across storage, startup and hourly sweeps, serialisation and the UI. Do not use a far-future timestamp.
- Clot handoff can consume notes in a recap or clear them on a fresh close. Peer delivery is independent of those notes.
- An approved global memory and replication to a temporarily unavailable container are distinct states. Preserve outstanding restore work and make the memory available before that peer's next input.

### Review requirements

Implement and regression-test each case in the named task. Exercise restart boundaries against the real store.

**Task 1 · Admission and privacy**

- Resolve evidence IDs against the originating Clot's records. Count independent authenticated owner corrections only once across quotes, recaps and retries. Neither outside content nor a model summary can lift suppression or issue an owner instruction. Evidence offered after a reversal must be newer than it (`reversed_at`).
- Screen every field including before-images, feedback and metadata before logging, persistence or rendering. Reject sensitive drafts without echoing them. Neither show nor apply a question left by an earlier version that holds a credential. Generate peer text only from approved public-to-instance fields. Test secrets in rejected and stale variants.
- Keep one private reference per origin. Authorise every lookup, revision and suppression, including valid foreign IDs. Local decisions and denials leave siblings alone. After a global success, retire other Clots' waiting proposals of it, or supersede them with a card holding only their own still-useful choice.
- Bound payload size, creation rate and outstanding proposals per trusted origin. Keep outsider and ordinary ask budgets intact. Return a retryable refusal at capacity. Recover failed card posts idempotently. Revising never leaves two waiting cards for one action. Test saturation, restart and refill without invisible pending records.

**Task 2 · Writer and recovery**

- Commit canonical global state, history, outcome, restore obligations and notices atomically. Before any startup scan or inbox drain, reconcile interrupted writes and returning replicas against canonical state plus overrides. Quarantine unexplained drift and restore missing copies, including on upgrade.
- Acquire the global queue before any root lock when both are needed. Use one lock per Clot across imports, recovery, undo, sync and local edits from read through index replacement and recording. Test overlapping imports and two distinct approvals.
- Keep what is still to be done to a Clot's own files (a move to every Clot, its return, the taking back of a half-made write) in one journal of `FileChange` entries in `GlobalMemory` (`journal`, `unjournal`), made by each folder sync and so retried every minute. A turn waits for them as for the global copies. Never remove a file before its shared copy is written, and keep a rollback until it is saved.
- Confine all reads and writes including imports, restoration and migration. Use daemon-owned ancestors and temporary files. Reject linked or aliased legacy entries before privileged access. Exercise pre-existing unsafe ancestors as well as final paths.
- Bound Docker operations. Isolate an unavailable replica from the global queue, fence late writes and reconcile uncertain outcomes before retry. Test a hung replica alongside a healthy one.
- Revalidate pre-upgrade outsider memory asks in the writer queue against current canonical text and overrides. Withdraw conflicts and restore current effective contents. Test both approval orders.
- Check effective index reachability using the importer's 200-line and 25 KiB limits. Preserve discoverability or disclose overflow before claiming availability. Test multibyte text and retain the originating result across an immediate no-summary close.
- Journal /memory undo by command message ID and selected change ID before acknowledging (inbox status `command` marks one being carried out). Atomically commit reversal, command completion and outcome. Replay the recorded result. Test interruption while queued and just after commit.

**Task 3 · Rewind**

- Retire a withdrawn pending revision in the rewind transaction. Exclude it from repair and deduplication without recording denial. Keep applied and in-flight effects in preview warnings and history. Test rewind, restart, stale clicks and resubmission.

**Task 4 · Delivery**

- Recheck effective revision and pending delivery after asynchronous preparation and before live.push. If a live follow-up would bypass restoration or notes, queue it in order for normal dispatch. Surface persistent restore failures after bounded retries without consuming input. Test approval during an active turn.
- Give each recipient and revision a stable delivery ID independent of input attempts, numbering memory notes by a counter in the order changes and reversals happen. Finish the inbox row and acknowledge or release its batch atomically. Rebind unconsumed notes after stop, failure, rewind or continuation to the next eligible input even under a new ID. A rewind gives again what the removed turns were told. Preserve superseding revisions.

## Tasks

### 1. Durable proposal lifecycle

**Files** — store.ts, improvements/store.ts, improvements/service.ts, improvements/screen.ts, improvements/types.ts, tests/improvements.test.ts.

**Consumes** — daemon store, trusted session and Clot identity, clock and roster.

**Produces** — ProposalRef (id, revision), ProposalView, Decision and Delivery records. The service exposes `submit`, `revise`, `decide`, `carryOut`, `history`, `feedback`, `undo`, `recordResult`, `pendingDeliveries`, `reconcile` and `repair`.

- [x] Store the originating session, Clot, normalised topic, evidence summary and source references, reason, recommendation, immutable variants and creation time. Each variant includes operation, exact before and after content, target identity, expected revision or absence, and any own version of the proposer it replaces (`drops`) or gives back (`returns`).
- [x] Record pending, superseded, denied, approved, applying, applied, stale and failed transitions. Keep decision, effect and replication status separate. Use conditional transitions to claim work once.
- [x] Deduplicate within each origin and return only the origin's own reference on replay.
- [x] Record denial feedback, permanent suppression and reversal links with the reversal's time. Require independent new evidence after denial. Keep a permanent suppression until the owner rescinds it. Group by topic and intended effect so rewording alone does not reset a decision.
- [x] Commit an applied global outcome and one delivery per other recipient transactionally. Use a stable operation ID for reconciliation across database and filesystem boundaries.

**Tests** — Open existing and empty databases, race two decisions, replay an interrupted submit, revise while an old card is open, deny then paraphrase, add independent evidence, suppress then rescind, reverse and try to repeat. Check history visibility and persistence after reopening the store.

**Done when** — pnpm --filter @clots/daemon test improvements passes and replays create no second effect.

- [x] Task 1 complete

### 2. Prepare, enforce and reconcile memory effects

**Files** — improvements/memory.ts, global-memory.ts, memory-index.ts (`withEntry`), agent/memory-folder.ts, agent/container.ts, agent/command-check.ts, agent/runner.ts, import/, asks/memory.ts, daemon.ts, deploy/backup.sh, scripts/spike-memory.ts, tests/global-memory.test.ts, tests/memory-folder.test.ts, tests/memory-integration.test.ts and tests/improvements.test.ts. Trace main and worker mounts and permission hooks from the container launcher before editing.

**Consumes** — ProposalRef, approved variant, trusted folder identity and current memory state.

**Produces** — prepare returns inspected local and global alternatives. apply returns applied, stale or failed with revision and recovery details. reconcile checks incomplete operations before accepting new writes.

- [x] Derive managed filenames from validated topics. Confine paths to the correct memory root. Reject traversal, aliases to other targets, invalid names, symlinks and credential material. Preserve front matter and unrelated index entries.
- [x] Mount each Clot's memory volume, recreate a container without it and migrate earlier memory once.
- [x] For an existing global target, provide a local override or exclusion recorded separately from the canonical global version. Teach distribution, indexing, restoration and later global updates to honour it. Explain what happens to the local override on a global edit.
- [x] A shared change that would replace the proposing Clot's own version records it, says so on the card and is stale when that version changed. `/memory undo` and a reviewed inverse give it back; `/memory undo` also takes back the move or return the proposal made.
- [x] Keep model-visible durable memory read-only to main and worker processes. Use a daemon-owned writer outside that boundary. Account for parent-directory replacement, shell and SDK auto-memory writes. Preserve explicit owner commands and trusted import/restore paths. Verify the actual container permissions before exposing the feature.
- [x] Route approved global edits through the same serial queue as distribution and undo. Compare exact content under the writer lock. Treat matching desired state as reconciled and divergent state as stale. Show new text for fresh approval.
- [x] Journal intent before filesystem effects. Recover file and index changes together by inspecting both on restart. Do not restore over unrelated edits. Report blocked recovery and retain retry information.
- [x] Keep /memory and /memory undo working for global changes. Link reversals to the original record, queue updated peer notes and check for intervening changes. Conversational undo proposes an inverse against the current revision.
- [x] Back up the memory volumes.

**Tests** — Exercise create, edit and delete, preservation of mixed indexes, local override across restore, concurrent global edits, duplicate application, offline peers and crashes after file write and before result recording. Test direct write attempts from real main and worker identities and successful approved application in an isolated container. `spike-memory.ts` checks that a live session reads a folder it cannot write.

**Done when** — pnpm --filter @clots/daemon test global-memory improvements passes. Run the container test with CLOTS_DOCKER_TESTS=1 against the built Clot image and verify direct writes fail while approved writes succeed.

- [x] Task 2 complete

### 3. Persistent decision cards

**Files** — asks.ts, asks/improvement.ts, daemon.ts, packages/ui-api-schemas/src/index.ts, ask-card.tsx, ask-actions.tsx, proposal-form.tsx, diff-block.tsx, inline-code.tsx, choice-form.tsx, message-list.tsx, waiting-view.tsx, lib/timer.ts, ask-outcome.test.tsx and the ask route and timer consumers found by typecheck.

**Consumes** — ProposalView and ProposalRef from task 1, scope variants from task 2.

**Produces** — improvement ask with an explicit persistent lifetime, answers `{action:"apply",scope,revision}` and `{action:"deny",revision}`, and visible decision and application results.

- [x] Reuse the authenticated ask answer path. Resolve only offered actions. Reject stale, duplicate or cross-Clot replies. Treat typed clarification as discussion. Require an explicit choice to approve.
- [x] Keep pending cards open through timeouts, restarts and handoffs. Reconcile missing cards and interrupted busy states from durable proposals. Preserve normal countdowns and default-deny behaviour for existing asks.
- [x] Present reason, destination, recommended scope and exact changes. Label actions Deny, Only this Clot and All Clots. Choosing a scope shows its wording, file and effect without moving or resizing the buttons, and a separate Confirm carries it out. Deny applies at once. Do not preapprove the recommendation.
- [x] Keep the recommendation as the scope the Clot argued for. When that scope is not among the card's choices, recommend nothing. Each choice carries its own `listed` line.
- [x] Render prose as body text in both current and previous versions. `ProseText` sets bold and code spans only, with no other Markdown and no active content. Verify long text, keyboard focus, screen-reader names and narrow layouts.
- [x] An answered card folds into a line that names the memory (`appliedOutcome`, `deniedOutcome` and `staleOutcome` in service.ts are the only source, the restart path included). Give that line the focus of a card answered from inside it, for every kind of ask.
- [x] Show supersession, denial, failure, stale content and confirmed application distinctly. A failed write names whose memory folder it was, and the chat's status line is `Memory could not be updated. Trying again shortly.` A retry after failure cannot broaden authority.

**Tests** — Round-trip the schema, advance beyond the ordinary deadline and restart, click a superseded card, race answers, inspect a mixed prose and inline-code diff, and verify an ordinary ask still expires.

**Done when** — pnpm run typecheck and pnpm test pass including existing ask and web outcome suites.

- [x] Task 3 complete

### 4. Ordinary conversation and peer delivery

**Files** — agent/prompts.ts, agent/tool-server.ts, improvements/tools.ts, tools.ts, daemon.ts, clot.ts, improvements/service.ts, tests/clot.test.ts and tests/improvements.test.ts.

**Consumes** — proposal lifecycle, persistent cards and queued deliveries from tasks 1–3.

**Produces** — main-only tools `memory_propose`, `memory_revise`, `memory_history`, `memory_feedback` and `memory_undo`, plus delivery bundled with eligible inputs.

- [x] Replace contradictory direct-write guidance. Teach the evidence threshold, destination distinctions, preference replacement and removal, suppression checks and natural response timing. Describe only enabled actions. Leave ordinary work unblocked.
- [x] Bind tools to trusted turn context. A turn from an outsider's text cannot propose, revise or undo; feedback (explain, stop, resume) only in a chat turn. Support history questions, explanations, revised proposals and checked undo. An undo card says `You asked me to undo this change.` Associate owner feedback with the correct proposal. Reject fabricated references.
- [x] Tell the origin what took effect. Coalesce peer deliveries by target and revision while preserving unrelated changes. Include only the safe result, relevance and location.
- [x] Attach deliveries to `message`, `event`, `digest`, `handover` and `reply` inbox rows. Recaps, event judging, workers' reports, timed-out choices and idle wake-ups carry none. Persist the delivery batch against the input ID, acknowledge on successful consumption and reuse its identity on retry. Preserve newer revisions queued mid-turn.
- [x] Confirm restart, pause and no-summary handling retain unconsumed notes. Never mark delivery complete merely because a prompt was constructed.
- [x] Use at-least-once delivery. Include the stable recipient and revision ID in the prompt and tell the Clot to treat repeated IDs as already applied updates. A crash after SDK success but before durable acknowledgement can replay the same note. Replay must never invoke the writer or open another approval.

**Tests** — Two corrections lead to one proposal in a scripted turn. A local decision changes no peer. A global decision wakes none. Exercise each eligible next input, failed input retry, concurrent revision, no-summary close and restart. Interrupt after SDK success before the acknowledgement transaction commits. Reopen the store and verify replay with the original ID, one applied effect and no new ask. Restart again after acknowledgement and verify no further delivery.

**Done when** — pnpm --filter @clots/daemon test clot improvements passes with no extra model turns.

- [x] Task 4 complete

### 5. End-to-end proof and documentation

**Files** — apps/web/e2e/improvement.spec.ts, e2e/helpers.ts, e2e/fake-daemon.mts, e2e/fake-memory.mts (`/improve/*` and `/event` controls), README.md, CLAUDE.md, CONTRIBUTING.md and the Claude Design "Clots Web UI" MemoryProposal boards.

**Consumes** — real shared ask schema and production chat components. Use deterministic fake tool outputs and an isolated roster.

**Produces** — runnable scenarios named below and owner documentation.

- [x] Implement each named case below in the spec file. Use the existing fake control boundary for clocks, state changes and restart simulation. Assert persisted effects separately in real daemon tests. Do not infer backend safety from the fake.
- [x] Update the README's global memory explanation and command behaviour. Check project map, instructions, configuration, examples, screenshots, retained designs and test fixtures for drift. Keep unchanged categories out of the diff. The new cases add about four minutes of e2e, so the local limit is 50 minutes in CLAUDE.md and CONTRIBUTING.md.
- [x] Run pnpm run typecheck, pnpm run lint, pnpm test and pnpm run test:e2e --global-timeout=3000000. Run the isolated real-container checks from task 2. Report any missing coverage, inspect git diff --check and commit the stage together after verification.

**Done when** — The cases below pass, current memory commands remain covered and the report distinguishes fake UI evidence from real filesystem enforcement.

- [x] Task 5 complete

## Manual verification checklist

**Shared setup** — From a clean checkout with the Node and pnpm versions specified in CONTRIBUTING.md, run pnpm install. To drive the fake-backed system by hand, start the `e2e-fake-daemon` and `e2e-web` servers of `.claude/launch.json`, open `http://localhost:3100/c/home` and use the control routes on port 8792. To run the scripted cases, install the browser with pnpm --filter web exec playwright install chromium and run pnpm --filter web exec playwright test improvement.spec.ts --headed --workers=1 --global-timeout=3000000, adding --debug with -g and the case name to inspect one scenario. Repeat the card cases at 390 and 1280 CSS pixels. No e2e run may be in progress while the preview servers are up.

A live check uses a real daemon and model: two corrections give at most one card, an approved memory is written into the containers, cannot be written by the session, survives `/close` and reaches a peer once. Undo any global memory it makes.

#### MV-1 · Local preference

- **Setup** — Run the Local preference case with two corrections and the GitHub example from the spec.
- **Steps** — Inspect the recommendation and wording, tab through the three actions, choose Only this Clot, read the effect and Confirm.
- **Expected** — One card, nothing pre-selected, ordinary body text with only gh in inline code, no overflow, buttons that do not move on selection, `Saved “Use gh for GitHub” for Home only.` and an unchanged peer.
- **Method** — Headed browser and fixture assertions.

#### MV-2 · Global delivery

- **Setup** — Run Global delivery with an idle peer.
- **Steps** — Choose All Clots and Confirm, inspect the peer turn count, then trigger the next message, handover and event in separate fixture runs.
- **Expected** — No idle turn. Each run delivers one safe note on its first eligible input and none on its second. No source transcript appears.
- **Method** — Headed browser and captured input assertions.

#### MV-3 · Pending and denied

- **Setup** — Run Pending and denied with the normal ask timeout advanced and a simulated restart.
- **Steps** — Close without a summary, reopen the conversation, choose Deny and submit equivalent evidence. Give new feedback, then explicitly stop future suggestions.
- **Expected** — The original card remains actionable, with no countdown, until `Declined “…”. Nothing changed.` Repetition alone creates no new card. New evidence permits reconsideration until permanent suppression. No target changes.
- **Method** — Headed browser and history assertions.

#### MV-4 · Stale change and recovery

- **Setup** — Run Stale change and recovery with a changed target and a simulated interrupted application.
- **Steps** — Confirm the obsolete edit, inspect the replacement diff, approve its revision, replay the response and reload.
- **Expected** — The stale approval leaves newer content intact and says so by name. The replacement applies once. A failed write shows whose folder failed, never a success receipt, and offers no broader scope than the one chosen. Retrying after recovery leaves one effect.
- **Method** — Headed browser plus daemon restart tests.

#### MV-5 · History and reversal

- **Setup** — Run History and reversal with a successfully applied memory.
- **Steps** — Ask “What did you improve recently?”, request undo, review the inverse and approve. Inspect /memory and exercise /memory undo on a separate global fixture.
- **Expected** — History identifies scope and outcome. The inverse preserves unrelated content, names what it reverses and informs affected peers. Existing commands still work.
- **Method** — Headed browser and daemon history checks.

#### MV-6 · Recovery and admission

- **Setup** — Run the Recovery and admission case with a full proposal queue and a near-full multibyte index.
- **Steps** — Submit one more draft, free a slot and retry. Inspect the overflow warning if the new link falls outside startup limits. Rewind the pending card and restart. Submit again and approve while a peer is busy, then send that peer a follow-up.
- **Expected** — Capacity refusal is visible and retryable. No ghost card returns after rewind. Resubmission is allowed. The follow-up waits for the effective memory and carries its note. A simulated prolonged restore failure is visible and leaves the input pending.
- **Method** — Headed browser, fake-daemon state assertions and real daemon concurrency tests.

## Differences after polish

- **Card fields (Task 3).** "Listed as", "File" and "Recommended" are one list of labels and values in `ProposalForm`; the file has no code chip.
- **Recommended scope (Task 3, spec 6).** It is the primary button until a scope is picked, then outline, so Confirm is the only filled button. It is still not selected.
- **Fake daemon (Task 5).** The scripted session replies to a memory tool in a Clot's words; the tool's own result no longer reaches the chat.
