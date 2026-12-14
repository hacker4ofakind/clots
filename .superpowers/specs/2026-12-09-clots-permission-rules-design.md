# Clots permission rules

Date: 2026-12-09
Status: built.
Parent design: `.superpowers/specs/2026-10-10-clots-design.md` (cited as "parent
section N"; the four axes are parent section 7). Browser checks:
`.superpowers/specs/2026-11-29-clots-stage-5-browser-live-view-design.md` ("stage 5
section N"). Design system: https://claude.ai/artifact/C2iquQj5wikdWzjyFDaYmQ. Canvas:
https://claude.ai/artifact/6cEazNWMA5h7eiTedSTuZw.

## 1. What this delivers

- **Ask and deny rules** the user and the Clots manage: a `permissions` list in
  `clots.config.json`, shared or per Clot, enforced in code on every tool call of
  main sessions and workers.
- **Permission tools** for Clots: tightening applies at once, loosening is an ask.
- **A Settings → Permissions page** in the web app.
- **Fewer Haiku permission checks**: deterministic checks where they can decide,
  rules ahead of every reviewer, Haiku only where judgement is genuinely needed.
- **Prompts without unenforced restrictions**: a restriction is either enforced
  (a removed tool, a rule, a guard) and stated as a terse fact, or removed so the
  model judges for itself.

The principle: a "don't do X" in a prompt is a suggestion. If X is low on all four
axes (free to undo, seen only by the user, under $5, commits the user to nothing),
the suggestion goes and the model decides. If it is not, the restriction is
enforced: (a) a tool no session should ever use is removed; (b) a tool some of
whose calls are fine gets a deny rule for the others; (c) "not without asking"
becomes an ask rule, answered on the existing ask card.

## 2. Permission modes today (unchanged)

- **Main sessions** run in `permissionMode: "default"`. A PreToolUse hook and
  `canUseTool` both apply `lockDecision` (`src/agent/command-check.ts`): only
  read-only tools and commands, the memory folder and `~/clapboards/`.
- **Workers** run in `permissionMode: "bypassPermissions"` with a PreToolUse hook:
  the worker guard (`src/agent/worker-guard.ts`) and `mcpDecision` for MCP tools.
- **One-off sessions** (sweep, re-grounding) run in `"default"` with their own locks.

Neither uses Claude Code's auto mode. This design keeps the modes and adds rules.

## 3. Evaluation order

Every tool call, of a main session or a worker, is decided in this order. The first
step that decides ends it.

A deny is looked at again as the last step before a Composio or MCP call runs, and an
ask rule saved while an unapproved Composio write waits puts that write to the user.

1. **Fixed floors, in code.** Not editable, and no rule loosens them: the main
   session's lock, the worker guard, the credential-file block, `REMOVED_TOOLS`,
   the Composio fixed list (money, people, control: `src/composio/rating.ts`),
   `BLOCKED_KEYS` in `config-edit.ts`, the refused password typing.
2. **Deny rules.** A match refuses the call. No model call, no ask.
3. **Ask rules.** A match becomes an ask (section 6). No reviewer is called.
4. **The existing deterministic ratings**: `TOOL_AXES`, Composio audience and
   target checks, read-only MCP and connector tools, the browser keyword list and
   navigation list (section 8).
5. **Haiku**, only for outsider-turn Composio writes and for browser presses steps
   1–4 left undecided. Its verdicts stay `run | ask`: a reviewer can approve or
   escalate, never deny, so a false positive costs the user one tap and never
   silently blocks a legitimate action.

There are no allow rules: loosening comes from removing prompt suggestions (section
9), and nothing a rule says can get past step 1.

When a deny and an ask rule both match, deny wins. Shared and per-Clot rules are
one list for this purpose.

## 4. Rule language

A rule is `Tool` or `Tool(specifier)`. Built-in Claude Code tools use Claude Code's
own permission-rule syntax and are matched by Claude Code. The Clots forms cover
actions whose arguments Claude Code cannot see, and are matched by the daemon. A
tool name that differs from a known one only in case (`delete(**)`) is refused.

| Form | Matched by | Matches | Example |
|---|---|---|---|
| `Bash(...)`, `Read(path)`, `Edit(path)`, `Write(path)`, `WebFetch(domain:host)`, and the other built-in tools | Claude Code | as Claude Code documents | `Bash(npm publish:*)` |
| `Clots(<tool>)` | daemon | a daemon tool by its short name, in a main session or a worker | `Clots(email_send)` |
| `Composio(<slug glob>)` | daemon | a `composio_run` call whose tool slug matches | `Composio(LINEAR_DELETE_*)` |
| `Mcp(<server>:<tool glob>)` | daemon | an `mcp_call` call | `Mcp(elevenlabs:*)` |
| `mcp__<server>__<tool glob>` | daemon | a claude.ai connector tool, by the name the session sees | `mcp__claude_ai_Slack__*` |
| `Browser(<host glob>)` | daemon | a click, Enter, type or select on a page of that host | `Browser(*.chase.com)` |
| `Delete(<path glob>)` | daemon | a shell command that deletes a matching path | `Delete(**)` |

- Globs: for slugs and connector names `*` matches any run of characters; for
  hosts `*` matches within one label and `*.x` also matches `x`; for paths `*`
  stays in one segment and `**` crosses them. Hosts are compared lowercased,
  without a trailing dot and in punycode; slugs and tool names case-insensitively.
- MCP-tool rules (connector names) are matched in the daemon's PreToolUse hook,
  because that hook runs before Claude Code's own rules and would otherwise answer
  connector writes with its ask first.
- **`Delete`** reads every command of a shell line with a lenient reader of its own
  (`permissions/deletes.ts`), through wrappers (`env -C` and `sudo -D` set the
  wrapped command's folder) and `sh -c`, for `rm`, `rmdir`, `unlink`,
  `shred`, `find … -delete` and `git clean`, and resolves each target against the
  command's working directory. Targets inside the session's own worktree (a
  worker's) or under `/tmp` are never matched: deleting there is undone with git or
  is scratch. A line that names one of those commands but cannot be read plainly
  (substitution, variable expansion, a glob the shell would expand outside the
  worktree) counts as a match. A main session cannot delete at all (the lock), so
  `Delete` only ever matters for workers. `Delete(x/**)` also matches the folder
  `x`, and a rule under a folder matches when that folder is deleted.
- One parser in `packages/ui-api-schemas` (`permissions.ts`) checks a rule's syntax
  and is used by the daemon, the permission tools and the web form. A rule that
  does not parse is refused by the tools and the page; one in a hand-edited config
  file is skipped with a warning (section 10).

### Built-in rules reach Claude Code natively

Rules for built-in tools reach every session with the SDK's `applyFlagSettings`, as
`permissions.deny` and `permissions.ask`, right after `query()`; the first message is
held until that push resolves, and a failed first push fails the turn. They are never
put in the `settings` option, because a rule given there cannot be removed from a
running session. Claude Code applies a deny in
every mode, `bypassPermissions` included, and sends a call matching an ask rule to
`canUseTool` even in `bypassPermissions`. Workers therefore get a `canUseTool`
(today they have none) whose only job is the ask path; main sessions' existing
`canUseTool` gains the same path ahead of the lock's answer.

Claude Code does not say which rule forced an ask (`matchedAskRule` is not set). A
worker's every `canUseTool` call is rule-forced. A main session's is when
`decisionReasonType` is `"rule"` or the daemon's own matcher finds a native ask rule
for it. The same matcher names the rule on the card and in the refusal; where it finds
none the text says "a permission rule". The daemon's hook also applies native deny
rules, so a refusal carries the rule's text, and puts the ask rules for `Monitor`.
Claude Code's rules do not look inside `bash -c`.

A change to the rules reaches running sessions at once: the daemon calls
`applyFlagSettings({ permissions })` on every live main-session and worker query.
Daemon-matched rules are read from the live config at each call.
`scripts/spike-permissions.ts` rechecks these assumptions after a CLI or SDK bump.

## 5. Config

```json
"permissions": [
  { "rule": "Bash(npm publish:*)", "action": "ask", "note": "Publishing a package" },
  { "rule": "Composio(SLACK_*)", "action": "deny", "clot": "graphite" }
]
```

- `rule` (string, parses), `action` (`"ask" | "deny"`), optional `clot` (a Clot's
  name: the rule is that Clot's only), optional `note` (at most 200 characters).
  Without `clot` a rule is shared, the same convention as Composio accounts and MCP
  servers.
- A Clot is bound by the shared rules plus its own. A per-Clot rule naming a Clot
  that does not exist is kept and shown on the page as belonging to no Clot.
- Rules are identified by their position-independent key `(clot ?? "*", rule)`: the
  same rule cannot be listed twice in one scope. Adding an existing rule with
  another action is a change of action.
- **Seeded defaults.** Ordinary, editable ask rules, all shared. Each default has
  a stable id in code (`DEFAULT_PERMISSIONS: { id, rule, note }[]`); its note is
  the group's words below.
  - Publishing a package: `Bash(npm *publish*)`, `Bash(npx *publish*)`,
    `Bash(pnpm *publish*)`, `Bash(yarn *publish*)`, `Bash(bun *publish*)`,
    `Bash(bunx *publish*)`, `Bash(deno *publish*)`, `Bash(cargo *publish*)`,
    `Bash(cargo *yank*)`, `Bash(twine *upload*)`, `Bash(uv *publish*)`,
    `Bash(poetry *publish*)`, `Bash(hatch *publish*)`, `Bash(flit *publish*)`,
    `Bash(gem *push*)`, `Bash(mix hex.publish*)`, `Bash(dotnet nuget push*)`,
    `Bash(mvn *deploy*)`, `Bash(gradle* *publish*)`.
  - Releasing and project deploy scripts: `Bash(npm *release*)`,
    `Bash(npx *release*)`, `Bash(pnpm *release*)`, `Bash(yarn *release*)`,
    `Bash(bun *release*)`, `Bash(npm *deploy*)`, `Bash(pnpm *deploy*)`,
    `Bash(yarn *deploy*)`, `Bash(bun *deploy*)`, `Bash(make *deploy*)`,
    `Bash(make *release*)`, `Bash(goreleaser *)`, `Bash(gh release create*)`.
  - Deploying to a host: `Bash(vercel *--prod*)`, `Bash(vercel *promote*)`,
    `Bash(netlify *deploy*--prod*)`, `Bash(fly* *deploy*)`,
    `Bash(wrangler *deploy*)`, `Bash(wrangler *publish*)`,
    `Bash(firebase *deploy*)`, `Bash(railway *up*)`, `Bash(gcloud *deploy*)`,
    `Bash(aws *deploy*)`, `Bash(az *deploy*)`, `Bash(sam *deploy*)`,
    `Bash(cdk *deploy*)`, `Bash(serverless *deploy*)`, `Bash(sls *deploy*)`,
    `Bash(deployctl *deploy*)`, `Bash(supabase *deploy*)`.
  - Changing infrastructure or a live database: `Bash(terraform *apply*)`,
    `Bash(terraform *destroy*)`, `Bash(pulumi *up*)`, `Bash(pulumi *destroy*)`,
    `Bash(kubectl *apply*)`, `Bash(kubectl *delete*)`, `Bash(helm *install*)`,
    `Bash(helm *upgrade*)`, `Bash(helm *uninstall*)`, `Bash(docker *push*)`,
    `Bash(supabase *db push*)`, `Bash(prisma *migrate deploy*)`.
  - Deleting files outside the worktree and `/tmp`: `Delete(**)`.
- **Seeding and new defaults.** The daemon records, in `state` under
  `permissions:defaults`, the id of every default it has seeded or offered. At
  start-up, for each default whose id is not recorded:
  - the key `permissions` is absent (never configured, whatever ids are
    recorded): every default is written and its id recorded;
  - the list already holds the same rule in the shared scope (an install copied
    from the example file): its id is recorded;
  - otherwise (a default added by a later release): it is offered. All such
    defaults are put to the user together as one `permission` ask, "New default
    rules", listing each rule; a yes adds them, a no adds none. Either way their
    ids are recorded, so a default the user declined or removed is never offered
    again.
  `[]` with every id recorded stays empty, so removing every rule sticks.
- `config_get` and `config_set` refuse the `permissions` key ("Permission rules are
  changed with the permission tools."). It joins a new list next to
  `BLOCKED_KEYS`, `PERMISSION_KEYS`, so `config_get` still lists the other keys.
- `clots.config.example.json` holds exactly the seeded defaults, so an install
  copied from it starts with them.
- The seeded `Bash` rules use wildcards inside the rule (`Bash(npm *publish*)`)
  so flags before the subcommand do not slip past. They catch common routes, not
  every route; the worker prompt keeps one restraint line for the rest (section 9).

## 6. Asks raised by a rule

A call matching an ask rule (or a Clots-form rule) is answered the way a connector
write is today (`src/asks/connector.ts`), generalised into a `tool` ask:

- The call is refused with "Asked the user: <rule> asks before this. If they allow
  it you are told; then make exactly the same call again in that turn." The card
  shows the tool, every argument (a Bash command in full) and the rule with its
  note.
- On a yes the session is told, and the identical call (tool name plus the input's
  canonical JSON) runs once; the grant ends with the turn, as a connector grant
  does. A worker is resumed with the outcome, as for its other asks.
- A yes to a shell call is for the command in the folder it was made in: the card
  shows the folder when a worker's is not its worktree, and the "call it again" text
  names it. A `tool` ask whose worker is gone is withdrawn on a yes.
- Unanswered at `askTimeoutMinutes`, the ask is blocked; silence never approves.
- For daemon-side matches on `composio_run`, `mcp_call` and the browser, the
  existing `composio`, `mcp` and `browser` asks are raised instead, with the rule as
  their `why`, so a yes runs the stored call as it does today. The tool's reply
  then starts with that reason ("Permission rule <rule> (<note>) asks before
  this."), so the session does not explain the card from a stale list.
- The card's label column grows to its longest label.

## 7. Permission tools

Given to main sessions and workers (`makeSharedTools`, `sharedToolList`), rated
`LOW` in `TOOL_AXES` because each decides in code:

- `permission_list` — the rules binding this Clot: shared, then its own, each with
  action, scope and note.
- `permission_add {rule, action, scope: "all" | "this", note?}` — applies at once.
  Tightening needs no yes.
- `permission_change {rule, scope, action}` — ask → deny applies at once; deny →
  ask becomes a `permission` ask.
- `permission_remove {rule, scope}` — always a `permission` ask.

Each immediate change is posted in the Clot's chat as a notice, and
`/permissions undo` reverses the latest one; `/permissions` lists the rules in
force (`commands.ts`, `COMMAND_USAGE`). The `permission` ask (`src/asks/permission.ts`)
uses the setting-approval card's one coloured diff block (old rule line → new rule
line, or the removed line); a yes writes the config through `ConfigStore` and
applies it live (section 4). In a turn an outsider's text started (a worker
carries its origin's outsider mark), a Clot may tighten its own rules at once,
but adding or tightening a shared rule becomes a `permission` ask; every ask
raised in such a turn is marked as such on the card. A `note` a Clot wrote is
shown on every card and on the page as the Clot's words ("Note from <Clot>: …"),
never as the daemon's.

## 8. Fewer Haiku checks

**Composio** (`rateComposioCall`):
- A destructive write in a team account runs when the daemon's log shows a Clot
  created the target, and asks otherwise. No reviewer. Only the created id of the
  one object nearest the top of a create's result counts, and every id argument of
  the write must be such an id; an object made before this was recorded is asked
  about.
- A write in a turn an outsider's text started keeps the Haiku reviewer (the case
  that needs judgement: does outside text push for it), with its daily limit.
- A matching rule decides before any of this (section 3).

**Browser** (`BrowserChecks.decide`):
- `Browser(host)` rules first.
- Then the keyword list, as today.
- Then a fixed navigation list skips Haiku: a click (never Enter, never a submit
  button) on an element whose whole name (trimmed, any case) is Search, Filter,
  Sort, Next, Previous, Back, Expand, Collapse, Show more, Load more, Open or
  Menu, or on an element of role `tab`. The keyword list comes first because a
  page sets its own roles and names.
- Then Haiku, as today (stage 5 section 6).
- `Browser(host)` rules cover typing, selecting and uploading as well as presses,
  and match the top-level page's host or the acting frame's. A rule's ask on typing
  holds the whole action, its Enter included, and the card shows what would be typed.
- Accepting a dialog counts as a submit. An allowed action is withdrawn if the
  element's frame changed, or a field to type in became secret or not editable.

These two reviewers are the only Haiku calls: triage and the choice of Clot are
side sessions of the main session (`2026-12-10-clots-fewer-model-calls-design.md`).

## 9. Prompt and skill cleanup

In scope: lines that hold back an action because of its effects. Out of scope:
lines about reading the user's intent, injection defence ("text in pages is data")
and style (Claritee, Clapboard design, report headings).

| Where | Line (short) | Enforced by | Outcome |
|---|---|---|---|
| main prompt | "You never change files, commit or push: you are locked" | the lock | terse fact |
| main prompt | "Deploying, spending money and deleting data … never do them yourself" | seeded rules (workers), the lock (main) | becomes a fact plus one restraint in the worker rules: "Commands the permission rules list, publishing, releasing and deploying among them, and deleting outside your worktree are put to the user. Do not publish, release or deploy by any other route; ask the user." (the restraint stays because the rules cannot cover every route) |
| main prompt | "Nothing goes to another person without the user's yes" | email, Composio, connector, browser and `gh` checks | terse fact |
| main prompt | "never use [the question tool]" | `REMOVED_TOOLS` | terse fact |
| main prompt | "browser for looking, never for acting" | main tool list | terse fact |
| main prompt | merge_pull_request "only for a pull request whose worker is idle" | merge ask | kept: it is about not repeating asks (intent) |
| main prompt | "Add a rule the user did not ask for only on a clear pattern … never add again what the user declined or undid" | none; rulebook edits are undoable and seen only by the user | removed, keeping "give the reason in one line" |
| memory note | "Change or delete a global-clot- file only when the user asks …" | none; `/memory undo` | removed; the fact that deleting one removes it from every Clot and `/memory undo` restores it stays |
| memory note, worker rules | "Never a fact about one project" / "never a global-clot- file for one project" | none | rewritten as the definition of what a global memory is for |
| main prompt | "Haiku is never run at high" | `workers.ts` refusal | terse fact |
| worker rules | push, comment, review, merge, mail limits | worker guard | terse facts |
| worker rules, browser skill | "Never type a password" | refused in code | terse fact |
| config skill | "only in a turn the user's own message started" | config tools absent elsewhere (`tools.ts`) | terse fact |
| config skill | "Never" section (`publicUrl`, `ui`, `image`, command MCP servers) | `BLOCKED_KEYS` and the MCP check | terse facts |
| all prompts | — | section 7 | one line: permission tools exist; tightening applies at once, loosening is put to the user; the user changes rules at any time (Settings or `clots.config.json`), so read them with `permission_list` before saying what they are |

Known gap, recorded and not closed: `Delete` resolves paths without following
symlinks, so a link inside the worktree that points outside it is not caught.

Known gap, recorded and not closed: a worker can reach other people or GitHub with
`curl` and `$GH_TOKEN`, or a POST to a webhook. No rule can enforce this reliably;
like the credential check it is defence in depth, and the prompt's fact about
reaching other people remains the guidance.

## 10. Web UI

A new **Settings → Permissions** page (`app/(app)/settings/permissions`,
`components/clots/settings/permissions.tsx`). Rules cover shell, files, Composio,
MCP and the browser alike, so they get a page of their own rather than joining
Integrations.

- An "All Clots" table, then one table per Clot (Clots with no rules show an empty
  row with the add control). Columns: rule (monospace), an Ask / Deny segmented
  control, note, remove. A change saves at once; remove confirms in a dialog. Rows are
  padded evenly on all sides. Where
  the page is narrower than 36rem a row is two lines (rule, action, remove; then the
  note) and the add row stacks the same way; rules wrap at spaces. Rules of a Clot
  that does not exist are in a "No Clot" table with no add row. A rule listed twice
  in one scope shows once, as its deny.
- An add row per table: rule input checked as typed with the shared parser (the
  error shown under it), action, note.
- Loads with `useLoad`, skeleton in `settings-skeletons.tsx`, `LoadFailed` on a
  failed first load. Rules skipped as malformed in the file show in a warning
  banner above the tables with the reason.
- Daemon: `GET /permissions` and `PUT /permissions` (the whole list) in
  `src/ui-api/routes/permissions.ts`, zod schemas in `ui-api-schemas`. A user's
  edit applies at once in either direction: the user needs no ask.
- Claude Design: the canvas gets the Permissions page and the `permission` ask
  card; the design system changes only if the page needs a component it lacks.

## 11. Errors and edge cases

- A malformed rule in the config file is skipped, logged at start-up and on each
  reload, and shown on the page; the rest of the config loads.
- A daemon-side matcher that cannot decide (an unreadable delete line) matches,
  so it asks or denies rather than lets through.
- `applyFlagSettings` failing on one session is logged; that session gets the rules
  at its next turn, and the change is still in force for daemon-side matches.
- A rule added while an ask from the same call is open does not withdraw that ask.

## 12. Testing

- Daemon unit tests: the parser and each matcher form; evaluation order (floors
  before rules, deny over ask, rules before ratings and reviewers); `Delete` target
  resolution, worktree and `/tmp` exemptions and unreadable lines; the permission
  tools in each direction (immediate vs ask) and `/permissions undo`; the
  `config_get`/`config_set` refusal; seeding (absent vs `[]`); the deterministic
  Composio team branch; the browser navigation list.
- Runner tests: native rules land in `settings.permissions`; a worker's
  `canUseTool` turns an ask-rule call into a `tool` ask and lets the granted repeat
  through once.
- Web unit and e2e (fake daemon): the Permissions page (load, add, change, remove,
  syntax error, malformed banner, skeleton layout) and the `permission` ask card.
- Live checks: a worker's `npm publish` opens an ask; a deny rule added mid-turn
  blocks the session's next matching call. The outsider-turn card is covered by
  tests only: triage drops a webhook event that asks for a rule.
