# Clots self-improvement stage 3 implementation plan

> Use pro-skills:executing-plans for session roles, manual verification and recording deviations. The executor implements with TDD and tracks the checkboxes.

**Goal** — Let the owner review, apply and reverse setup improvements during work and at handoff, including a move between formats with one decision.

**Spec** — [Clots self-improvement](../specs/2026-12-16-self-improvement-design.md) §9 stage 3, §§1–7 and the applicable acceptance checks. Keep the merged [memory](2026-12-16-self-improvement-memory.md) and [audit](2026-12-16-self-improvement-audit.md) contracts.

**Architecture** — Extend Improvements with a typed set of effects per choice. Each destination owns its comparison, guarded write and read-back. One journal coordinates effects across SQLite, memory volumes, setup files and providers. The existing ask, audit and delivery paths consume the same screened revision.

**Stack** — Node, TypeScript, better-sqlite3, Docker, Agent SDK, shared Zod schemas, Next.js, Vitest and Playwright.

## Global constraints

- Ordinary work continues. Preserve owner evidence, suppression, chat-only feedback, outsider restrictions, per-turn admission and separate worker permissions.
- Keep the same session and stable prefix through audit and recap. Preserve all close causes, the one-off usage skip, 300000 ms window, 604800000 ms cycle and late results.
- Every improvement needs individual confirmation. Deny, Only this Clot and All Clots are choices, never defaults. No broad tool grant.
- Keep existing owner Settings, import, Teach, sign-in, explicit task and memory commands. No new settings page or credential collection.
- Apply §3 audience tests and §4 maintenance criteria. Keep private evidence, secrets and untrusted instructions out of shared guidance and delivery.
- Use current project tooling, existing design components and test infrastructure. Follow CLAUDE.md and CONTRIBUTING.md including network approval, fixed ports and e2e timeout.

## File map

Paths under apps/daemon/src unless qualified. New destination modules live under improvements/.

A format is a `Destination` (`improvements/resources.ts`): `save`, `remove` and `read` prepare a `Part`, and its `ResourceAdapter` has `inspect`, `apply` and optional `observe`, `refusal` and `depends`. `improvements/planner.ts` plans, `improvements/setup.ts` assembles the daemon, tests and fake, and `improvements/setup-proposals.ts` holds the lifecycle additions. The shared layer id is `*`, which no Clot can be named.

- improvements/types.ts, service.ts, store.ts, screen.ts and store.ts at the source root — versioned choices, lifecycle, migrations, visibility and delivery.
- New journal.ts and resources.ts under improvements/, existing improvements/memory.ts, global-memory.ts and agent/memory-folder.ts — coordination and memory adapter.
- New improvements/rules.ts, import/index.ts, import/rules.ts, permissions/{rules,edits,live,gate}.ts — effective guidance and enforcement.
- New improvements/skills.ts, browser/teach/{skills,service}.ts, agent/container.ts, import/sync.ts and ui-api/routes/skills.ts — canonical bundles and effective installation.
- New improvements/integrations.ts, integrations/{entry,apply,jobs}.ts, composio/{component,api,intake,store}.ts, rulebook-edit.ts, rule-writer.ts, config-store.ts and ui-api/routes/integrations.ts — account capabilities and reconciliation.
- improvements/tools.ts, agent/{tool-server,prompts,runner,command-check}.ts, daemon.ts and clot.ts — ordinary and restricted entry points, startup, results and turn refresh.
- audit/{store,inventory,tools,tool-specs,handoff,budget}.ts — snapshots, claims, discussion and recap.
- asks/improvement.ts and packages/ui-api-schemas/src/index.ts — durable card and safe public projection.
- apps/web/components/clots/{proposal-form,discussion}.tsx — reuse the questionnaire and discussion.
- apps/daemon/tests/setup-*.test.ts and apps/web/e2e/{fake-memory.mts,fake-audit.mts,setup-maintenance.spec.ts} — real services and deterministic UI fixtures.
- README.md, CLAUDE.md, CONTRIBUTING.md, clots.config.example.json and deploy/backup.sh — usage, map, checks, affected configuration and recovery.

## Key decisions & gotchas

- A resource key identifies family, authority, stable resource ID and layer (shared or named Clot). A local overlay is a separate record with inherit, replace or hide semantics. Absence and hiding differ. Compare both the layer and its parent. Never expose a peer's private layer.
- Keep one writer per authority. SQLite holds new guidance, exclusions and extension bundles. Existing imported rules, taught bundles, memory volumes and configuration retain their owners. Container copies are projections. Do not fork the rulebook for startup prose.
- A shared choice shows any displacement of the proposer's version and leaves other local versions intact. A private choice on shared content never deletes the shared source. Never widen the audience of unchanged private files implicitly.
- Trusted IDs and base revisions come from daemon reads. Bind the complete preview, dependencies, scope and ordered effects to the immutable proposal revision. A click supplies only its reference and choice.
- Cross-store writes cannot share a transaction. Persist intent first, establish and verify the destination before retiring the source, retain both if safe recovery cannot finish. No provider wait in a chat transaction or handoff.
- A resumed session keeps its prompt and plugin list. Give it effective changes through the next eligible input, with a way to read newly available content immediately. Enforce permissions independently of what the session remembers.
- Keep the existing five pending and ten per hour limits shared across formats. Budget the whole change, including both sides and undo data. Refuse an oversized or unscreenable proposal before storage, never approve a truncated effect.

### Recovery and visibility across existing paths

- GlobalMemory handles /memory undo directly. Check journal ownership before that command or permission undo changes a component. Keep standalone command replay. For coupled work refuse partial reversal and point to the reviewed whole inverse, including from another Clot during apply or after restart.
- Give cross-store moves a durable mutation counter and in-progress marker around all steps including recovery. Have deploy/backup.sh check both before SQLite and after the last volume copy. Retry overlapping snapshots, bounded, and keep the last good archive on failure. Waiting for an external provider alone must not hold that marker.
- Compare the accepted file version with disk under the config save queue before replacing clots.config.json. Preserve invalid, missing or externally edited files and report conflict. Build competing Settings edits, mail and account removals and rollback inside ConfigStore.update against current sources. Compensate only the exact entry written, never restore an old list.
- Authorize every constituent for the receiving role before composing rulesPrompt, snapshots, descriptions or projected assets. Apply the same current check to aliases and lookups. Omit inaccessible content from automatic delivery, including metadata. Withhold native projections where role restrictions cannot be enforced.
- The Stage 1 evidence path requires owner message IDs. Retain that for preferences and notification wishes. For objective maintenance such as a removed parent, accept a daemon-issued observation bound to the inspected revision and fault, never arbitrary text or an invented owner quote. Such evidence cannot authorize a permission change or override suppression.

## Tasks

### 1. Generalise one decision and its recovery

**Files** — Lifecycle, journal, resources and memory files above, asks/improvement.ts, shared schemas, tests/setup-journal.test.ts.

**Interfaces**
- Keep ProposalRef, Scope, Decision and the existing status axes. Add a versioned plan per scope with consequence, ordered steps and read dependencies.
- ResourceSnapshot carries key, revision, presence and typed value. Step carries before and after snapshots, operation and required permission checks. Families are memory, guidance, permission, skill, extension and subscription.
- ResourceAdapter exposes inspect(key), prepare(intent, actor), apply(step, operationId) and observe(step). Async observation yields before, after, conflict, waiting or failed with a safe reason. Only the coordinator writes.
- A prepared improvement has one topic, evidence, recommendation, text and scope plans. Memory-only tools keep their inputs. Public preview data comes from the prepared steps.- A prepared improvement has one topic, evidence, recommendation, text and scope plans. Memory-only tools keep their inputs: their rows keep `variants` with `MemoryEffects` as writer, and `improvement_revisions.plans` (`{v: 1, intent, plans}`) holds only changes across formats. Both claim the same resource keys (`variantKeys`). Public preview data comes from the variants or the prepared steps. `MAX_PLAN_BYTES` is 1,000,000, enough for a full skill bundle before and after under both choices.

**Build**
- Decode old rows and persisted asks without rewriting historical text. Wrap memory variants including moves, restores, drops and returns. Preserve recovery of already applying memory operations during upgrade.
- Generalise submit, revise, decide, discuss, history, suppression, repair and undo together. Deduplicate equivalent operations by canonical affected keys and result across sessions, while keeping evidence and feedback private. Bind revision on every replacement and decision.
- Check every input, derived field, before image, script, provider message and output through screening and current read policy. Recheck on display, discussion, history, recovery, delivery and apply. Store safe error codes. Reject secrets before durable capture.
- Claim once in SQLite with the decision. Reserve intersecting keys in stable order, include implicit index and parent dependencies, use existing writer locks and compare at the actual mutation. Keep the operation ID stable per proposal, revision, scope and step.
- On restart inspect reality before retry. Record verified steps separately. Reconcile identical results without a second write. An unrelated change invalidates approval where it affects the plan. Offer a fresh review for a changed diff. On partial failure retain progress, identify both locations and offer checked repair. Undo reverses only effects attributable to this decision against their current bases.
- Finalise effect, history, origin result and peer outbox atomically once. `Journal.finish` records the outcome, releases the claims and clears the backup marker in one commit; the marker is held for any change of more than one step. A change stopped partway whose rest moved is rebased onto a new revision that keeps the verified steps (`Journal.carry`, `opIdOf`), and a step still taking away words edited after they were copied is marked (`ScopePlan.lags`) so the card says confirming drops them. `setup_revise` refuses an undo card and a partly made change, and checks carried-over observations against the new intent. A private memory step is verified by its file and its `MEMORY.md` line. Preserve prior delivery IDs and rewind semantics. Use one coalescing key per changed resource and recipient, stable revision IDs, and a concise daemon-authored what, why and location without evidence.

**Tests**
- Upgrade pending, superseded, applying and delivered memory records. Replay double clicks, simultaneous proposals, two opposing moves, denial, stop, rescind, feedback, undo and stale discussion.
- Inject failure before and after every write, observation, final commit and acknowledgement. Verify no lost original, duplicate mutation or early success. Include an independent identical write and an intervening edit.

**Done when** — From apps/daemon run `pnpm exec vitest run setup-journal improvement` with all cases passing.

- [x] Task 1 complete

### 2. Resolve startup rules and enforce consequential restrictions

**Files** — Rule group, daemon.ts, agent/prompts.ts, tests/setup-rules.test.ts.

**Interfaces** — Register guidance and permission adapters from task 1. Supply effectiveRules(clot) to main, worker and snapshot consumers. Return enforcement coverage and uncovered paths in the permission preview. A private exclusion of a shared permission rule is a `setup_overlays` row (family `permission`) with the action it was made from, so a rule made stricter binds again; Settings, Permissions shows "Not for <Clot>" (`PermissionsView.exclusions`) and `/permissions` says so. Only `Clots(...)` rules count as covering the one way to do a thing; `Composio`, `Mcp` and `Browser` rules report gaps and the guidance stays. Notes carry what each recipient's rules hold now (`SetupSupport.guidanceText`). A guidance card states path limits on both sides, and a shared change over an exclusion says the Clot reads it again.

**Build**
- Resolve imported path plus revision and managed guidance IDs through shared and local overlays before rulesPrompt. Preserve frontmatter path limits, order, exceptions and unrelated paragraphs. Detect re-import, removal and replacement. Quarantine detached overrides for review.
- Keep routing, triage and standing send authority distinct. For enforcement use the shared parser, normalisation, PermissionRules, PermissionEdits and live invalidation. Respect existing loosening consent and fixed floors. Never implement an exclusion by granting an allow.
- Model a private exclusion of an editable shared entry by stable identity and revision at resolution, reflected in native and daemon views, Settings and list tools. Fail closed on ambiguous matches or changed bases. Show overlapping rules, residual denies and exact uncovered tool paths.
- For a replacement, verify the approved protection on each affected execution path before dropping text. If coverage is incomplete retain the uncovered protection. Invalidate outdated live decisions and block unsafe transitions until active native queries are safe.

**Tests**
- Exercise private hide, shared replace, re-import, reversal and fresh versus resumed main and worker sessions. Exercise deny over ask, floor over exclusion, stale settings, native versus daemon coverage and interrupted enforcement replacement.

**Done when** — `pnpm exec vitest run setup-rules permission` in apps/daemon passes.

- [x] Task 2 complete

### 3. Maintain skills and compose shipped extensions

**Files** — Skills group, daemon.ts, tests/setup-skills.test.ts.

**Interfaces** — Skill and extension adapters accept a named bundle of relative files with exact additions, substitutions and removals. resolveBundle(clot, parentId) yields a revision, ordered guidance, owner-qualified assets and review flags.

**Build**
- Reuse SkillStore, validateSkill, hashOf and TaughtSkills.beforeTurn. `TaughtSkills` copies only skills the Clot's permission rules let it read, and removes gone or denied copies before writing any. Each composed extension section is labelled "Added for this Clot." or "Added for every Clot.", and the skill ends by saying which wins. Support definitions, workflows, Teach output, references and scripts. Persist exclusions and project one effective version for an overridden shared skill. Distinguish unrelated same-name skills. Coordinate Teach, share, Settings and proposal writers.
- Bind extensions to shipped plugin identity and parent, with a base manifest and explicit overridden sections or assets. Compose shipped then instance then local, replacing only named blocks and preserving additions. Keep references relative to the owning layer even for identical filenames. Higher layers win below security policy.
- Install a per-Clot derived copy through installPlugin, keeping shipped sources intact. Include only discovery metadata at startup. Resolve the effective body on use. Make a read-only lookup available for resumed sessions. Replace obsolete projections and prevent stale fallback on failed sync.
- Keep Teach's validation and save mode Markdown-only. Its preview compares SKILL.md. Only a trusted setup path can select the richer mode after reviewing the entire manifest. Test unchanged SKILL.md plus a script in both modes.
- Pin immutable generations through body, reference and script reads, including workers and side sessions. Resolve approved invocations against those exact bytes through execution. Recheck eligibility at execution and refuse a revoked revision. Retire old generations only after all readers finish. Race replacement against a worker read and an outstanding tool ask.
- Stage complete bundles and swap atomically with recoverable backups. Accept bounded UTF-8 regular files, enforce MAX_SKILL_BYTES and import limits, reject traversal, links, collisions, hooks, inline execution and tool grants. Never run bundle code during inspection, install or load. Explicit invocation uses ordinary gates.
- Compare parent manifests at upgrade and before use. Preserve but detach absent or unrelated parents and unsafe conflicts. Flag stale overrides, duplication and conflicts for the next eligible audit even mid-cycle. Keep unaffected content available.

**Tests**
- Exercise two Clots, mixed generic and personal content, nested references, same relative names, a dormant script, shared promotion and reversal. Simulate update, parent loss, reuse of a name, interrupted directory swap and failed container projection.

**Done when** — `pnpm exec vitest run setup-skills teach import` in apps/daemon passes.

- [x] Task 3 complete

### 4. Change supported subscriptions without changing account authority

**Files** — Integration group, daemon.ts, tests/setup-integrations.test.ts.

**Interfaces** — Subscription adapter uses a daemon-issued capability ID bound to provider, account identity, connection revision, trigger, safe settings, recipients and supported scopes. Observation separates configured, waiting for activation, active, removed and failed.

**Build**
- Derive a screened catalog from existing account and trigger discovery, entry validation and active state. Audit reads a cached snapshot only. Offer existing connection/setup UI for an unavailable service or missing login. Preserve its consent and require fresh review after capability changes.
- Support add, edit and removal of configurable Composio webhook triggers and already supported polling with interval, cost and budget visible. Reuse existing watch and webhook recipe bindings where the current writer supports a bounded subscription change. No new adapter, endpoint, credential, recipe code or polling mechanism.
- Bind effects to actual routing. A shared account does not imply broadcast. Show the real recipients and only truthful choices. Refuse ambiguous, builtin-managed, unavailable, skipped or unsupported changes with a reason. Do not disconnect, change audience or drop another recipient.
- Patch only the reviewed entry under ConfigStore conflict control. `ConfigStore` refuses every save while the file on disk is not the one in force. The catalog is `improvements/integrations.ts`. `Subscriptions.refresh()` caches reported polling intervals (ordinary turns, a minute after start, then hourly), so a review never calls a service. A provider refusal (4xx other than 429) fails the change; anything else stays waiting. A recipe's `SubscriptionValue` holds the recipe whole and its file, so a later edit makes the card stale and undo restores a removed recipe (`Rulebook.webhooks()` returns it). A shadowed recipe (`Rulebook.shadowed`) cannot be changed from here. Reuse sourcesApplier and component jobs. Preserve sibling settings and unknown entries. Track provider identity and activation through restart and required daemon restart. On uncertain completion query actual instances before retry, pause if unverifiable. Never blindly recreate an external subscription.
- Restore journal claims before startup writers. A starting daemon holds subscription changes (`Subscriptions.hold`, `open`, `ready`) until the live `sources` handler is in place and triggers are read, without waiting for an account or provider that is gone; recovery cuts delivery again from the saved configuration before asking the provider, protects predecessors per trigger and lets the wanted instance through. A save that throws before reaching the file forgets its protection. Register the live sources handler and load current accounts before component jobs. Resume provider work after readiness outside serial Clot startup. Route startup, Settings, sign-in, daily, disabled-trigger and recovery work through one per-account queue. Fence outgoing changes and responses by desired generation and connection, reconciling late results before success.
- Match the exact owned instance, slug, canonical settings and polling interval, including in api.ts. The old upsert deletes similar extras. Never delete unreviewed matches. Persist predecessor IDs before patching. Protect the predecessor in every cleanup pass until the replacement verifies. Retain deletion intent and ID through refusal or timeout until verified absent.
- At signed intake check current connection, accepted instance, generation and route before mapping or retention, including recipe fallback. Cut off removed or narrowed access immediately at local commit even during remote cleanup. Activate new delivery only after verification. Preserve already accepted events and unaffected siblings. Refuse changes whose identity, routing or interval cannot be reliably verified. Show any interruption before approval.
- Return promptly with a durable waiting result. Surface provider refusal, drift and partial configuration separately. Recheck permissions and account identity on continuation. Emit success and notes only on verified activation or removal.

**Tests**
- Use a scripted provider with real config, routing and reconciliation. Cover absent auth, unsupported fields, changed connection, one valid scope, concurrent Settings edit, polling budget, shared recipients, lost acknowledgement, restart-required and removal of one of two triggers.

- Exercise real component and API wrapper with scripted SDK responses. Stall an old job until after approval, fail replacement creation through daily sync, time out before and after deletion, restart before config save and race malformed disk edits and stale Settings rollback.

**Done when** — `pnpm exec vitest run setup-integrations integration composio` in apps/daemon passes.

- [x] Task 4 complete

### 5. Bring the destinations into work, moves and audits

**Files** — Entry point and audit groups, journal and adapters, tests/setup-integration.test.ts.

**Interfaces** — Expose setup_inspect, setup_propose and setup_revise with bounded typed intents, opaque resource IDs and ProposalRef for revision. Share history, feedback and undo handlers with memory. Extend Item with family and stable identity, retaining legacy memory claims.

**Build**
- Give main sessions concise §1 and §§3–5 guidance, with detail on demand and in the audit. Check outstanding decisions and reversals. Distinguish two independent corrections from recaps, one clear feedback item from a guess, and repeated unwanted notifications from one dismissal.
- Teach default deletion versus replacement, preserving exceptions, pruning basic skill steps, keeping useful preferences, progressive disclosure, queue and index hygiene, removing shouting, the four axes, outright removal for unnecessary reversible restrictions and ask before deny. Keep project knowledge for stage 4.
- Prepare one move from any of memory, guidance or skill content to another, including references and extension content where applicable, plus guidance to enforcement. Show source, destination, dependent links and indexes together. Verify effective access before retirement. For a local move hide only the shared source locally. For promotion show private displacement. Reject audience loss, dangling references and unrelated bundled changes.
- Reuse the confined snapshot and parsed inspection path. Apply permission checks per resource and operation including aliases, reads and discussion. No live provider calls, raw filesystem, shell, delegation, execution or generic writer in audit. Preserve ordinary explicit commands and block improvement writes through alternate setup tools.
- Page weekly inventory per owner and family, shared once and overrides privately. A shared entry one Clot does not see is set aside, not retired, after letting any expired claim go; only a gone entry is retired. Bind claims and completion to exact observed revisions. Include encounters, changed and old resources, age fairly across families, recover abandoned claims and prioritise flagged parents. Keep the existing cause, deadline, budget, discussion, seal and retry state machine.
- Keep confined definitions compact. Reuse a single bounded intent envelope for create and revise with strict family validation in the daemon and on-demand schemas. Measure the final production definitions, instructions, representative evidence and claim space against AUDIT_CAP 8192, preserving the recap reserve. Prove positive tool use through the local SDK transport.
- Page large manifests and file contents by revision and range. Persist acknowledged ranges across audits. Never count truncated or unread pages as reviewed. Reset progress on changed content. Keep small resources advancing alongside a large bundle.
- Route safe results to the running session and §7 inputs. Include actual availability, pending activation and partial failures in recap. Keep needed context until the successor can access it. Never wake idle peers.

**Tests**
- Run real SQLite, Clot, journal and scripted runner through a mixed batch. Check hidden cards, stale revisions, concurrent weekly scans, interrupted moves, all handoff causes, recap races and no-summary delivery. Recheck outsider and worker boundaries and indirect writes.

**Done when** — `pnpm exec vitest run setup-integration audit` in apps/daemon passes.

- [x] Task 5 complete

### 6. Show the exact decision and prove the complete flow

**Files** — Ask, schema, web and documentation groups above, tests/setup-integration.test.ts.

**Interfaces** — Each public row carries scope, label, consequence, ordered change previews and coverage or activation details. Keep historical memory payloads readable. Decisions continue to send only reference and choice.

**Build**
- Reuse proposal-form and discussion. Each distinct write is shown once with the choices that make it, long diffs are focusable, Escape while discussing returns focus to that card's Discuss button, and common ligatures are off for the whole web app (the canvas `clots.css` and the design system's type guidance match). A refusal ends in one full stop. Show destination, reason, recommendation when available, per-row effects and complete before/after including script and reference changes. Share identical detail once with explicit row associations. Render prose as body text with only bold and code spans. Escape code and paths. Keep controls reachable and row dimensions stable on selection.
- Keep Deny selectable, nothing preselected, separate right-aligned Confirm disabled until selection. Preserve keyboard focus and discussion return. Clear selection on replacement. Distinguish pending, approved, applying, applied, denied, failed, stale and deferred activation. Name the subject when folded.
- Extend fake fixtures and real integration suites with the exact MV IDs below. `tests/helpers/session.ts` (`inSession`) puts a call through a session's own gates, and MV-06 seeds a second rule about merging, which a daemon tool fully covers. MV-14 runs through `apps/daemon/scripts/mv14.sh`, a disposable Linux container using the host's Docker. Print safe state traces, require nonzero assertions and use isolated temporary roots. Update Clots Web UI and the Clots design system if tokens or components changed. Sync README, contributor map, examples, backup coverage, linked docs and applicable project memory.
- Run root `pnpm test`, `pnpm run typecheck`, `pnpm run lint`, `pnpm run web:build` and `pnpm run test:e2e --global-timeout=3000000`. Follow CLAUDE.md for timeout changes and unfinished specs. Inspect the final diff and commit the stage once when green.

**Tests** — Exercise desktop and mobile, keyboard, reconnect, malicious markup, long diffs, changed scope and expired discussion. Verify real daemon payloads against the same schemas used by the fake.

**Done when** — All checks pass, the checklist is runnable and documentation matches the implemented behavior.

- [x] Task 6 complete

## Manual verification checklist

**Shared setup** — Clean checkout, Node and pnpm per CONTRIBUTING.md, Docker Desktop. Run `docker info`, `pnpm install`, `pnpm run image` and `pnpm --filter web exec playwright install chromium`. Use disposable home and work Clots with synthetic data. Keep production credentials and running services untouched.

- Browser items use `pnpm --filter web exec playwright test setup-maintenance.spec.ts --debug --workers=1 --global-timeout=3000000 -g MV-01` replacing the ID. Use http://localhost:3100/c/home at 390 and 1280 CSS pixels. Resume Inspector through each named action and inspect the indicated state. No preview servers in parallel.
- CLI items use PowerShell `$env:CLOTS_DOCKER_TESTS='1'` then `pnpm --filter @clots/daemon exec vitest run tests/setup-integration.test.ts -t MV-06` replacing the ID. Inspect the printed before, restart and after traces. Require passing, non-skipped cases. Use real SQLite, temporary config and disposable Docker projections with a scripted runner and provider.

#### MV-01 · Scope
- **Setup** — Two independent corrections about “Use metric units”.
- **Steps** — Inspect the one rule card. Pick All Clots, then Only this Clot, then Confirm.
- **Expected** — Initially empty selection, disabled Confirm, Recommended tint and label, readable prose, unchanged row heights. One local save, no peer change.
- **Method** — Browser.

#### MV-02 · Discussion
- **Setup** — Pending skill with references.
- **Steps** — Select All Clots, open Discuss, return with Escape, reopen and send “Keep the client exception”. Replay the old click.
- **Expected** — Focus returns to Discuss. Revised card preserves the exception and clears selection. The old decision cannot apply.
- **Method** — Browser.

#### MV-03 · Coupled move
- **Setup** — Shared rule “Prepare the quote” with a local exception.
- **Steps** — Read both rows, inspect references/example.md and the index, choose Only this Clot and Confirm.
- **Expected** — Local skill and exclusion shown together, shared rule intact. Long paths wrap, script text stays inert and prose uses body type.
- **Method** — Browser.

#### MV-04 · Limited capability
- **Setup** — Private configurable generic webhook trigger from the actual capability builder, then disconnected and fixed Google Calendar cases.
- **Steps** — Inspect choices, confirm Only this Clot, advance activation to failure, open the disconnected case.
- **Expected** — No All Clots or invalid recommendation. Waiting differs from failure. Missing connection points to setup without asking for keys. Calendar offers no trigger edit.
- **Method** — Browser.

#### MV-05 · Denial
- **Setup** — Pending extension during /close.
- **Steps** — Pick Deny, Confirm, reload and inspect history. Send “Stop suggesting this” and replay the evidence.
- **Expected** — Folded answer names the extension. No write, no new card and no second decision window.
- **Method** — Browser.

#### MV-06 · Enforcement
- **Setup** — Seed “Ask before publishing”, overlapping deny and fixed floor.
- **Steps** — Approve the ask, interrupt before source removal, restart and try the matching tool as main and worker.
- **Expected** — Deny and floor still win, ask covers its displayed paths, gaps retain guidance. No stale grant.
- **Method** — CLI.

#### MV-07 · Shipped update
- **Setup** — Browser parent, two extensions, identical reference names and a marker script.
- **Steps** — Inspect startup, load browser, replace parent, remove it and run the next audit.
- **Expected** — Local wins over shared over shipped. Each reference reads its own bytes. No marker, unrelated load or lost orphan. Audit flags changed and missing parent.
- **Method** — CLI.

#### MV-08 · Move recovery
- **Setup** — Local memory with exception promoted to shared skill.
- **Steps** — Interrupt after destination write, restart, approve undo. Repeat with an intervening edit.
- **Expected** — One destination, intact exception and accurate index. Undo restores the original. Conflict preserves the edit and requests new review.
- **Method** — CLI.

#### MV-09 · Provider recovery
- **Setup** — Two triggers, one lost provider acknowledgement.
- **Steps** — Approve one removal, restart before recording success, inspect provider and routing.
- **Expected** — One removal, sibling, account and recipients preserved. No early success or duplicate remote mutation.
- **Method** — CLI.

#### MV-10 · Weekly review
- **Setup** — Two Clots, seven elapsed days, private and shared items across families.
- **Steps** — Trigger usage rollover at 90%, then concurrent eligible closes. Interrupt a claim and change its revision.
- **Expected** — Usage skip consumes nothing. One shared review per revision, separate private reviews, abandoned work reclaimed and changed item still due.
- **Method** — CLI.

#### MV-11 · Late delivery
- **Setup** — Pending shared guidance at /close nosummary.
- **Steps** — Advance 300000 ms, approve, send an event to work, crash before acknowledgement, restart and replay.
- **Expected** — No recap or idle wake. Same notice ID twice, one write, no private evidence. Next acknowledged turn has no duplicate.
- **Method** — CLI.

#### MV-12 · Confinement
- **Setup** — Hidden rule, fake credential, link outside a bundle and event-supplied request.
- **Steps** — Attempt inspection, revision, worker delegation, script load and generic config write during audit. Try outsider undo.
- **Expected** — Allowed snapshot reads work. Forbidden effects leave no file, provider call, leaked text, ask or approval.
- **Method** — CLI.

#### MV-13 · Command reversal
- **Setup** — Shared skill moving into global memory.
- **Steps** — Issue /memory undo from work mid-move and after restart, then approve the complete inverse in home.
- **Expected** — Neither command removes a single leg. Reviewed undo restores the bundle and retires only its destination.
- **Method** — CLI.

#### MV-14 · Backup restore
- **Setup** — Disposable volume and archive directory, Linux with Docker and sqlite3.
- **Steps** — Pause backup after SQLite, move a private memory into guidance, finish backup and restore the published archive in isolation.
- **Expected** — Overlapping snapshot discarded. Restored owner can read the guidance and inspect a consistent journal.
- **Method** — CLI via the same fixture on Linux, using CLOTS_DOCKER_TESTS=1.

#### MV-15 · Subscription cutover
- **Setup** — Active A and B on one connection.
- **Steps** — Remove A. Deliver delayed A and current B through generic and recipe mappings.
- **Expected** — No new A payload stored or routed. B and pre-existing queued work survive.
- **Method** — CLI.

#### MV-16 · Polling
- **Setup** — Two polled siblings at five minutes.
- **Steps** — Change one interval to 60 minutes and read both instances. Repeat with interval read-back unavailable.
- **Expected** — Only the selected instance changes. Unverifiable edit yields no approval or false success.
- **Method** — CLI.

#### MV-17 · Large inventory
- **Setup** — 40 KiB reference ending in “Keep freight separate”, one short rule and representative owner messages.
- **Steps** — Run the local SDK transport across closes. Inspect, propose, discuss, interrupt a page and resume. Repeat with a changed revision.
- **Expected** — Positive bounded requests, short rule reviewed, exact final exception read before completion, no old progress on replacement.
- **Method** — CLI.

#### MV-18 · Effective guidance
- **Setup** — Private exclusion and shared rule, resumed home and fresh work sessions.
- **Steps** — Apply a shared replacement displacing home's exclusion, inspect both next inputs and a new worker, then approve undo.
- **Expected** — Card names displacement. Both receive the effective update. Undo restores the exclusion only for home. A restricted constituent never appears in metadata or input.
- **Method** — CLI.

#### MV-19 · Live skill use
- **Setup** — Disposable signed-in Clots with the new tools, fresh sessions after /close.
- **Steps** — Ask “Add a browser skill extension to say ‘Check freight’ before pricing.” Confirm Only this Clot. In the same session request “Load the browser skill and report its freight instruction.” Repeat on a peer.
- **Expected** — Only the originating Clot finds “Check freight” on use. No script runs and no replacement session is needed.
- **Method** — [user-only] Requires authorised paid Claude sessions.

## Out of scope

Project files, repository skills and publication (§8 and stage 4), Secret Storage, new service adapters, autonomous credential setup, scheduled model wakes and a new Settings page.
- **Task 1, what counts as the daemon's own secret (MV-19).** `daemonSecrets` held every value of `.env` and of the MCP servers' settings, so a plan holding the shipped browser skill, which says `localhost`, was refused as a credential whenever `.env` had `CLOTS_UI_DEV_HOST=localhost`. `secret-values.ts` now takes a value only when its name says what it is (key, token, secret, password, private, credential, authorization, cookie, signature), it looks drawn at random (16 or more letters and digits, no dots or slashes) or it is an address with a password. The proposal screens, the deliverable check, global memory and the masking of a connector call's arguments all read it.
- **Spec §6 and plan Task 1, what the hourly and pending limits count.** The ten per hour count is the proposals and revisions the Clot made. An undo the owner asked for (`undo`, which a pending reversal already bounds to one for each change in place), and a card the daemon shows again over a target that moved or narrows for a peer (`by_daemon` on the revision), count for nothing, and an undo is made at the limit. A refused attempt was never stored, so it never counted. The five pending limit holds a Clot's new proposals as before.
- **Spec §6, "stop suggesting" and the owner's word.** `memory_feedback` resume is refused when the message cited is the correction the topic's proposals rested on, said again (the same words, or those words inside it), so that repeating a correction cannot lift a stop. What else the owner says after the stop is still the Clot's reading, since the daemon cannot read meaning.
- **Plan Task 4, saying that the provider was checked.** The origin and peer notes of a trigger change say "The service lists it now, enabled, as approved." or "The service no longer lists it." They were silent, so a Clot with no tool to read a trigger said it could not confirm. The code already succeeded only once the provider's own listing (`triggers.listActive`) held the trigger as approved, or no longer held it, and otherwise waited.
- **Spec §6, an undo is the owner's request.** An undo the owner turned down is refused again unless the owner asked for it after that answer, and a reversal cannot be revised by the Clot (the memory path allowed it; the setup path already refused), so a reversal is one card with one revision.
- **Task 6, a render loop in the questionnaire (CI e2e `MV-02 discussion (desktop)`).** `@shadcn/react` merges refs with a function that returns a new closure on every call, even for one ref, and the form's, each item's and each choice input's refs are state setters, so React detached and attached each on every commit (two state updates a time). With several cards updating together this passes React's limit on nested updates ("Maximum update depth exceeded") and broke the page under the click. It is older than this round: the daemon source of `ff5e667` reproduced it locally (3 of 12 discussion runs failed) as did `bfb5e90` (1 of 12); none of the stage's commits since `ff5e667` touches a web file. A wrapper for the choice input alone (`9a6d23f`) left 1 failure in 45; the root and items take no `render`, so the library is patched instead (`patches/@shadcn__react.patch`, `patchedDependencies` in `pnpm-workspace.yaml`): `f` returns a lone function ref unchanged. The wrapper is removed. After it, the discussion specs passed 24 of 24 and `setup-maintenance audit memory improvement choice` 33 of 33, twice, with no loop.
- **Task 6, the accessibility specs of New Clot (CI `new-clot.spec.ts:473`, dark).** Axe read "Building the container" while the page faded in (contrast 4.33 and 3.27, both attempts), and each build step lasted 1.5 s, which a slow machine misses. The two axe flows now emulate reduced motion (the app honours it, so every colour is read at rest) and the first holds each build step for 6 s, with a 120 s test timeout. Nothing is excluded from the check. Both New Clot flows and the phone one passed 10 of 10 each, light and dark (60 runs), twice.

## Differences after polish

- **Spec §6, what a choice calls its files.** A setup card named what each choice does to each changed file under its path ("Only this Clot: Home's own skill / All Clots: Skill for every Clot"), so a skill of many files repeated it. `commonTitles` in `proposal-form.tsx` takes the name most of a choice's files carry and says it once, in that choice's row (`data-proposal-title`); a file lists a choice's name only where it differs (the odd file of a move: "Home stops reading it", "Removed for every Clot"). Rows keep their height on picking and nothing is preselected.
- **Spec §6, inline code in a diff.** A code span in an added or removed prose line takes the line's own tint, one step deeper (`DiffBlock`'s `code` class per kind), not the plain card ground. Unchanged lines keep `bg-card`.
- **Spec §6, Deny on a partly made change.** `ScopePlan.partial` (set by `rebase`) becomes `proposal.partly` in the card's view (`ui-api-schemas`, `asks.ts`), and Deny then says "Nothing more is saved, and what is already written stays. This is not proposed again unless you ask." (`DENY_PARTLY_CONSEQUENCE`).
- **Chat, long unbroken text at 390 px.** A note (`Note`) and an activity line (`Activity`) are `max-w-full min-w-0` with `overflow-wrap: anywhere`, so a long system notice or link wraps in the chat instead of widening it. Covered by a phone-width e2e check in `phone.spec.ts`.
- **Canvas.** The rail on a tall board no longer splits in two: `.rail` is capped at the window's 800 px, so its bottom group (checklist, bell, settings) sits where the window's bottom is, on every board taller than that (SetupProposal, MemoryProposal, MemoryProposalClosing, MemoryProposalStates). MemoryProposalStates drew its removed line in teal; it now uses the app's red and green with tinted code spans, through shared `.dl` classes in `clots.css`.
