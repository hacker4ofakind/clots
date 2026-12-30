# Clots self-improvement stage 4 implementation plan

> Use pro-skills:executing-plans for separate roles, verification and deviations. Implement with TDD and tick the tasks.

**Goal** — Review contributor guidance in chat and publish exactly what the owner approved without disturbing development.

**Spec** — [Self-improvement](../specs/2026-12-16-self-improvement-design.md) §9 stage 4, §§1–4 and 6–9.
Keep the [memory](2026-12-16-self-improvement-memory.md), [audit](2026-12-16-self-improvement-audit.md) and [setup](2026-12-20-self-improvement-setup.md) contracts.

**Architecture** — Improvements owns the decision. A project revision describes one atomic repository patch and its publication options.
Approval queues it in the same SQLite transaction. One daemon coordinator per repository and target reconciles remote facts before each effect.
Use GitHub objects and conditional branch commits, with no working directory. Reuse the existing questionnaire, discussion, history and handoff.

**Stack** — Node, TypeScript, better-sqlite3, GitHub, shared Zod schemas, Agent SDK, Next.js, Vitest and Playwright.

## Global constraints

- Ordinary documentation needed by the requested task stays in that task. Propose independent maintenance during work and the same confined audit.
- Preserve the 90% usage exception, one five-minute decision window, existing budget and recap cut. Publication never holds a session open.
- One meaningful improvement per revision including coupled pointers and removals. Only Deny and Apply to this project. No preselection.
- No worker, outsider, event text, repository file or PR comment can grant authority. No private evidence or secrets in published material.
- Keep existing permission floors, deny before ask, proposal limits, suppression, owner-only undo, memory commands and instance-wide delivery.
- No new Settings page, deployment, auto-merge, branch cleanup, checkout mutation, background model turn or Secret Storage work.

## File map

Relative to apps/daemon/src unless qualified. New modules live under improvements/project/.

- project/types.ts, project/resources.ts — bounded document sets, exact snapshots, validation and comparison.
- project/github.ts, github-api.ts — injectable repository facts and guarded remote effects.
- project/routes.ts, workers.ts, store.ts — current activity, policy and route selection using existing worker rows.
- config.ts, config-edit.ts, live-config.ts — owner-only publication policy and invalidation on reload.
- project/store.ts, project/publisher.ts — queue, batch membership, attempts, scheduling and reconciliation.
- improvements/{types,store,service,screen,tools,setup-tools}.ts — project revisions through existing admission, decisions, history and undo.
- permissions/{gate,match,clot-tools}.ts and packages/ui-api-schemas/src/permissions.ts — named project operations and path checks.
- asks.ts, asks/improvement.ts, new asks/publication.ts, packages/ui-api-schemas/src/index.ts — decisions and durable operation grants.
- agent/worker-guard.ts, asks/merge.ts — coordinate branch advances with worker pushes and pending merges.
- agent/{prompts,tool-server,runner}.ts, audit/{inventory,store,tools,tool-specs,handoff,budget}.ts — ordinary and confined tools, inventory and recap.
- daemon.ts, clot.ts, events/github.ts — live binding, wakeups and owner feedback.
- apps/web/components/clots/{proposal-form,discussion,ask-card}.tsx — route, file disclosure, linked status and permission prompts.
- apps/daemon/tests/project-*.test.ts and tests/helpers/improvements.ts — fixtures, state machine, integration and failure injection.
- apps/web/e2e/{fake-daemon.mts,fake-setup.mts,fake-memory.mts,fake-audit.mts,project-maintenance.spec.ts} — real decisions with a scripted remote.
- README.md, CLAUDE.md, CONTRIBUTING.md, clots.config.example.json and deploy/backup.sh — operating contract, map, checks and restore as affected.

## Key decisions & gotchas

- Keep Scope and layerOf for setup. Introduce DecisionScope = Scope | "project" only at decision boundaries.
  Today empty plans means memory, nonempty plans goes to the setup journal and non-local scope often means all.
  Dispatch on an explicit project payload first in every lifecycle path. Never treat a remote queue entry as a completed setup step.
- A project is the proposing Clot's live attached GitHub repository. Resolve from repoOf and verified provider identity,
  never a model URL, checkout remote or token-wide search. Bind immutable repository and actor IDs, canonical slug and target ref.
  Resolve the default branch unless the current linked PR identifies another verified target. Reject mismatched config, moves and detached Clots.
- Separate approval identity from execution preconditions. Bind exact before and after bytes, absence, modes, dependency paths,
  branch, PR identity for related work, permitted routes and policy. Record observed commit IDs. An unrelated tip advance can
  be revalidated against unchanged inputs. A touched input change requires fresh review, even if a merge tool could apply it.
- Track an active unrelated PR against the same target across all pages, plus live work on that target across attached Clots.
  Ignore the coordinator's own verified housekeeping PR. Never infer relatedness from a title, author or branch prefix.
  Require a current task link to a same-repo open PR, a documented reason visible on the card and the owner's confirmation.
  Check the PR head for the related patch. Do not mix unrelated changes into that branch even when it is the only one open.
- Route order for unrelated work is reuse a compatible open housekeeping PR, defer new publication while busy,
  then direct only on affirmative evidence of a permitted small change, otherwise a separate housekeeping PR.
  Show both clear and busy outcomes. If still busy at the deadline, use the independent PR route. Never default to direct on missing policy.
- Anchor a deferred group at its first deferred approval time plus 12 hours in UTC. Persist it across restarts, blocked checks,
  retries and later joins. At early clearance recompute immediately. A timer makes the deadline independent of webhook delivery.
  A deadline grants no additional authority. Related PR closure never silently redirects an approved commit.
- Persist immutable batch membership before network writes. Combine disjoint file and dependency sets with identical routing authority.
  Keep a related improvement a separate commit. For overlapping changes serialize, re-read and replace stale cards independently.
  No editing a frozen batch to add a late approval. Never let one invalid item hold unrelated approved items indefinitely.
- Distinguish approved, deferred, branch committed, PR open, blocked, closed unmerged, merged and available on target.
  Check the target contents even on a reported merge, including squash merges. No claim that a running checkout has refreshed.
  No project-wide broadcast through the all-Clots setup feed. Notify each origin through its own durable chat outcome.
- The publication boundary is the isolated remote operation. Never invoke project code, hooks, filters, workflows locally or
  reuse a worker's clone, credentials from its environment or arbitrary links returned by the provider. Remote CI can run on push.
  Use the daemon's live GitHub account like existing PR operations. Never call mergePullRequest.

### Publication and recovery invariants

- Separate project standing decisions from improvement_suppressions keyed by Clot. Use repository ID, target and normalized
  subject across origins, regardless of route and tip. Derive subject from resource and purpose, independent of free-form title.
  Keep evidence private. Only owner chat can resume. Retain the five pending and ten per hour limits and existing exemptions.
- Use a single live permission evaluator for native and daemon rules. The SDK cannot enforce file asks on daemon requests.
  Check both ends of a move, dependencies and deletion rules. Block unsupported asks, including reads without an authorized surface.
  Reject redirects on credentialed requests. Re-screen the whole outbound change and metadata with current secret detection
  before each mutation and on restore, replay, logging and projection. Withhold newly sensitive data even from failure text.
- A publication ask belongs to the coordinator. The repeatKind turn grant would ask a successor session to repeat an unavailable tool.
  Persist the answer against origin, actor, proposal revision, attempt, operation, paths, ref, expected head and batch digest.
  Wake without a turn. Consume once with the matching intent after revalidation. Changed inputs invalidate grants.
  Decline or expiry stays blocked until explicit owner retry. Never regenerate the same prompt on refresh.
- Check the entire union against size, path, branch and small-change limits including the resulting PR where applicable.
  Use the disclosed PR fallback for an over-limit direct batch. Never split to evade policy. Never split a coupled improvement.
  Reclaim abandoned frozen groups on startup even before first intent. Fence callbacks by attempt generation, restore valid waits
  and preserve due times. Only proven unsent effects can be cancelled outright. Reconcile uncertain effects before proceeding.
- Mark the SQLite archive copy in deploy/backup.sh as restored-on-next-open, leaving the live DB untouched.
  Before any resume path, atomically quarantine nonterminal work and invalidate archived grants. Reconcile read-only first.
  An older archive cannot prove no later cancellation. Require fresh review for unresolved effects and document equivalent
  quarantine for manual imports. An ordinary crash restart keeps its valid decisions.
- Serialize related publication with worker start, resume and daemon merge for that branch. Wait for a running writer to yield.
  Persist the new head for the worker's next turn. Require it to incorporate the advance or stop before pushing, including
  leased rewrites. The publisher leaves the worktree alone. Reconcile a lost commit after any external rewrite.
- Pin the head on PR creation where supported. For a branch-name-only create require verified exclusive update control
  of the generated branch during creation. If unavailable, disclose the block and leave the verified branch for owner action.
  Surface remaining race risk before approval. After creation, recovery and every PR-bound commit verify repo, PR, base,
  head and effect inclusion on the live branch or merged target. Persist orphaned or misrouted commits, stop and offer
  fresh review. Never mark reversed_by on an orphaned inverse. Branch CAS alone cannot guard PR closure or retargeting.
- checkSummary can return partial results. Reuse its classifications with paged check runs and commit statuses pinned to
  the same SHA. Preserve known failures, mark incomplete or malformed coverage unknown and discard stale head results.
- Start the absolute audit deadline before Clot.planAudit awaits discovery. Propagate remaining time and cancellation
  through all pages and turn launch. Timeout leaves local review and recap viable. Pin manifests to immutable trees.
  Keep shared metadata private. Filter lists, counts, claims, dependencies and completion per live reader rights.
  Require delivered ranges covering the exact revision and explicit review before completion. Partial listings cannot prove
  deletion. Release interrupted claims and requeue changed revisions, even if a different authorized Clot continues.

## Tasks

### 1. Prepare a bounded contributor change

**Files** — project/{types,resources,github}.ts, github-api.ts, permissions files, tests/project-resources.test.ts.

**Interfaces**
- ProjectContext carries the verified binding, visibility, policy evidence, target tip and optional current PR.
- ProjectIntent carries a resource kind, bounded file edits, evidence references, reason and optional related PR number and rationale.
- prepare(context, intent) returns a ProjectPatch with ordered path, mode, before and after records plus read dependencies, or a screened refusal.
- ProjectRemote exposes facts, tree entries and bounded blob reads at immutable commits. Inject it in tests and the fake daemon.

**Build**
- Support root and scoped CLAUDE.md and AGENTS.md maps, contributor Markdown under docs/ with a discoverable pointer,
  and .claude/skills/<name>/SKILL.md with Markdown references. Support creation, editing, moving and retirement.
  Keep links and indexes consistent in the same patch. Allow only a matching .agents/skills/<name> relative link to that exact
  skill when the project supports it and the writer can preserve and verify its link mode. Otherwise omit an optional link,
  explain the limitation before review and refuse a removal that would strand an existing link.
- Validate canonical repo-relative segments and exact tree entries throughout. Reject traversal, encoded separators, controls,
  case aliases, .git, submodules, symlink ancestors, executable files, binary or lossy text, truncated trees and out-of-scope paths.
  Cap at 12 writes, 32 KiB per text and 128 KiB combined before and after. Refuse oversize changes whole. Preserve line endings.
- Apply current read rules at /workspace/repo paths before reading and again before disclosure. Screen all fields including old text,
  metadata and generated messages. Keep private reasoning and evidence separate from public bytes. Generate neutral commit and PR text.
- Apply §3 audience rules. Identify Clots-specific passages and show their label. Default to labelling on unknown visibility or
  contributor mix. Only verified private status or explicit current owner evidence permits exemption. Record dependencies and
  invalidate on correction or visibility change. Queue affected existing guidance for review, never silently rewrite it.

**Tests** — Round-trip each resource and pointer pair. Reject wrong binding, hostile paths, unsafe modes, invalid links,
private material, changed visibility and a denied parent. Verify no remote write and bounded reads on refusal.

**Done when** — pnpm --filter @clots/daemon test project-resources passes.
- [x] Task 1 complete

### 2. Bind the route to a persistent decision

**Files** — project/{routes,store}.ts, improvements/{types,store,service,screen}.ts, asks files, shared schemas, tests/project-decisions.test.ts.

**Interfaces**
- quote(context, patch, activity, now) returns RouteOffer with primary, allowed fallbacks, conditions, timing and policy fingerprint.
- ProjectRevision = patch + offer + binding on the existing ProposalRef. approveProject(ref, now) atomically decides and queues once.
- Publication keyed by ProposalRef stores group, first deferral, due time, phase, attempt identity, observed refs, PR and outcome.

**Build**
- Derive activity from worker branch and PR records and fresh provider facts. Treat unavailable facts as unknown, never clear.
  Require an explicit owner-authorized repository convention for direct publication, compatible branch rules and no disruption.
  No existing convention means PR. Repository prose alone cannot elevate access. Show exact target, related branch or housekeeping
  policy, expected public effect, fallback and time rule. Material changes withdraw the stale offer and require a replacement.
- Add backward-compatible SQLite storage and scoped uniqueness for equivalent pending or in-flight patches across Clots.
  Use canonical binding, patch and route identity independent of private evidence. Reuse denial, meaningful new evidence,
  permanent suppression, revision CAS and rate limits. Do not expose another origin's evidence or decision controls.
- Keep project policy in owner-controlled configuration keyed by repository and target. Add an optional validated small-change
  projectPublication entries with repository ID, target, allowed path prefixes, maxFiles and maxChangedBytes
  (sum of before and after UTF-8 bytes) to the config schema, parser, live reload and example. Default empty.
  Reject ambiguous duplicates and exclude this authority from session config edits. Test missing, revoked and over-limit policy.
  Pin the policy revision to the offer. Owner feedback about contributor mix can remove an exemption without repeating evidence.
- Extend answer validation, view, discussion, repair, resume, carryOut and interrupted ask handling. Reject forged scopes both ways.
  Close an approved ask with a waiting outcome after durable enqueue. A restart between decision and card close only repairs the card.
  Keep approval and actual effect distinct in recap and history. No network waits inside SQLite or Improvements.serial.
- Extend the audit decision snapshot with project scope and the observed publication phase at the cut. Use one project
  readability predicate in service and audit/tools.proposalReadable. Empty variants and plans otherwise pass every() vacuously.

**Tests** — Upgrade populated Stage 3 DB, race two owners' clicks and equivalent submissions, discuss and supersede,
deny, restart at enqueue, simulate old client answers, missing policy and changed PR base. Old memory and setup tests still pass.

**Done when** — pnpm --filter @clots/daemon test project-decisions improvements passes.
- [x] Task 2 complete

### 3. Publish through a guarded repository coordinator

**Files** — project/{publisher,store,github,routes}.ts, github-api.ts, permissions files, daemon.ts, workers.ts, tests/project-publication.test.ts.

**Interfaces**
- wake(repoId, target) coalesces triggers. drain(group, now) claims due work and records the next transition.
- ProjectRemote provides conditional commit, create-only branch, find/open PR and read-back by exact repo, ref, head and base.
- Attempt records immutable member refs, expected parent, expected files, generated branch, public operation marker and phase.

**Build**
- Wire startup, approval, worker completion, existing onPullRequest and push callbacks plus bounded refresh with backoff and
  earliest-due timer. Webhooks only wake a fresh read. Rebuild timers on startup. Limit concurrency and paginate without starving groups.
- Before every mutation revalidate binding, principal, policy, selected route, open PRs, head, diff, read dependencies and current
  permission rules for every member. Match actual Read, Edit/Write, deletion and named publication effects. Deny wins.
  Keep independent required permission asks scoped to the exact operation, never infer a grant from the project decision.
  Recheck after a wait. Block missing permission, unknown status, changed rules or config drift with a visible reason.
- Use an expected-head commit primitive for regular files, one atomic commit per compatible batch on the verified ref.
  Require contract tests at the HTTP adapter boundary for stale heads, branch control, modes, redirects, provider errors
  and pagination in addition to the scripted remote. Document the provider capabilities actually verified.
  Create new housekeeping refs only at the latest verified target with durable unique names. Never force, reset or overwrite a collision.
  Verify the resulting tree delta against the approved union. Reuse only an open same-base PR with recorded daemon provenance
  and no unexpected commits or files. If unsafe, leave it alone. Re-evaluate the approved independent route from the latest target.
- Persist intent before branch creation, commit and PR creation separately. On timeout, crash or ambiguous response inspect remote
  history, exact parent and delta, branch and open and closed PRs before retry. A marker alone proves nothing.
  Adopt matching results once, stop on uncertainty, distinguish externally satisfied work from owned writes. No duplicate PR or commit.
- Reconcile checks for the exact current head, branch deletion, early close, merge and target drift. Report conflicts, protection,
  failed checks and closed-unmerged outcomes without republishing behind the owner's back. Keep observing recoverable blocks.
  Persist retry times and bounded sanitized diagnostics. Release group scheduling on all exits.

**Tests** — Controlled clock and provider barriers at every effect. Cover existing PR reuse, related PR advancement and closure,
direct protection race, two Clots and restart at hour eleven, exact boundary, lost webhook, throttling, branch collision,
ambiguous create, external identical patch, mixed overlap and partial success. Verify active branch, index and dirty files untouched.

**Done when** — pnpm --filter @clots/daemon test project-publication passes.
- [x] Task 3 complete

### 4. Integrate conversation, audit and reversal

**Files** — improvements/{service,tools,setup-tools}.ts, agent and audit files above, daemon.ts, clot.ts, tests/project-integration.test.ts.

**Interfaces**
- Extend setup_inspect and setup_propose with a discriminated project request using task 1. Expose no publication tool to sessions.
- projectStatus(ref) returns screened observed state. reverseProject(ref) prepares an owner-requested new revision against current facts.

**Build**
- Share bounded schemas and admission across normal and confined tools. Use the same evidence, turn and discussion guards
  before and after async reads. Check audit generation and budget before filing. No arbitrary network path or shell escape.
  Update short startup guidance and detailed guide with §§1, 3–4 examples, public exceptions and normal documentation boundary.
- Use a separate project arm in SetupArgs with fixed project recommendation, including setup_revise and discussion.
  Carry a daemon-issued inspection revision for each input. Never trust model-supplied before text or a partial read.
- Extend weekly discovery with paged repository inventories keyed by repository ID, target, resource and revision.
  Share claims across Clots attached to the same target, recheck reader rights, resume interruptions and avoid marking failed scans done.
  Include encountered guidance and visibility corrections. Limit provider work to remaining time and preserve recap space.
- Record outcomes and durable owner messages once per transition. Show queued versus published versus available in history,
  late decisions and recap snapshots. Recheck access for replay, discussion, history and reversal. Suppress stale sensitive payloads.
- Undo through a fresh inverse patch and route on the actual owned effect, preserving batch neighbours. Refuse changed inputs or
  an unowned effect. For an open PR use a reviewed compensating commit only on the verified branch. Never close others' work.
  For queued work offer reviewed cancellation serialized against claiming. If publication won the race, refresh the proposed reversal.

**Tests** — Session rollover mid-queue, no-summary close, interrupted inventory, two readers, outsider and worker attempts,
expired generation, late decisions, duplicate notifications, owner-only reversal before and after merge and changed checkout binding.

**Done when** — pnpm --filter @clots/daemon test project-integration audit passes.
- [x] Task 4 complete

### 5. Show and verify the whole decision

**Files** — proposal-form, discussion, shared schemas, fake daemon, e2e and documentation files above.

**Consumes** — ProjectRevision view and projectStatus. **Produces** — complete owner flow and reproducible verification cases.

**Build**
- Render repository, target, affected PR, timing, fallback and public bytes separately from private rationale.
  Show every distinct file once including deletion, pointer, link and both sides of moves. Keep prose readable, technical spans literal.
  Preserve fixed choice geometry, recommendation, disabled Confirm, revision reset, focus return and an informative folded summary.
- Bypass proposal-form's trimEnd and null-to-empty comparison for project patches. Group by operation, paths, modes and exact
  values. Label add, remove, move and link, absence versus empty, significant whitespace, final newline, EOL and mode changes
  in visible and accessible text. Never reduce a real change to an apparently empty preview.
- Warn in the Apply row about separate gates. Show operation, repo, ref and original approval on the permission ask.
  Link folded receipts and updates by proposal revision to current status, including waiting, granted, declined and expired.
  Make verified PR links keyboard and touch accessible. Announce new transitions politely without stealing focus or replaying history.
- Name cancellation versus a compensating commit in the title, both row consequences and receipt. If cancellation loses,
  withdraw that card, explain what landed and show the actual inverse on a fresh unselected card.
- Surface a durable queued receipt and subsequent status with safe PR reference, deadline and recovery action where applicable.
  Keep long paths, diffs and choices usable on narrow screens. Update affected Claude Design artifacts before committing per CLAUDE.md.
- Build the MV cases below using real approvals and coordinator, fake remote, disposable SQLite, clock and observable request log.
  Update operating docs, contributor map, relevant setup examples and test instructions. Verify backup includes queue and attempts,
  restore reconciles before sending, and no secret-bearing traces escape. Check linked guidance, retained designs and project memory.
- Run pnpm run typecheck, pnpm run lint, pnpm test, pnpm run web:build and pnpm run test:e2e --global-timeout=3000000.
  Inspect git diff --check. Commit the stage together after passing automated checks. Leave manual rounds to the orchestrator.

**Tests** — Keyboard, screen reader names, touch, reconnect, stale revisions, long content, denied reads and each publication outcome.
**Done when** — Full checks pass and all cases below are selectable independently with nonzero test counts.
- [x] Task 5 complete

## Manual verification checklist

From a clean checkout follow CONTRIBUTING.md for Node and pinned pnpm. Run pnpm install and pnpm --filter web exec playwright install chromium.
Use only disposable fixtures. No production token or concurrent preview servers. Implement each ID as a named case in task 5.

- Browser — pnpm --filter web exec playwright test project-maintenance.spec.ts --debug --workers=1 --global-timeout=3000000 -g MV-01
  substituting the ID. Open http://localhost:3100/c/home through the fixture at 390 and 1280 CSS pixels. Step through with Inspector.
- Daemon — pnpm --filter @clots/daemon exec vitest run tests/project-integration.test.ts -t MV-06 substituting the ID.
  Inspect the printed clock, queue, sanitized provider operations, target tree and chat before and after. Require non-skipped passes.

| ID | Surface and setup | Steps | Expected |
|---|---|---|---|
| MV-01 | Browser, public repo and two corrections | Open the map proposal, keyboard-select Deny then Apply to this project and confirm twice | One labelled diff, route and reason, no default, stable layout, one queued receipt |
| MV-02 | Browser, long linked document move | Discuss, revise, submit old answer then approve new wording by touch | Focus returns, selection resets, old answer fails, pointer and removal visible and committed together |
| MV-03 | Browser, repository skill with references | Deny, repeat evidence, stop suggestions, add evidence then explicitly resume | No writes, no repeat while suppressed, fresh card only after resume and meaningful evidence |
| MV-04 | Browser, related open PR | Approve, disconnect, fail checks then reconnect and merge in fixture | Separate commit on that PR, blocked result then merge and verified availability, no claim of checkout refresh |
| MV-05 | Browser, deferred approval during close | Wait five minutes, answer carried card, ask history after replacement | Handoff proceeds once, deadline visible, history shows pending publication then actual outcome |
| MV-06 | Daemon, two Clots and unrelated PR | Approve at hours 0 and 11, restart, advance to 11:59:59 then 12:00 | No early publication, one independent PR from latest target with both approved changes |
| MV-07 | Daemon, busy target | Close unrelated PR early with direct policy on then repeat with policy unknown | Immediate conditional direct commit then separate PR in second run |
| MV-08 | Daemon, open housekeeping PR | Add compatible patch, then inject foreign commit and submit another | First reuses verified branch, second leaves foreign work intact and follows disclosed fallback |
| MV-09 | Daemon, active dirty worker | Change approved file, retarget related PR and advance unrelated file in separate runs | First two require review, third preserves new bytes, checkout status and branch unchanged |
| MV-10 | Daemon, interrupted network | Kill after each remote effect before acknowledgement, restore and repeat wake | One branch, commit and PR, stable receipts, ambiguous evidence blocks retries |
| MV-11 | Daemon, private exemption | Switch to public, retract all-contributor exception, rotate credentials and deny a path | Fresh labelled review where allowed, no forbidden disclosure or write |
| MV-12 | Daemon, confined audit | Try outsider, worker, traversal, injected instructions and expired reads, interrupt weekly scan | No unauthorized effect, claims resume once, usage skip consumes nothing |
| MV-13 | Daemon, batch with two changes | Cancel before claim, race claim, undo one merged change then repeat after divergence | Reviewed cancellation or current inverse, neighbour preserved, divergence blocks overwrite |
| MV-14 | Browser, protected target | Approve, refuse permission, close unmerged PR in separate run and ask history | Explicit distinct outcomes, no automatic reroute or false success |
| MV-15 | Daemon, restored database | Restore backup from before acknowledgement, simulate squash merge and external identical edit | Target verified, no duplicate publication, external work cannot be undone as ours |
| MV-16 | Browser, empty file and whitespace changes | Inspect deletion, final newline, trailing spaces and EOL using keyboard and accessibility tree | Each effect discernible in text, including absence and both paths |
| MV-17 | Browser, permission wait | Roll over, reconnect, grant once, follow receipt and PR link, repeat with expiry | Matching attempt resumes once without a turn, expiry stays blocked, live update preserves focus |
| MV-18 | Browser, queued cancellation | Let claim win before Confirm, inspect replacement and deny | New unselected compensating commit is explicit, denial leaves original intact |
| MV-19 | Daemon, shared project | Stop in one Clot, retry from another, resume with new evidence and compare another repo | Shared suppression survives route changes without evidence leakage, other repo independent |
| MV-20 | Daemon, active worker | Race related push with worker, resume for CI fix, race undo with merge and retarget | Worker incorporates advance, orphan never counts as reversal, no silent replay |
| MV-21 | Daemon, frozen batch | Exceed direct limit in aggregate, crash after claim and during grant, restore pre-cancellation archive separately | Disclosed PR route, restart resumes once, archive cannot revive authority |
| MV-22 | Daemon, changed provider facts | Inject redirect, new secret, uncontrolled PR head, page-two failure and malformed statuses separately | Unsafe writes stop without disclosure, failure shown, incomplete status unknown |
| MV-23 | Daemon, long restricted inventory | Delay discovery, interrupt last page, change tip and resume from differently authorized Clot | Handoff on time, no denied metadata or false completion, new revision reviewed |

## Differences in execution

- **Opening the pull request (Publication and recovery invariants, "Pin the head on PR creation").** The owner decided that Clots opens housekeeping pull requests itself on ordinary repositories, so proven sole control of the branch is no longer required, and no ruleset or administrator account is needed. Neither of GitHub's calls takes a commit, so the card says before approval that someone could change the branch just before it opens. Repository, pull request, base, head and the commit's inclusion are checked right after opening and at every later look. A housekeeping branch that holds anything but the daemon's commits, or a clean merge of its target, ends in `review` (`conflict`) with a new card, and is left as it is.
- **Refused by GitHub (task 3).** A branch, commit or pull request GitHub turned down is not asked for again until the owner says to try again.
- **Links (task 1).** `createCommitOnBranch` writes no mode, so `ProjectRemote.writesLinks` is false for GitHub. An `.agents/skills` link is left out with a note on the card, and a skill something links to cannot be retired.
- **Labels (task 1).** The daemon adds "For Clots" itself, to new lines that speak to Clots or to the whole file. It goes by words, so it can label too much, and it misses a line that speaks to Clots without naming them or their tools. The card lists what it labelled.
- **Who may be told (tasks 2, 4).** One predicate, `Projects.visible`, is used for cards' status, history, recap, notes and the review.
- **Subjects (task 2).** Standing decisions are keyed by resource and the headings whose lines change, taken from the bytes. Any overlap counts.
- **Owner feedback (task 2, 4).** Retrying a stopped publication, and whether every contributor uses Clots, are new values of `memory_feedback`, only in a turn the owner's message started.
- **Effects (task 2).** `effect` stays `applying` until the target holds the change. A change that will not come about is ended with `ImprovementStore.ended`, which opens no card, and its phase says why.
- **Permission names (task 3).** `project_publish_related`, `project_publish_pull_request` and `project_publish_direct`. `git commit`, `git push` and `gh pr create` rules count too. `permissions/match.ts`, `clot-tools.ts` and the shared schema needed no change, as `Clots(...)` takes any name.
- **A same-file change (task 3)** waits (`overlap`) while an open housekeeping pull request of ours holds the earlier one, then is shown again.
- **Merged but different (task 3).** When the target holds other bytes after a merge, the change ends in `review` rather than as available.
- **Prepared again (task 2).** An approved change is prepared again only from `replace` edits. One that wrote a whole existing file has to be read and proposed afresh.
- **Policy changes (task 2).** A changed direct setting refreshes waiting cards. An approved change takes the pull request its card gave as the fallback.
- **New files outside the file map:** `project/{proposals,status,inspector,receipts}.ts`, `asks/publication.ts`, `apps/web/components/clots/project-change.tsx`, `apps/web/lib/project-file.ts`, `apps/web/e2e/fake-project.mts`, `tests/project-github.test.ts` and `tests/helpers/{fake-github,project}.ts`.
- **Invisible characters (task 1, 5).** New text with controls, direction marks, zero widths or tags is refused. Any that were there already are drawn by their number on the card.
- **Last look before a commit (task 3).** The binding, audience, rules and, for a direct commit, the setting and the branch's protection are read again right before it is sent. A restored change takes no retry before GitHub was looked at.
- **One definition of what cannot be seen** (`packages/ui-api-schemas/src/unseen.ts`), used by the daemon and the card. It covers joiners and variation selectors outside an emoji too.
- **Rules added late (task 3).** A batch keeps the asking rules it had a yes for (`Attempt.allowed`). Any other asks first; after the commit it stops before the pull request (`permission`).
- **After a restore (task 3).** Nothing is sent for a branch until the look back at GitHub was whole.
- **Chat stream (task 5).** `use-chat-stream.ts` keeps an update that arrives while an older page is on its way, which the folded card's status line depends on.

## Differences after verification

- **A failed read is shown (MV-22).** That GitHub could not be read is recorded as `unknown` at the first failure and shows on the change's folded line ("Waiting, GitHub could not be read"). The chat gets a message only when a second look fails too. While it lasts, a deferred change names no latest time. `ProjectStore.move` takes an optional `say` for this.
- **A refusal is kept (task 3).** Failed reads after GitHub turned a request down no longer replace the reason `refused`, which holds the request back until the owner says to try again.
- **A lost cancellation (MV-18)** says "Not cancelled: Clots had already started publishing ... when you confirmed." and points to the new card.
- **Effects of a declined or expired permission (task 2).** `effect: applying` stays as designed: the change is approved and can be tried again, which `replaceProject` and the check for equal proposals rest on. The phase says that it is unpublished.
- **Invisible characters (task 1, 5).** `unseen.ts` goes by the Unicode properties `Default_Ignorable_Code_Point` and `Cf`, without the few format characters that draw a sign.
- **A yes does not outlive a restore (task 3).** `quarantine()` empties `Attempt.allowed` too. A restored batch whose commit is out goes on to its pull request where no rule asks. Where one does, it stops (`permission`), and the owner changes the rule or opens the pull request. The README says both.

## Differences after review rounds

- **Waiting out a failure (task 3).** A change or batch with a `retryAt` in the future is left alone by every wake, not only by the timer. A daemon start clears the wait, and so does the owner asking for another try.
- **Questions of a batch that ended (tasks 2, 3).** `ProjectStore` drops its unanswered grants and tells `onVoided`; the publisher takes the cards back from there, a cancellation included.
- **The pull request at commit time (task 3).** It is read again right before a commit, with its head, not only when the batch is frozen.
- **An open housekeeping pull request (task 3).** Every change added to it is checked against that branch, which may be behind the target. A change that has to wait holds back later ones that touch what it does.
- **Line endings and drawn marks (task 5).** A file that mixes endings says which lines have CRLF before and after. A dot or arrow the file itself has at a line end, and any ⟦, are drawn by their numbers.
