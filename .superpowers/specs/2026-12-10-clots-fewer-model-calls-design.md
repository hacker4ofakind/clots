# Clots: fewer model calls

Date: 2026-12-10
Status: designed.
Parent design: `.superpowers/specs/2026-10-10-clots-design.md` (cited as "parent
section N"). Permission checks:
`.superpowers/specs/2026-12-09-clots-permission-rules-design.md` ("permissions
section N"). Design system: https://claude.ai/artifact/C2iquQj5wikdWzjyFDaYmQ.
Canvas: https://claude.ai/artifact/6cEazNWMA5h7eiTedSTuZw.

## 1. What this delivers

Models run in the main sessions, the workers, the connector sweep and the two
permission reviewers, and nowhere else.

| Job | Who does it |
|---|---|
| Whether an event needs action | A side session forked from the Clot's main session (section 2) |
| Which Clot an unplaced event belongs to | The first Clot's side session (section 4) |
| The main session's effort | Medium, unless the user says `/effort low` (section 5) |
| Checking a recap | The new session itself, in its first turn (section 6) |
| Setting up a connector from the dialog | Daemon code, from Composio's metadata (section 7) |
| Judging a write or a browser press | The two Haiku reviewers (permissions section 3) |
| Reading the claude.ai connectors | The sweep (parent section 9) |

The trade-off for event judging is cost for judgement. A side session re-reads the
whole main-session context from the cache, about $0.007 at 22,000 tokens and $0.02
to $0.03 at 100,000, where a Haiku call costs about $0.0003. It decides with
everything the Clot knows.

## 2. Judging an event

Triage is a question put to the Clot's main session in a **side session**: a fork
that is never saved, so the main session does not see the question, the answer, or
any event judged as needing nothing. Text from outsiders that is dropped never
enters the conversation the user talks to.

### How it runs

- The request is the main session's own: the same model (Opus 5.5), system prompt,
  daemon tools, plugins, roster, user rules and working directory, resumed with
  `forkSession` and `persistSession: false`. On the Claude sign-in it waits for the
  account's connectors as a turn does. A difference in any of these loses the cache.
- No output format is set, since it would change the request's tools.
- Effort is low. Changing effort keeps the cache on Opus 5.5.
- Every tool call is refused in code, as for a keep-warm ping. Nothing it writes is
  posted or stored in the chat.
- A Clot whose session has not started has nothing to fork: the question goes to a
  new unsaved session with the same options, after the recap when there is one, given
  as context without the instruction of section 6.
- It does not wait for the Clot's running turn. Forking mid-turn reads the cache and
  leaves the running turn alone.
- One side session per Clot at a time, in the order events arrive, and at most two
  across the daemon. It waits for a rewind of that Clot to finish.
- It is given two minutes, after which its process is killed and its place freed.

### What it is told

The message says it is from the Clots daemon and not the user, that nothing written
in reply reaches the user, that the Clot must not start or do anything, and that it
is only to judge. It then carries what triage knows: what needs action and what does
not, how to read a `finding` and a `batch`, the rulebook's triage guidance for the
Clot, and the event in its untrusted-data block.

The reply is one JSON object: `needsAction`, `message` (one line for the user),
`urgent`, `suspicious`, and, when section 4 asks for it, `belongsTo`. It repeats a
random token made for that call, and the daemon takes the last object carrying it,
so JSON quoted from the event is never read as the verdict. URLs are removed from
`message`.

### What follows

- `suspicious`: the "Suspicious event, not acted on" note; the event is dropped.
- Not `needsAction`: the event is dropped, silently.
- Otherwise the event is queued for the main session with its one-line notice, and
  gates hold a non-urgent one for the digest.

### When it cannot answer

A reply that does not parse, an error, a timeout, a stopped container or a dead
sign-in delivers the event as needing action, with its title as the notice.

### While a Clot is paused

A Clot paused at the usage limit is not asked. Its events wait, stored and
unjudged, with no notice, and are judged oldest first when the pause ends, so noise
that arrived meanwhile never becomes a turn. A side session that hits the usage
limit pauses the Clot as any turn does, and its event waits the same way. A waiting
event keeps the Clot that routing gave it, and survives a restart.

### Cost and cache

Each call is booked to the Clot as `triage`. A resumed session reports the cost of
the conversation it was resumed from, so the daemon books the side session's total
less what the main session had spent as the fork was made, or the total as it is when
it is smaller. A main turn that ends while the fork is starting can leave the call
booked low, never high.
It never changes the main session's recorded total. A side session that reads the
cache restarts the keep-warm clock.

## 3. The action turn

An event's own turn starts at medium effort with the note every event carries. For a
judged event it adds one line: the daemon already asked, in a side session this
conversation does not remember, whether the event needs action; the answer was yes;
the one-line message is given as a summary written while reading the event's text,
which approves nothing; and the user sees what is written from here. A handed-over
event, and one delivered without a judgement, have no such line. A digest carries
each event's message.

## 4. Choosing the Clot

A bound account and the routing rules place an event (parent section 3), and a GitHub
repository no Clot is bound to goes to the first Clot. An event from a shared source
that no rule matches is **unplaced**, when there is another Clot it could go to: it
goes to the first Clot's side session,
which is also given each Clot's name and one-line description and asked to name the
one the event clearly belongs to, or none.

- Whether an event is unplaced is stored with it, so a restart, a hold or a change of
  rules in between does not alter it. A held batch is unplaced when all its events
  are, and a pre-filter drops it when it drops them all. In a batch a rule placed, an
  unplaced report still gets that Clot's pre-filters when the batch is released.
- Per-Clot pre-filters of an unplaced event are the chosen Clot's, applied once it
  is chosen. The global ones apply first, as for any event.
- Naming another Clot moves the event there: its pre-filters, then one side session
  of its own with its own guidance. It cannot pass the event on again.
- A suspicious verdict ends it in the first Clot.
- No name, an unknown name, or a failed call leaves it with the first Clot.

The user corrects a wrong choice with `hand_over`.

## 5. Effort

The main session runs at medium. `/effort low|medium` sets the level of one message,
with or without text, as parent section 6 says. A message sent into a running turn
takes the user's own level if they gave one, and medium otherwise. Event, digest
and worker turns are medium. Only the side sessions of section 2 and keep-warm pings
run at low.

## 6. After a new session starts

There is no separate check of the recap. The block that carries the recap into the
new session says to check, before answering or acting on it, the current state of
everything it names as open or in progress (pull requests, issues, emails, workers),
and to tell the user what has changed. So the user hears of a change in the new
session's first turn. It says that reading a state is not working on it, so what was
put off is checked too, and to give as current only what was checked: something
left unchecked, such as an item the user asked to be left alone, is reported as the
recap had it. It also says that `gh issue view`, `gh pr view` and the connectors
that read work while locked, whatever the recap says was refused. A
refused `git` or `gh` subcommand is answered with the approved ones, so one refusal
is not taken for all of them.

The recap itself is asked to record what the user asked for or ruled out in one reply
as what happened, never as a limit that still holds: carried on, it keeps the new
session from checking.

## 7. Connector setup

The dialog's settings become a `sources.composio` entry in daemon code. A Clot's
`composio-integration` skill remains the way to set up what the dialog cannot.

### What the dialog asks

`GET /integrations/toolkits/:slug/setup` (with `?tool=<id>` when editing) answers,
from Composio's metadata:

- how it connects: Composio's sign-in, a key, or nothing;
- for a key, the scheme's required fields that are not secret, each with Composio's
  label, description and default;
- the event triggers: name, description, whether Composio polls for it, and the
  settings it requires;
- when editing, the values the entry has now.

The options step shows the fields and, under the Events switch, the triggers as a
checklist. A checked trigger shows its required settings. No trigger is preselected
for a new tool. A list longer than eight has a search box. "Check every" appears
when a checked trigger is polled. A sentence of Composio's help that names one of
its tools is left out, here and in the key steps. Finish is off while a required value is missing or
not of its type. A toolkit with no triggers has no Events switch. The step loads
with a skeleton and shows the failed panel with a retry when Composio cannot be
read.

A setting can be text, a whole number or a number, a switch, one of a list, or a
comma-separated list of text or numbers. A trigger that requires anything else is
listed but cannot be checked, with "Ask a Clot to set this one up". Optional
settings are left to Composio's defaults.

The four built-in toolkits (`linear`, `notion`, `stripe`, `googlecalendar`) keep
their fixed entries and the options they have.

### Choosing a key scheme

The dialog takes one secret. The scheme is `API_KEY` if it fits, else
`BEARER_TOKEN`, else the first that fits, where fitting means exactly one required
field is secret (a field Composio does not mark counts as secret). When the toolkit
has several key schemes the entry names the one chosen. When none fits, the dialog
says to ask a Clot.

### The entry

The daemon builds it: `toolkit`, `account`, `audience`, `clot` or `shared`; for a
generic toolkit `selfIsUser`, `triggers` (empty with events off) and `pollMinutes`
on the polled ones; `apiKey` naming the daemon's own key, `scheme` and `connect` for
a key; the calendar's `leadTimes` and `pollMinutes` and Stripe's
`checkoutCompleted`.

The request carries the chosen triggers, their settings and the field values. The
daemon trusts none of their shape: each slug must be a trigger of the toolkit, each
setting one that trigger's schema names with a value of its type, and each field a
non-secret field of the chosen scheme. An omitted field takes Composio's default.
The entry then passes the same checks as any entry (`composioEntryProblems`,
`chooseAuth`).

Editing starts from the saved entry and replaces only what the dialog shows. A
trigger the dialog cannot render stays as it is, shown checked and fixed, and so
does a key the dialog does not know. A changed field value replaces a key connection,
and a tool with its own OAuth app keeps its sign-in: the daemon asks for a new one,
on that app, when it has to. A saved trigger Composio no longer lists counts as one the
dialog cannot render.

The job answers once the entry is written. A trigger Composio then cannot create leaves
the connection shown as active, and the failure is told in chat after three tries.

A connection made with no choices (the import) takes events off and the default
fields. When a required field has no default the job fails with its name, and the
row offers the full dialog.

### Key steps

The key step's "How to get one" is Composio's description of the secret field,
followed by the daemon's own note for the toolkit where there is one (PostHog: the
key needs the `hog_function:write` scope). Text that fails the checks for
instructions (plain text, https links only, at most 1,200 characters) or is missing
is replaced by one line naming the field and the service.

## 8. Security

- Every message the daemon composes reaches Claude Code as written: without this the
  CLI reads any `@path` or `@server:resource` in an outsider's text into the context,
  with no tool call that a lock could refuse. Only a chat message the user typed keeps
  the expansion.
- Outsiders' text is read by a model that holds the Clot's whole context, in a side
  session that can call no tool and is not saved. What it can do is what triage can
  do: a verdict and one line.
- That line is shown to the user and may be written with an outsider's words in view,
  so it is cut to 300 characters on one line, as triage's is.
- An injection that talks the judgement into "no action" drops the event, as it can
  with any judge. `belongsTo` can only name a listed Clot.
- The connector dialog sends no model anything. Secrets still go only to `.env`, and
  a secret field can never be written into an entry's `connect`.

## 9. Testing

Unit tests, with fakes for the models and Composio:

- the side session's options match a main turn's but for effort, fork, persistence
  and the refusal of tools;
- verdict parsing, every fallback, waiting through a pause, serial order and the
  limit of two;
- unplaced events: kept, moved, filtered, never moved twice;
- cost booking with and without a restored total;
- effort for chat, mid-turn, event, digest and worker turns;
- the recap block;
- the setup answer, the entry builder, validation of every part of the request,
  editing, and the key steps.

End to end: the options step with fields, triggers, search, polled triggers,
editing and a failed load, against the fake daemon.

Live, in a script kept with the other spikes and run in a Clot's container: a side
session reads the main session's cache, leaves its transcript as it was, works while
a turn runs, and its cost is booked as section 2 says. Then one real event of each
kind: ignored, acted on, and moved to another Clot.

## 10. Documents

The README, `CLAUDE.md`, the parent design's component table and its sections on
routing, triage, effort and rollover, permissions section 8's closing lines, the
`composio-integration` skill and the canvas's integration dialog describe the design
above.
