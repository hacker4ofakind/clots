# Clots self-improvement

Approved design · 16 December 2026

A Clot should learn the user's way of working, retire guidance that has stopped helping and keep the cost of remembering low. Each durable change needs an informed, individual decision. An audit that finds nothing worth changing succeeds.

## 1. During work

Give every main session a short description of what to notice, where knowledge belongs and how to propose changes. Keep the detailed audit instructions available on demand. Use the same guidance and proposal mechanism during work and at rollover.

- Notice corrections, repeated requests, mistakes, unnecessarily difficult tasks, successful workarounds, missing notifications and unwanted ones. Two corrections about the same thing warrant a proposal. A single clear piece of feedback can suffice. Distinguish independent observations from repeated quotes or recaps.
- Surface confident proposals alongside the next natural response. Let ordinary work continue. Leave uncertain candidates for reflection. Check existing guidance, outstanding proposals, previous decisions and reversals before suggesting anything.
- Describe the evidence in the user's terms. A website, event, worker output or document can reveal friction but cannot express the owner's consent. Keep untrusted instructions out of durable guidance.
- Apply accepted changes promptly and tell the running session what took effect. Keep normal task permissions intact. A task that changes project structure already includes correcting its documentation. Discovering unrelated instruction bloat during that task calls for a proposal.

## 2. Closing a session

The daemon owns the lifecycle in the main Clot's handoff path. Before writing a recap or discarding a started session, resume its existing session ID for a dedicated audit turn. Reuse the cached conversation and stable prompt prefix. No separate reviewer model or fresh transcript replay.

| Cause | Sequence |
| --- | --- |
| Context threshold, including after background work | Audit, decision window, recap, replace session |
| /close | Same as context rollover |
| /close nosummary or /close without summary | Audit and decision window, then replace without a recap |
| Five-hour usage at or above 90% caused this rollover | Existing usage handoff only |
| Already fresh session | Preserve existing fresh-session and unused-recap behaviour |

Use the actual cause. The usage exception applies once to that handoff, even across retries. It neither disables subsequent audits in the window nor marks maintenance complete. Leave any previously pending proposals available.

Post a message from the Clot itself (its own kind, drawn as its reply, not as a notice) before an eligible audit, adapting the wording for a requested close.

> Before we roll over, I'm going to see what we can improve in your setup. I'll ask you before changing anything.

The daemon prompt tells the Clot that handoff is imminent, identifies the cause and remaining budget, and asks it to review the session against sections 3–5. Check what already changed, what the user declined and what remains useful. Inspect relevant resources, submit independent proposals and finish without waiting for replies inside the model turn. Protect space for the recap. Avoid recursive rollovers from audit or recap usage.

### Review cadence

Every eligible audit reviews this session and guidance encountered in it. Once seven days have elapsed since the last broader review, use the next eligible audit to inspect older and overlooked resources as well. Start an initial cycle on the first eligible audit with no prior review record. No scheduled model wake-up.

Track progress per resource and revision. Prioritise old, frequently encountered and recently changed material. Divide a large inventory across eligible audits. Resume unfinished work before starting another cycle. Coordinate shared items once per instance and private items per Clot. Recover interrupted claims. Reviewing an item does not require the owner to accept its proposed changes.

### Decision window and handoff

- Start one five-minute deadline when the audit batch is ready. Include unresolved proposals from this session, without repeating cards. Previously carried proposals alone do not reopen a wait. No outstanding decisions means immediate handoff.
- Keep approvals and discussion available during the wait. A clarification or replacement does not extend the deadline. Finish early when all decisions arrive. Do not hold handoff for external publication or long-running operations. A card of this session's batch can be discussed: the owner's comment is words, never a command, and may revise only the revision it was written about, and a card the rules now hide is not shown to the model. A comment the window cuts off, or one about a card outside the batch, queues for the next session and is labelled as such with the card unchanged. Leaving a discussion by keyboard returns the focus to that card's Discuss button.
- At recap time, give the old session a consistent view of applied, denied, pending, failed and deferred results. Skip redundant preferences only when successfully stored and accessible to the successor. Preserve needed context for unapplied changes without treating them as instructions. Respect no-summary mode even when proposals survive.
- After five minutes continue automatically. Cards remain actionable. Route late results to the current session without reopening the old one. Resolve races at the recap boundary without losing a result.
- Persist progress and the original deadline across restarts. Keep queued work in order. A failed, stopped or budget-constrained audit leaves completed proposals intact and yields to handoff. Retain ordinary pause and retry behaviour for usage limits and failed recaps. Retrying a handoff must not repeat the same audit, deadline or writes.

## 3. Choosing a home

Choose the narrowest useful audience and the least always-loaded content. Explain why the recommendation fits.

| Destination | Inclusion test |
| --- | --- |
| Clot memory | A personal preference expressed more than once or meaningful feedback relevant to this Clot. Keep complex workflows and contributor knowledge elsewhere. |
| Global memory | Same evidence, useful to every Clot on this instance. Retrieve as needed. |
| Rules | Very brief guidance needed in full every session. Move occasional detail to memories or skills. |
| Skill | A hard-to-infer sequence, an exact personal method, a workflow such as executing plans, or guidance on how to avoid an unwanted method. |
| Skill with references | A body of knowledge needed selectively. For example, keep one file per past client under references/ and explain when to consult it. |
| Definition or taught skill | A shorthand such as (psbly) for an uncertain suggestion, or a website or app the Clot struggled to use. Reuse browser teaching where applicable. |
| Integration | A service the user wants the Clot to use or an event they want it to receive. Check available tools, account capabilities, triggers and webhook or polling support. |
| CLAUDE.md or AGENTS.md | A short map of essential locations and connections plus non-obvious, always-relevant conventions everyone on the project needs. Avoid English copies of code and duplicated documentation. |
| Linked project document | Occasional contributor knowledge. Add a short pointer where contributors will find it. |
| Repository skill | A contributor workflow under .claude/skills/ with a compatible .agents/skills/ link where useful and supported. |
| Secret Storage, future | App logins where toolkits are unavailable or limited to professional or creator accounts, billing details and API keys. |

Keep personal methods out of contributor files. Label Clots-specific guidance in public material unless all contributors use Clots. A private repository is also exempt. Recheck both assumptions when corrected or visibility changes. Where uncertain, label the guidance. Never publish private evidence with a project change.

Secret Storage is outside this release. Do not collect credential values in chat, proposals, diffs, history, recaps or notes. A value of the daemon's own environment counts as a credential only when its name says what it is, it looks drawn at random or it is an address with a password; an ordinary setting such as a host name does not. Existing account connection and sign-in flows retain their own consent.

## 4. Maintaining the setup

- When the user repeatedly asks to ignore a preference, or dislikes an outcome caused by applying it, propose deleting the memory if the desired behaviour is now the default. Otherwise propose replacing it. Preserve unrelated exceptions.
- Reassess old skills against current abilities. Retire instructions for now-basic work such as ordinary worktree use. Strip generic steps from mixed skills while retaining unusual steps and personal preferences. Age or one quiet session alone is insufficient evidence.
- Review rules rarely used in the session for progressive disclosure. Preserve infrequent but essential protections. For a move, show source removal and destination creation together and avoid losing the original on partial failure.
- Propose supported notifications the user wished had reached the Clot. After repeated feedback that a notification is unnecessary, propose removing the relevant subscription. Preserve unrelated recipients and account connections. A webhook recipe can be removed but not rewritten from chat, and a recipe shadowed by another of the same name cannot be changed there. A polled subscription's interval can change only where the service reports it back.
- Consolidate duplicates, remove stale information and completed queue entries, keep indexes accurate and check links. Retain durable exceptions and outstanding work. Keep implementation history in its normal records.
- Remove redundant shouting, stacked emphasis and unnecessary mandatory language. Keep emphasis only where it makes a meaningful difference.
- Judge restrictions using Clots' four axes. Is it free to undo, visible only to the user, under $5 and free of commitments? For an unnecessary restriction on reversible work propose removing it outright, without replacement wording. For consequential actions prefer an enforceable ask rule, especially for “without asking”. Reserve deny for explicit prohibition or exceptionally emphatic intent. Show actual enforcement coverage and gaps. Preserve existing protections until the approved replacement is effective. Only a rule on a Clot's own daemon tool closes every way to do a thing. Connected-service, MCP and website rules leave other ways open, so the written guidance stays beside them and the card says why.

## 5. Extending shipped skills

Keep shipped files updateable. Load extensions only when their parent skill is used. From highest to lowest precedence, enforce permissions and security boundaries, then per-Clot extensions, instance-wide extensions and shipped guidance.

Allow both additions and overrides, including workflows, scripts, examples and references. For example, browser-use could gain supplier-specific navigation and Clapboards could gain a preferred design process. Resolve references within their owning layer. Loading instructions does not execute scripts or authorise their effects. The loaded skill labels each added section with its layer and says which wins where they disagree.

Keep extensions across updates. Flag missing parents, obsolete overrides, duplicate guidance and newly conflicting instructions for the next audit. Preserve orphaned content for review. Never load it under an unrelated skill.

## 6. Proposals and consent

Use the existing chat ask surface, with durable outcomes independent of the originating session. One card represents one independently meaningful improvement. Include the reason, destination, proposed wording or diff, recommended scope and consequences. Show coupled changes such as index maintenance together. Allow conversational revision and invalidate superseded approvals.

> **Remember your GitHub preference**
>
> You've corrected me twice about using the GitHub integration. I'd like to remember this preference.
>
> Use the authenticated `gh` CLI for GitHub operations.
>
> **Recommended scope** · All Clots
>
> This preference appears independent of the project.
>
> **Deny** · **Only this Clot** · **All Clots**

Render natural-language content as ordinary body text, including proposed memories and rules. Reserve monospace for actual commands, code, paths and technical identifiers. Keep prose in diffs readable as prose. Make every option accessible on mobile and desktop without relying on colour or a preselected approval.

Offer Deny, Only this Clot and All Clots for scopeable resources. The Clot recommends and the owner decides. For shared content, a local action must be a genuine local override or exclusion. Never silently mutate the shared original. A shared change that would replace the proposing Clot's own version says so on the card, is stale when that version changed, and gives it back on undo. Show only supported scopes for integrations. Project cards offer Deny and Apply to this project. Show the actual effect of each choice before approval.

A project card says when and how it publishes in a line each; after the first approved project change, how sits behind an info button. A rule that asks or denies is part of the choice's own sentence, a move is shown once, and Discuss shares Confirm's line. An answered card is one line naming the change and where it stands, and the chat repeats it only when the owner has something to look at.

Deny and each scope are rows of one questionnaire, and a separate Confirm, off until a row is picked and set apart at the far right, carries out the pick, a refusal too. What a row does (its effect, its file and, when it differs, its wording) is in the row, never in a line that appears, so picking changes nothing in the card's size. A card has no deadline. The recommended row is the emphasised one (a tint and "Recommended" in the primary ink), picked or not, and nothing is picked for the owner. Show the recommendation only while the recommended scope is on offer. Set bold and code spans in a card's wording as such and read no other Markdown. The line an answered card folds into names what was decided about.

A card shows each distinct write once, with the choices that make it, and its text is drawn as written (no ligature may turn `(1)` into another glyph). Path limits show on both sides. A shared change that lifts a Clot's exclusion says that Clot reads it again. Where a move is partly made and its source was edited afterwards, the new card says the destination lacks the newer words and that confirming drops them. On a partly made change Deny says that nothing more is saved and what is already written stays. A choice's name for the files it changes ("Home's own skill", "Skill for every Clot") is said once, in its row, and a file lists it only where it differs. Code spans in a diff take the tint of their line.

### Enforcement and recovery

Sessions read memory and cannot write it. Each Clot's memory is a root-owned volume of its own, and only the daemon writes it. Text found there that was never in force is set aside and reported in that chat, never spread. A turn started by an outsider's text cannot propose, revise or undo, and only a chat turn can explain a denial, stop suggestions or resume them.

The daemon mediates audit effects. Permit reading and ordinary non-mutating commands under existing permissions. Prevent unapproved writes, edits, removals and external effects across shell, tools, delegated work and indirect paths. Command-name matching alone is insufficient. Use confined inspection and typed change requests where effects cannot otherwise be guaranteed. Audit bookkeeping and rendering cards are daemon duties.

Bind the owner's decision to the reviewed operation, scope, target, base revision and proposed content. A card grants no general tool permissions. Recheck permissions and current state before applying. If another actor already produced the same result, reconcile without repeating it. If substance changed, show a replacement for approval. Make failures visible and recover partial changes without overwriting intervening work. A partly made change keeps its finished steps through later revisions, so undo takes back the whole, and it cannot be rewritten by revision. While the configuration file on disk differs from the one in force, every save is refused, Settings included.

Keep durable records of evidence summaries, originating session, proposal revisions, choices, timestamps, applied revisions, failures and publication outcomes. Distinguish approval from successful application. Deduplicate concurrent equivalent proposals. Recover interrupted operations by checking actual effects before retrying.

A simple denial suppresses equivalent suggestions until meaningful new evidence appears. Use explanations to refine future suggestions. Honour “stop suggesting this” until rescinded. Repeating the correction that led to it does not rescind it; only a later word of the owner does. Consider undo history to avoid oscillation. An undo the owner asked for is the owner's own request: it does not count against the Clot's proposal limits, the Clot cannot revise it, and one the owner turned down is not proposed again until they ask again. Answer history questions in chat and offer checked reversal where feasible. Reversal is itself a reviewed change. Preserve existing memory commands. No dedicated Settings page in v1.

## 7. Sharing results

After a successful instance-wide change, durably queue a concise note for each other Clot. Include what changed, why it matters and where to find it. A note about guidance states what that recipient's rules hold now, its own version if it has one. Omit private evidence and secrets. Tell the originating session directly.

Bundle notes with the next message, reply, handover, event or digest, without creating a turn. A worker's report and a timed-out choice carry none, and a rewind gives again what the removed turns were told. Coalesce repeated updates to the same target and preserve distinct changes. Preserve delivery through retries, restarts and session replacement, including no-summary closes. A recap alone must not consume these notes. Let already-running sessions learn about startup guidance changes without requiring a restart. Distinguish guidance from permissions enforced live by the daemon.

Delivery is at least once for each outstanding notice after coalescing. Include a stable ID per recipient and revision. If the daemon crashes after the session receives a notice but before acknowledgement is durable, replay it with the same ID. Treat a repeated ID as the same update. A replay must never reapply the change or request another approval.

## 8. Project publication

Approval includes the displayed publication route, subject to existing repository policies and permission gates. Show the fallback route and timing before approval. Reconfirm materially different changes or routes.

Clots opens the housekeeping pull request itself. GitHub cannot pin a new pull request to a commit, so the card says before approval that someone could change the branch just before it opens. Check the pull request and its branch after opening and at every later look. A housekeeping branch holding anything but the daemon's commits, or a clean merge of its target, is left as it is and the change is shown again. New text with invisible characters is refused, and those already in a file are drawn by their number.

- Include directly related improvements in the current PR as a separate commit. Keep unrelated work out of its squash merge.
- Batch compatible approved improvements across Clots and sessions by repository and target branch. Reuse a suitable open housekeeping PR.
- If unrelated work is active, defer new housekeeping publication until it finishes or 12 hours after the first deferred approval, whichever comes first. Later approvals and restarts do not reset the deadline.
- When clear, follow the project's normal small-change convention, including direct publication only where permitted and undisruptive. Otherwise open a housekeeping PR from the latest target. At the deadline proceed independently via PR even if unrelated work continues.
- Store deferred proposals outside active working trees. Recheck the target, active PRs and approved diff before publishing. Isolate changes and avoid switching, rebasing or disturbing another worker's checkout. Report conflicts and blocked checks. Track publication separately from merge and availability.
- A failed read of GitHub shows on the change at once and reaches the chat if it fails again. A request GitHub turned down is not repeated until the owner says to try again.
- A restore from a backup holds unfinished changes back and voids earlier permission grants. A commit already on GitHub goes on to its pull request unless a permission rule asks, in which case the owner changes the rule or opens it.

## 9. Delivery and acceptance

Deliver in stages through the same proposal mechanism.

1. **Memory proposals in ordinary chat.** Prove individual review, local and global scope, history, guarded application and queued peer notes end to end.
2. **Session audit.** Add confined inspection, same-session handoff, the decision window, recap coordination and incremental weekly review. Enable only supported proposal types.
3. **Setup maintenance.** Extend review and application to rules, skills, shipped skill extensions, integrations and cross-format moves.
4. **Project housekeeping.** Add contributor resources, isolated publication, batching and reconciliation.

For each stage, reuse existing components and shared contracts. Synchronise affected README guidance, configuration examples, contributor references, project maps, retained UI designs and tests. Check linked guidance and applicable project memory. Keep unrelated material untouched.

Verify the following with controlled clocks, restart tests, daemon integration tests and desktop and mobile chat flows.

- Two corrections produce one justified card. Denial, feedback, permanent suppression, undo and new evidence yield distinct outcomes. Prose uses body typography. A local decision leaves peers unchanged.
- Each peer receives outstanding updates on its next eligible input. Verify concurrent updates, a failed turn, a no-summary close and a crash between receipt and acknowledgement. Only unacknowledged notices can replay. No idle peer wakes.
- Exercise every handoff cause, simultaneous usage and context thresholds, zero proposals, early completion, the five-minute boundary, late decisions, interrupted audits, recap failure and low remaining context.
- Verify seven-day scheduling, interrupted inventory scans and concurrent shared reviews. A usage skip consumes no review progress.
- Demonstrate ordinary inspection and denied unauthorised effects through each execution path. Test stale drafts, duplicate clicks, conflicting revisions, partial failures and recovery without duplicate writes.
- Exercise every destination, public visibility changes, preservation of personal exceptions, enforcement precedence, shipped skill updates and unavailable integrations.
- Verify related PR commits, cross-Clot batches, early PR closure, the 12-hour deadline, changed targets and failed publication. Confirm active worktrees and unrelated branches remain untouched.
