# Clots self-improvement stage 1 implementation plan

> Use pro-skills:executing-plans for session roles, manual verification and recording deviations. The executor implements with TDD and tracks the task checkboxes.

**Goal** — Let the owner review a proposed memory in ordinary chat, choose its audience and see the result survive session replacement.

**Spec** — [Self-improvement](../specs/2026-12-16-self-improvement-design.md), section 9 stage 1 and sections 1, 3, 4, 6 and 7.

**Architecture** — The TypeScript daemon owns a durable proposal record and applies approved changes through its memory subsystem. Chat asks present decisions. The web client renders server-provided choices. SQLite records effects and peer notifications across restarts. Use existing Node, Docker, Next.js, shared schemas and Playwright infrastructure.

## Global constraints

- Keep the main session working while a decision is outstanding. No audit turn, timer, weekly scan, other destination or repository publication in this stage.
- Preserve existing non-improvement asks and user commands. Do not repurpose the outsider memory ask as the proposal.
- Approval applies to one immutable revision and audience. Only owner input through authenticated decision routes can approve.
- Never trust model-provided actor identity, recipient roster, current contents, filesystem locations or claims of prior approval.
- No raw transcript capture, credentials or private evidence in shared messages. Use synthetic fixtures.
- Use the project's installed toolchain and existing design components. Run the checks in CONTRIBUTING.md.

## File map

Paths below are relative to the repository root. Group new business logic in apps/daemon/src/improvements/.

| Path | Responsibility |
| --- | --- |
| apps/daemon/src/store.ts | Schema installation, migration and transaction integration |
| apps/daemon/src/improvements/store.ts (new) | Versioned proposals, decisions, outcomes and deliveries |
| apps/daemon/src/improvements/service.ts (new) | Admission, history, revision, suppression and reconciliation |
| apps/daemon/src/improvements/memory.ts (new) | Prepare exact scope variants and apply approved memory changes |
| apps/daemon/src/agent/memory-folder.ts | Confined local memory reads and checked writes |
| apps/daemon/src/global-memory.ts and memory-index.ts | Serialisation, distribution, index ownership and undo |
| apps/daemon/src/asks.ts and asks/improvement.ts (new kind) | Persistent asks and validated owner choices |
| packages/ui-api-schemas/src/index.ts | Shared view and answer contracts |
| apps/daemon/src/agent/prompts.ts and agent/tool-server.ts | Main-session guidance and scoped tools |
| apps/daemon/src/daemon.ts and clot.ts | Construction, restart recovery and input delivery |
| apps/web/components/clots/ask-card.tsx and ask-actions.tsx | Proposal content, actions, status and accessibility |
| apps/daemon/tests/improvements.test.ts (new) | Decision and persistence tests |
| apps/daemon/tests/global-memory.test.ts and clot.test.ts | Distribution, handoff and concurrency regressions |
| apps/web/tests/ask-outcome.test.tsx and e2e/improvement.spec.ts (new spec) | Rendering and complete owner flows |
| apps/web/e2e/helpers.ts | Reusable fake-daemon scenario setup |
| README.md and CLAUDE.md | Owner behaviour and essential project map changes |

## Decisions and traps

- Current main guidance invites direct writes to global-clot- files. GlobalMemory checks folders after main and worker turns. Changing the prompt alone leaves an approval bypass.
- DockerMemoryFolders currently lists globals and the index. Do not interpret its filtered view as a complete local inventory.
- A missing global file can be interpreted as deletion. Register addMemoryRestore before populating new folders. Keep per-Clot exclusions out of the shared deletion path.
- The existing memory ask can restore already-written outsider text on rejection. Improvement proposals exist before any target write.
- Asks.openOne and the view builder default missing deadlines to a timeout. Represent persistent asks explicitly across storage, startup and hourly sweeps, serialization and the UI. Do not use a far-future timestamp.
- Clot handoff can consume notes in a recap or clear them on a fresh close. Keep peer delivery independent of those notes.
- An approved global memory and replication to a temporarily unavailable container are distinct states. Preserve outstanding restore work and make the memory available before that peer's next input.

### Review requirements

Implement and regression-test each case in the named task. Exercise restart boundaries against the real store.

**Task 1 · Admission and privacy**

- Resolve evidence IDs against the originating Clot's records. Count independent authenticated owner corrections only once across quotes, recaps and retries. Neither outside content nor a model summary can lift suppression or issue an owner instruction.
- Screen every field including before-images, feedback and metadata before logging, persistence or rendering. Reject sensitive drafts without echoing them. Generate peer text only from approved public-to-instance fields. Test secrets in rejected and stale variants.
- Keep one private reference per origin. Authorise every lookup, revision and suppression, including valid foreign IDs. Share only an internal claim on identical global effects. Local decisions and denials leave siblings alone. Global success retires duplicate global options while preserving still-valid local alternatives for fresh review.
- Bound payload size, creation rate and outstanding proposals per trusted origin. Keep outsider and ordinary ask budgets intact. Return a retryable refusal at capacity. Recover failed card posts idempotently. Test saturation, restart and refill without invisible pending records.

**Task 2 · Writer and recovery**

- Commit canonical global state, history, outcome, restore obligations and notices atomically. Before any startup scan or inbox drain, reconcile interrupted writes and returning replicas against canonical state plus overrides. Quarantine unexplained drift and restore missing copies. Disable automatic promotion of managed disk changes in GlobalMemory.check, including on upgrade.
- Acquire the global queue before any root lock when both are needed. Use one lock per logical root across imports, recovery, undo, sync and local edits from read through index replacement and recording. Test overlapping imports and two distinct approvals.
- Fence repository adoption from final copy through commit or rollback. Resolve the Clot's active root under lock and revalidate pending and interrupted edits there. Test both outcomes of switching from /workspace to /workspace/repo.
- Confine all reads and writes including imports, restoration and adoption. Use daemon-owned ancestors and temporary files. Reject linked or aliased legacy entries before privileged access. Exercise pre-existing unsafe ancestors as well as final paths.
- Bound Docker operations. Isolate an unavailable replica from the global queue, fence late writes and reconcile uncertain outcomes before retry. Test a hung replica alongside a healthy one.
- Revalidate pre-upgrade outsider memory asks in the writer queue against current canonical text and overrides. Withdraw conflicts and restore current effective contents. Test both approval orders.
- Check effective index reachability using the importer's 200-line and 25 KiB limits. Preserve discoverability or disclose overflow before claiming availability. Test multibyte text and retain the originating result across an immediate no-summary close.
- Journal /memory undo by command message ID and selected change ID before acknowledging. Atomically commit reversal, command completion and outcome. Replay the recorded result. Test interruption while queued and just after commit.

**Task 3 · Rewind**

- Retire a withdrawn pending revision in the rewind transaction. Exclude it from repair and deduplication without recording denial. Keep applied and in-flight effects in preview warnings and history. Test rewind, restart, stale clicks and resubmission.

**Task 4 · Delivery**

- Recheck effective revision and pending delivery after asynchronous preparation and before live.push. If a live follow-up would bypass restoration or notices, queue it in order for normal dispatch. Surface persistent restore failures after bounded retries without consuming input. Test approval during an active turn.
- Give each recipient and revision a stable delivery ID independent of input attempts. Finish the inbox row and acknowledge or release its batch atomically. Rebind unconsumed notices after stop, failure, rewind or continuation to the next eligible input even under a new ID. Preserve superseding revisions.

## Tasks

### 1. Durable proposal lifecycle

**Files** — store.ts, improvements/store.ts, improvements/service.ts, tests/improvements.test.ts.

**Consumes** — daemon store, trusted session and Clot identity, clock and roster.

**Produces** — ProposalRef (id, revision), ProposalView, Decision and Delivery records. Expose submit, revise, decide, history, recordResult and pendingDeliveries operations through the service.

- [ ] Store the originating session, Clot, normalized topic, evidence summary and source references, reason, recommendation, immutable variants and creation time. Each variant includes operation, exact before and after content, target identity and expected revision or absence.
- [ ] Record pending, superseded, denied, approved, applying, applied, stale and failed transitions. Keep decision, effect and replication status separate. Use conditional transitions to claim work once.
- [ ] Deduplicate within each origin and share the internal global effect claim across Clots. Return only the origin's own reference on replay.
- [ ] Record denial feedback, permanent suppression and reversal links. Require independent new evidence after denial. Keep a permanent suppression until the owner rescinds it. Group by topic and intended effect so rewording alone does not reset a decision.
- [ ] Commit an applied global outcome and one delivery per other recipient transactionally. Use a stable operation ID for reconciliation across database and filesystem boundaries.

**Tests** — Open existing and empty databases, race two decisions, replay an interrupted submit, revise while an old card is open, deny then paraphrase, add independent evidence, suppress then rescind, reverse and try to repeat. Check history visibility and persistence after reopening the store.

**Done when** — pnpm --filter @clots/daemon test improvements passes and replays create no second effect.

- [x] Task 1 complete

### 2. Prepare, enforce and reconcile memory effects

**Files** — improvements/memory.ts, global-memory.ts, memory-index.ts, agent/memory-folder.ts, daemon.ts, tests/global-memory.test.ts and tests/improvements.test.ts. Trace main and worker mounts and permission hooks from the container launcher before editing.

**Consumes** — ProposalRef, approved variant, trusted folder identity and current memory state.

**Produces** — prepare returns inspected local and global alternatives. apply returns applied, stale or failed with revision and recovery details. reconcile checks incomplete operations before accepting new writes.

- [ ] Derive managed filenames from validated topics. Confine paths to the correct memory root. Reject traversal, aliases to other targets, invalid names, symlinks and credential material. Preserve front matter and unrelated index entries.
- [ ] For an existing global target, provide a local override or exclusion recorded separately from the canonical global version. Teach distribution, indexing, restoration and later global updates to honour it. Explain what happens to the local override on a global edit.
- [ ] Keep model-visible durable memory read-only to main and worker processes. Use a daemon-owned writer outside that boundary. Account for parent-directory replacement, shell and SDK auto-memory writes. Preserve explicit owner commands and trusted import/restore paths. Verify the actual container permissions before exposing the feature.
- [ ] Route approved global edits through the same serial queue as distribution and undo. Compare exact content under the writer lock. Treat matching desired state as reconciled and divergent state as stale. Show new text for fresh approval.
- [ ] Journal intent before filesystem effects. Recover file and index changes together by inspecting both on restart. Do not restore over unrelated edits. Report blocked recovery and retain retry information.
- [ ] Keep /memory and /memory undo working for global changes. Link reversals to the original record, queue updated peer notices and check for intervening changes. Conversational undo proposes an inverse against the current revision.

**Tests** — Exercise create, edit and delete, preservation of mixed indexes, local override across restore, concurrent global edits, duplicate application, offline peers and crashes after file write and before result recording. Test direct write attempts from real main and worker identities and successful approved application in an isolated container.

**Done when** — pnpm --filter @clots/daemon test global-memory improvements passes. Run the new container test with CLOTS_DOCKER_TESTS=1 against the built Clot image and verify direct writes fail while approved writes succeed.

- [x] Task 2 complete

### 3. Persistent decision cards

**Files** — asks.ts, asks/improvement.ts, daemon.ts, packages/ui-api-schemas/src/index.ts, ask-card.tsx, ask-actions.tsx, ask-outcome.test.tsx and the existing ask route and timer consumers found by typecheck.

**Consumes** — ProposalView and ProposalRef from task 1, scope variants from task 2.

**Produces** — improvement ask with explicit persistent lifetime, revision-bound deny, local and all answers, and visible decision and application results.

- [ ] Reuse the authenticated ask answer path. Resolve only offered actions. Reject stale, duplicate or cross-Clot replies. Treat typed clarification as discussion. Require an explicit choice to approve.
- [ ] Keep pending cards open through timeouts, restarts and handoffs. Reconcile missing cards and interrupted busy states from durable proposals. Preserve normal countdowns and default-deny behaviour for existing asks.
- [ ] Present reason, destination, recommended scope, consequences and exact changes. Label actions Deny, Only this Clot and All Clots. Show the selected scope's consequences before committing it. Do not preapprove the recommendation.
- [ ] Reuse bodyProse where suitable. Render prose as body text in both current and previous versions. Preserve inline code only for technical spans. Use a safe renderer without active content. Verify long text, keyboard focus, screen-reader names and narrow layouts.
- [ ] Show supersession, denial, failure, stale content and confirmed application distinctly. A retry after failure cannot broaden authority.

**Tests** — Round-trip the schema, advance beyond the ordinary deadline and restart, click a superseded card, race answers, inspect a mixed prose and inline-code diff, and verify an ordinary ask still expires.

**Done when** — pnpm run typecheck and pnpm test pass including existing ask and web outcome suites.

- [x] Task 3 complete

### 4. Ordinary conversation and peer delivery

**Files** — agent/prompts.ts, agent/tool-server.ts, daemon.ts, clot.ts, improvements/service.ts, tests/clot.test.ts and tests/improvements.test.ts.

**Consumes** — proposal lifecycle, persistent cards and queued deliveries from tasks 1–3.

**Produces** — main-only proposal, revision and history tools plus delivery bundled with eligible inputs.

- [ ] Replace contradictory direct-write guidance. Teach the evidence threshold, destination distinctions, preference replacement and removal, suppression checks and natural response timing. Describe only enabled actions. Leave ordinary work unblocked.
- [ ] Bind tools to trusted turn context. Support history questions, explanations, revised proposals and checked undo. Associate owner feedback with the correct proposal. Reject fabricated references and outsider attempts to issue decisions.
- [ ] Tell the origin what took effect. Coalesce peer deliveries by target and revision while preserving unrelated changes. Include only the safe result, relevance and location.
- [ ] Attach deliveries at main message, handover and event prompt assembly. Exclude recaps, event judging, workers and idle wake-ups. Persist the delivery batch against the input ID, acknowledge on successful consumption and reuse its identity on retry. Preserve newer revisions queued mid-turn.
- [ ] Confirm restart, pause and no-summary handling retain unconsumed notices. Never mark delivery complete merely because a prompt was constructed.

- [ ] Use at-least-once delivery. Include the stable recipient and revision ID in the prompt and tell the Clot to treat repeated IDs as already applied updates. A crash after SDK success but before durable acknowledgement can replay the same notice. Replay must never invoke the writer or open another approval.

**Tests** — Two corrections lead to one proposal in a scripted turn. A local decision changes no peer. A global decision wakes none. Exercise each eligible next input, failed input retry, concurrent revision, no-summary close and restart. Interrupt after SDK success before the acknowledgement transaction commits. Reopen the store and verify replay with the original ID, one applied effect and no new ask. Restart again after acknowledgement and verify no further delivery.

**Done when** — pnpm --filter @clots/daemon test clot improvements passes with no extra model turns.

- [x] Task 4 complete

### 5. End-to-end proof and documentation

**Files** — apps/web/e2e/improvement.spec.ts, e2e/helpers.ts, the fake daemon used by openAsk, README.md, CLAUDE.md and affected retained chat designs.

**Consumes** — real shared ask schema and production chat components. Use deterministic fake tool outputs and an isolated two-Clot roster.

**Produces** — runnable scenarios named below and owner documentation.

- [ ] Implement each named case below in the new spec. Use the existing fake control boundary for clocks, state changes and restart simulation. Assert persisted effects separately in real daemon tests. Do not infer backend safety from the fake.
- [ ] Update the README's global memory explanation and command behaviour. Check project map, instructions, configuration, examples, screenshots, retained designs and test fixtures for drift. Keep unchanged categories out of the diff.
- [ ] Run pnpm run typecheck, pnpm run lint, pnpm test and pnpm run test:e2e. Run the isolated real-container checks from task 2. Report any missing coverage, inspect git diff --check and commit the stage together after verification.

**Done when** — The cases below pass, current memory commands remain covered and the report distinguishes fake UI evidence from real filesystem enforcement.

- [x] Task 5 complete

## Manual verification checklist

**Shared setup** — From a clean checkout with the Node and pnpm versions specified in CONTRIBUTING.md, run pnpm install and pnpm --filter web exec playwright install chromium. Use pnpm --filter web exec playwright test improvement.spec.ts --headed --workers=1 to start the configured fake-backed system and run the named scenarios. Use --debug with -g and the case name to inspect one scenario before each click. Repeat the card cases at 390 and 1280 CSS pixels using the test's viewport matrix.

#### MV-1 · Local preference

- **Setup** — Run the Local preference case with two corrections and the GitHub example from the spec.
- **Steps** — Inspect the recommendation and wording, tab through the three actions and choose Only this Clot.
- **Expected** — One card, ordinary body text with only gh in inline code, no overflow, confirmed local application and an unchanged peer.
- **Method** — Headed browser and fixture assertions.

#### MV-2 · Global delivery

- **Setup** — Run Global delivery with an idle peer.
- **Steps** — Choose All Clots, inspect the peer turn count, then trigger the next message, handover and event in separate fixture runs.
- **Expected** — No idle turn. Each run delivers one safe note on its first eligible input and none on its second. No source transcript appears.
- **Method** — Headed browser and captured input assertions.

#### MV-3 · Pending and denied

- **Setup** — Run Pending and denied with the normal ask timeout advanced and a simulated restart.
- **Steps** — Close without a summary, reopen the conversation, choose Deny and submit equivalent evidence. Give new feedback, then explicitly stop future suggestions.
- **Expected** — The original card remains actionable until denial. Repetition alone creates no new card. New evidence permits reconsideration until permanent suppression. No target changes.
- **Method** — Headed browser and history assertions.

#### MV-4 · Stale change and recovery

- **Setup** — Run Stale change and recovery with a changed target and a simulated interrupted application.
- **Steps** — Approve the obsolete edit, inspect the replacement diff, approve its revision, replay the response and reload.
- **Expected** — The stale approval leaves newer content intact. The replacement applies once. A failed write shows failure, never a success receipt. Retrying after recovery leaves one effect.
- **Method** — Headed browser plus daemon restart tests.

#### MV-5 · History and reversal

- **Setup** — Run History and reversal with a successfully applied memory.
- **Steps** — Ask “What did you improve recently?”, request undo, review the inverse and approve. Inspect /memory and exercise /memory undo on a separate global fixture.
- **Expected** — History identifies scope and outcome. The inverse preserves unrelated content, links back to the original and informs affected peers. Existing commands still work.
- **Method** — Headed browser and daemon history checks.

#### MV-6 · Recovery and admission

- **Setup** — Run the Recovery and admission case with a full proposal queue and a near-full multibyte index.
- **Steps** — Submit one more draft, free a slot and retry. Inspect the overflow warning if the new link falls outside startup limits. Rewind the pending card and restart. Submit again and approve while a peer is busy, then send that peer a follow-up.
- **Expected** — Capacity refusal is visible and retryable. No ghost card returns after rewind. Resubmission is allowed. The follow-up waits for the effective memory and carries its notice. A simulated prolonged restore failure is visible and leaves the input pending.
- **Method** — Headed browser, fake-daemon state assertions and real daemon concurrency tests.

## Differences in execution

Names and interfaces later work relies on are in `code`.

- **Where memory lives (Task 2).** Each Clot has a volume of its own, `clot-<slug>-memory`, mounted at `MEMORY_ROOT` = `/var/lib/clots/memory`, root-owned, given to main and worker sessions as `autoMemoryDirectory`. Under the home volume a session owns the folders above memory and can replace them; a mount under root's folders has no such parent. A container without the mount is recreated at start. Earlier memory is copied in once from `~/.claude/projects/<cwd>/memory` (`DockerMemoryFolders.migrate`); the old files stay. A file whose name has other characters than letters, digits, `.`, `_` and `-` is left behind and named in the chat. `memoryDir()` takes no argument; `legacyMemoryDir(cwd)` is the old path.
- **Repository adoption (Task 2).** There is one root per Clot whatever its working directory, so nothing is copied or fenced on `/workspace` to `/workspace/repo`: `recloneWorkspace`'s `adopt` is a boolean and only the workspace files move.
- **Global effect claim (Task 1).** No claim table: a shared change applies once because changes run in one queue and compare exact text. After one, other Clots' waiting proposals of it are retired, or superseded by a card with only their own still-useful choice.
- **Global memory (Task 2).** `GlobalMemory` promotes nothing from a folder. Text there that was never in force is quarantined (`store.improvements.quarantined`) and said in that chat. The writer's copy of a pending pre-upgrade outsider memory is put back at once (the question holds the text). `afterTurn(clot)` takes no outsider flag.
- **Who may propose (Tasks 1 and 4).** A turn from an outsider's text cannot propose, revise or undo at all; feedback (explain, stop, resume) only in a chat turn.
- **Delivery (Task 4).** Notes go with `message`, `event`, `digest`, `handover` and `reply` inbox rows; a worker's report and a timed-out choice carry none. A rewind gives again what the removed turns were told.
- **Interfaces.** Tools: `memory_propose`, `memory_revise`, `memory_history`, `memory_feedback`, `memory_undo` (main session only). Service: `submit`, `revise`, `decide`, `carryOut`, `history`, `feedback`, `undo`, `recordResult`, `pendingDeliveries`, `reconcile`, `repair`. Answers: `{action:"apply",scope,revision}` and `{action:"deny",revision}`. `AskSnapshot.deadline` is null for a persistent ask (`user_asks.persistent`). Inbox status `command` marks a `/memory undo` being carried out.
- **Card (Task 3).** Choosing a scope shows its wording and effect; a separate Confirm carries it out.
- **Added.** `deploy/backup.sh` backs up the memory volumes. `scripts/spike-memory.ts` now also checks that a session reads a folder it cannot write. The fake daemon's memory is `apps/web/e2e/fake-memory.mts`, with `/improve/*` and `/event` controls; `tests/memory-integration.test.ts` is the real-container test.

## Differences after verification

Round one passed every check; these come from its observations and from the live check with a real model.

- **Answered cards (Task 3).** The line a card folds into names the memory: `Saved “X” for every Clot.`, `Declined “X”. Nothing changed.`, `Not saved: “X” changed since you saw this. …` (`Not removed:` for a removal). `appliedOutcome`, `deniedOutcome` and `staleOutcome` in `improvements/service.ts` are the only source of these, the restart path included.
- **Failures and undo.** A failed write names whose memory folder it was; the chat's status line is `Memory could not be updated. Trying again shortly.`; an undo card says `You asked me to undo this change.` instead of a proposal number no card shows.
- **Recommendation (Task 3, spec 6).** `recommended` keeps the scope the Clot argued for, even when it is not among the card's choices (a retry after a failure, a sibling left with its own copy, a changed target). The card then recommends nothing; it used to put that reason under another scope.
- **Wording (Task 3).** A real model writes memories with `**Why:**` lines. `ProseText` (`components/clots/inline-code.tsx`) sets bold and code spans in a card's memory wording and prose diffs; no other Markdown is read.
- **Layout.** Choosing a scope no longer moves or resizes the buttons; the outcome line's icon no longer shrinks when the line wraps.
- **Left as built.** Deny applies at once, as Decline does on every card, and changes nothing. What a choice does, and its file, are shown once it is picked: until then the card shows the recommended scope's wording and file, and there is no way to approve without seeing the effect. The status line under a held message repeats the note, as for every failed turn, and is all the Clots list shows.

## Differences after review rounds

- **Focus on answering (Task 3).** A card answered from inside it gives its focus to the line it folds into (`AskOutcome` takes `askId`), for every kind of ask; it used to fall to the page's body.
- **Local file changes (Tasks 2 and 4).** What is still to be done to a Clot's own files (a move to every Clot, its return, the taking back of a half-made write) is one journal of `FileChange` entries in `GlobalMemory` (`journal`, `unjournal`), made by each folder sync and so retried every minute; a turn waits for them as for the global copies. `MemoryEffects.finishMoves` is gone and `withEntry` is in `memory-index.ts`.
- **A Clot's own version (Task 2, spec 6).** A shared change records the proposing Clot's own version it would replace (`Variant.drops`), says so on the card, and is stale when that version changed. `/memory undo` and a reviewed inverse (`Variant.returns`) give it back; `/memory undo` also takes back the move or return the proposal made.
- **Note revisions (Task 4).** Memory notes are numbered by a counter in the order changes and reversals happen; `changeRevision` is gone and `spread` takes no change ID.
- **Other contracts.** A reversal's time is kept (`reversed_at`) and fresh evidence must be newer than it. Each card choice carries its own `listed` line. A question left by an earlier version that holds a credential is neither shown nor applied.
