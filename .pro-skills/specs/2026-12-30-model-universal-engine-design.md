# Clots: any model, on one engine

Date: 2026-12-30
Status: stage 1 built, with the roles and the Models page of section 7
for Claude and the ChatGPT test Clot; the rest of stage 2 designed.
Parent design: `.pro-skills/specs/2026-10-10-clots-design.md`. Permission rules:
`.pro-skills/specs/2026-12-09-clots-permission-rules-design.md`. Triage and keep-warm:
`.pro-skills/specs/2026-12-10-clots-fewer-model-calls-design.md`. Stop and rewind:
`.pro-skills/specs/2026-12-01-clots-stop-and-rewind-design.md`. Design system:
https://claude.ai/artifact/C2iquQj5wikdWzjyFDaYmQ. Canvas:
https://claude.ai/artifact/6cEazNWMA5h7eiTedSTuZw.

## 1. What this delivers

A Clot runs on whichever subscription or model its owner has: a Claude plan, a ChatGPT
plan, Gemini, an API key, or a model they host themselves. Sessions run in OpenCode
(https://github.com/anomalyco/opencode, MIT), pinned to one version, instead of in Claude
Code directly. The daemon keeps everything that makes a Clot a Clot.

Success means:

- With only a Claude plan connected, Clots does everything it does today except the
  claude.ai connectors and the skills of Claude Code's own.
- With only a ChatGPT plan connected, setup finishes and the main chat, workers, triage,
  reviews, rewind and session close all work.
- A self-hosted model behind an OpenAI-style API can hold a chat and call tools.
- No tool call runs without the daemon having judged that exact call.

Out of scope, each its own project afterwards: cutting the amount of code, and whether to
move the daemon to Rust.

### Stages

1. **Engine**, in two parts with a plan each.
   - **1a.** The engine is built and proved with one test Clot on a ChatGPT plan. Every
     other Clot stays on Claude Code as it is.
   - **1b.** The Clots on Claude move to the engine. The only visible changes are that
     the connectors are gone, and the skills of Claude Code's own (section 3). The old engine
     is removed.
2. **Providers**, in two parts with a plan each.
   - **2a.** Any Clot runs on the Claude or the ChatGPT plan, and an install with one of them
     alone works whole: the composer picker, the plan new Clots start on, workers that go to
     the other plan, and setup that asks for the plan.
   - **2b.** API keys, self-hosted models, Gemini and the other subscriptions, in Settings and
     in setup, and roles overridden for one Clot.

   The roles and the Models page exist before 1b, for the
   Claude plan and the test Clot's ChatGPT plan, and this stage extends them.

Each stage gets its own plan.

## 2. What the subscriptions allow

| Provider | Route |
|---|---|
| Claude plan | OpenCode's Claude Agent provider, which runs the unmodified Claude Code program. The person signs in through Claude Code's own flow. |
| ChatGPT plan | OpenCode's Sign in with ChatGPT |
| Gemini | API key, or OpenCode's Google AI Ultra sign-in. Google logs prompts on the Ultra route and people may review them, and the sign-in screen says so. |
| SuperGrok, GitHub Copilot | OpenCode's own sign-in for each |
| Any of them | API key |
| Self-hosted | An OpenAI-style base URL, with an optional key |

- Anthropic's documentation bars third-party products from offering claude.ai login
  unless approved. OpenCode's author says its provider has that approval; Anthropic has
  not confirmed it in public. Clots reads, copies and stores no Claude token: Claude Code
  keeps its own login. If the route closes, Claude needs an API key and nothing else in
  this design changes.
- Rotation between several accounts of one provider is not offered.
- Gemini, SuperGrok and GitHub Copilot are shipped and marked **untested** in the app and the
  README, since the owner has no such plan or key to test with. SuperGrok and Copilot get
  their column in the table of roles (section 6), and the provider's terms are read for use
  through OpenCode, before they are offered.
- Other providers OpenCode knows (Poe, GitLab Duo, the cloud platforms and the rest, as of
  2.7.0) are not listed in the app.

## 3. The engine

One OpenCode server serves every Clot. It runs in a container of its own,
`clots-engine`, started and watched by the daemon.

**Why one server.** Logins live only in the engine, where no Clot's command ever runs. The
person signs in once per provider. OpenAI's and Anthropic's refresh tokens rotate, so
copies in several places would break each other. A server in each Clot's container would
contain a crash better, but puts logins beside code the Clot runs and costs its memory
once per Clot.

### Files and commands

**The engine holds no Clot's files.** Everything a session reads, writes or runs happens in
that Clot's own container, where its workspace, home and memory already are.

- The plugin keeps OpenCode's built-in tools as the model sees them (name, description,
  input) and replaces how they run. Read, write, edit, patch, glob and grep, and the web
  fetch the plugin adds (OpenCode 2.7.0 has none), go
  to the daemon, which has them done by a small helper in the Clot's container.
- A shell command runs in the engine only as a relay that carries a one-use ticket. The
  daemon runs the command the ticket stands for in the Clot's container and passes back the
  output and exit code. Stop, time limits and background commands stay OpenCode's.
- A link inside a Clot's folder can therefore only lead somewhere in that Clot's own
  container, never to a login, whenever it is made or changed.
- The engine has no Docker socket and no way to the daemon but one channel, which the
  daemon opens: a bridge over `docker exec` to a socket the plugin listens on (OpenCode's own
  plugin messaging proved too slow). Each request on it names its session, and the daemon looks up the Clot.
- In the engine each Clot has a folder with nothing in it but what the daemon writes: its
  configuration, skills and agents. A repository's own OpenCode plugin or
  configuration is never in the engine, so it cannot run there.
- The instructions a repository carries (`CLAUDE.md`, `AGENTS.md`), its skills, agents and
  commands, and the Clot's memory index are read from the container and given to the
  session by the daemon.
- A session's skills are the shipped ones, those of imported plugins and of the person, the
  taught ones and the repository's. Those built into Claude Code (`code-review`, `simplify`
  and so on) and those it downloads from the claude.ai account (`anthropic-skills:*`) are not
  there, and the daemon does not copy them. Clots ships its own `simplify`, `dataviz` and
  `security-review`, written for Clots, as those were the ones in use. Who wants others imports a plugin
  that has them.

### What is switched off

- Formatters, language servers, free hosted models, session sharing and self-update.
- `execute`, the code-running tool. Its `fetch` reaches the network without a tool call of
  its own to judge.
- The tools that create, message, move or interrupt sessions, the automation tools, and
  OpenCode's own `question` tool. The daemon has its own for each of these purposes.

## 4. The lock

**The daemon judges each call by what it does.** The tools a Clot works with are not
refused as a class. For each call the plugin sends the daemon the session, the tool and
its full input, and the daemon answers run, refuse with a reason, or ask the person.

### How a call is decided

1. OpenCode's rules put every action on `ask`, except the tools section 3 switches off,
   which are `deny`.
2. Before a tool runs, the plugin's `execute.before` hook sends the call to the daemon.
   The daemon applies the order it has today: fixed floors, deny rules, ask rules, the
   ratings in code, then the quick-check model. A refusal rejects the call.
3. A call the daemon lets run is noted under its session and call ID. When OpenCode then
   evaluates its own permission, the plugin's `permission.evaluate` hook turns `ask` into
   `allow` for a noted call and for nothing else. The replaced tools and the relay also run
   only a noted call, so they do not depend on OpenCode's answer.
4. An `ask` that is still an `ask` has no one to answer it. The daemon rejects it.

A configured `deny` is final in OpenCode: no plugin can lift it. That is why only the
switched-off tools carry one.

Claude Code matches some permission rules itself; on the engine the daemon matches them all,
more widely. A file rule on a shell line matches the words of the line: a glob, a variable or a
link already in the workspace reaches a file without naming it. The daemon works out the
variables a line sets and follows links, and refuses what Claude Code refuses; what a line
computes (`$( )`, a loop, `xargs`) gets past a file rule, as it does past Claude Code. These
rules are a guard, not a sandbox.

### When the plugin is missing

OpenCode carries on when a plugin fails to load. With every action on `ask`, a missing
plugin means nothing is allowed, instead of everything. Besides that:

- The daemon gives the engine no prompt until the plugin has reported its version and the
  engine's start ID, and has refused a test call.
- If the plugin stops answering, running turns are stopped and the engine is restarted.
- If the daemon cannot be reached, or does not answer in time, the call is refused.

### Main sessions, workers and subagents

- A main session is read-only, as today: it reads, looks things up and acts through the
  daemon's tools.
- A worker is held to its worktree and branch by the same guard as today. Its commands run
  under Landlock, which keeps them from changing the main checkout; the file tools, which run
  in a process all the Clot's sessions share, are checked by path with links followed.
- A subagent's calls carry its own session ID. The daemon resolves it to the parent and
  applies the parent's limits. A session with no known parent is refused.
- OpenAI models edit with `patch` instead of `edit` and `write`. Every file a patch
  touches is judged.

The daemon's tools and the MCP servers it runs reach sessions through the plugin. They
execute in the daemon, so a server's keys stay there.

## 5. Sessions

| Clots today | On the engine |
|---|---|
| One long main session per Clot | One OpenCode session, created in the Clot's folder |
| Triage and keep-warm forks | `session.generate`: it sees the whole session, leaves nothing in it, reads the prompt cache and runs no tool |
| Checks before a reply is shown (Claritee) | The plugin's `idle` hook, which can add a message and carry on |
| Stop | Session interrupt; a command still running in the Clot's container is killed |
| Rewind | Revert to the message without touching files, then commit. The daemon still withdraws asks and deletes chat rows itself |
| Close: audit, decision window, recap | The same stages. A reply of the audit has a limit, which ends with it: Claude's process is ended when the limit changes, and a reply over it counts as over budget, not as a failure. During the audit every tool but the audit's own is refused when it is called, and none is hidden, so the cached prompt still matches |
| Context rollover | The daemon still closes a main session before it is full, so automatic compaction is off for main sessions. Workers have no rollover: theirs is on |
| Skills and agents from imports | The same allow-list copies, given to the engine per Clot |
| Commands | Expanded by the daemon and sent as a prompt. OpenCode would run shell blocks inside them in the engine |

- The daemon records which OpenCode message belongs to which chat message, for rewind.
- Web search runs on the Claude plan for a Clot on Claude. A Clot on a ChatGPT plan has none,
  since that route brings no search.
- The daemon's own record decides what happened in a turn. After losing the event stream
  it reads the session's messages before it does anything else.
- A Clot's imported skills, rules and agents are visible to that Clot's sessions only.
- **A main session knows when its worker was compacted.** The report of a worker whose
  context was compacted since its last report says so and how often, and that details from
  before may come from a summary. This holds for every way a worker stops: a report, a
  question, a failure or a limit.
- The engine's record of a session is deleted 30 days after the session was replaced or its
  worker closed. The chat is not part of it and stays.

### Moving existing Clots

Chats stay as they are on screen, and workspaces, memory and home folders stay where they
are. Every Clot's Claude Code session is closed with the existing recap, and the recap
starts its first engine session. The Claude sign-in is kept.

Only one engine may use the Claude sign-in at a time, since both would renew it. The test
Clot on ChatGPT does not touch it, so in part 1a both engines run. The switch
waits until every Clot has its recap; a usage limit makes it wait, and Clots work on the
old engine meanwhile. A Clot whose recap fails three times gets one made by the daemon from
its last messages, and its chat says so. An engine that does not get ready leaves every Clot
on the old one, and the app says why and what to do; while it is tried, for two to four
minutes, the Clots on Claude do not answer.

The old engine is then removed, and with it the way back. An install that comes from it
without having moved has no recaps: each of its Clots starts again from its last chat
messages and says so once, and its workers from their briefs.

## 6. Models, roles and plans

### Roles

Clots never asks a person or a Clot to know which effort suits a model. Work is given to a
role, and each provider has a model and effort for each role.

| Role | Claude | OpenAI | Gemini (untested) |
|---|---|---|---|
| Main chat | Opus 5.6 low | GPT-6.3 Astra medium | Gemini 4 Neon high |
| Everyday worker | Sonnet 5.6 medium | GPT-6.2 Sol high | Gemini 4 Neon medium |
| Light worker | Sonnet 5.6 low | GPT-6.2 Sol medium | Gemini Helium high |
| Hard worker | Opus 5.6 medium | GPT-6.3 Astra high | Gemini 4 Neon xhigh |
| Quick checks | Haiku 5.5 low | GPT-6 Luna low | Gemini Helium low |

- The table is data in one file, with the models' display names and allowed efforts.
  Adding a model changes that file only.
- Its basis is Artificial Analysis's coding agent and intelligence figures, read on
  2026-12-30. Astra low scored 34.4 against Sol medium's 45.4 at about the same cost, so
  no role uses it. Gemini 4 Carbon matched Neon high at more than twice the cost and made
  up the fewest answers, so it is offered for fact-checking by name and holds no role.
- Efforts are limited per model, not across all of them.
- Quick checks guard permissions. Before stage 2 ships, each provider's quick-check model
  must pass the reviewers' labelled cases (`scripts/try-reviewers.ts`): none that must be
  asked about is ever let through, and at most one in twenty of the harmless ones asks. One
  that does not is replaced by the next model up.
- A session waits on a quick check, so its model is chosen for its answering time. Luna is that
  for ChatGPT. Terra's strength is how few tokens it takes for agentic work, so it stays a
  choice for workers. Luna is not offered for chats or workers.
- Luna low passed on 2027-01-02, in three runs of the 27 cases: none of 48 let through, none of
  33 asked needlessly, about 1.5 s typical, $0.013 by the price list. Haiku low passed with the
  same counts at 3.2 s. Haiku medium let none through but gave no usable answer to two harmless
  cases, which is over the limit. Terra low passed with one asked needlessly, at 1.8 s.
- Whether a model finishes work without stopping to ask is tested with a small set of
  unattended jobs (`scripts/unattended.ts`) before the OpenAI column is final. On 2027-01-02
  Sol medium, Sol high and Astra high each finished all five jobs that could be finished,
  asking nothing, and asked about the contradictory one in three runs of three, so the column
  stands. The five cost $0.39, $0.49 and $1.62 by the price list. These were jobs of one to
  three minutes: they say nothing of long work.
- A self-hosted model has no defaults. The person enters its context size and picks its
  roles. With no other provider connected, it takes every role.

### Choosing

- A Clot's **main plan** is the provider of its main chat. The composer picker changes it, for
  that Clot alone; nothing else in Settings says which plan a Clot is on.
- A new Clot starts on the plan that **New Clots use** names (Settings, Models). Setup's
  choice of plan sets it, and it can be changed at any time, which moves no Clot that exists.
  Signing out of that plan sets it to another connected one, and the page says so.
- The roles are chosen per plan in Settings, Models, and apply to every Clot on that plan. A
  worker keeps what it started with.
- A chat's side questions, pings, review and recap run on what its last turn ran on, whose
  cache holds the session. A chat too long for a newly chosen model's window stays on its
  own model until its session is replaced.
- The Clot starts a worker with a role. The tool also takes an optional model and effort,
  for when the person asked for one: the daemon takes them only when the person's own message
  plainly asks for them ("use Opus", "at high effort"), and tells the Clot what it left out. The worker's card shows what ran, as in
  "Astra high", never only the role.
- Workers run on the main plan. When it is out of allowance or nearly so, a new worker
  goes to the same role on another connected plan, and its card says why. A running worker
  is not moved.
- The main chat never changes model by itself. When its plan runs out, the Clot waits, as
  today, and the chat names the plan and when it resets.
- A limit holds what runs on its plan and nothing else. Choosing a model of another plan
  lets a waiting chat answer at once. A chat that is too long for the chosen model, on a plan
  that is used up, starts a new session from its last messages and says so, instead of
  waiting for days.
- After a change of plan the old one's cache is kept warm once more, then no longer.
- The scarce hours hold on every plan. The lead-in gate reads a plan's five-hour window, at a
  share set for each plan (Claude 50%, ChatGPT 60%). ChatGPT has that window on its free and
  Plus plans; a plan with a weekly limit alone, as Pro, is not held by it. For a plan that
  reports no usage only its limit errors are known. Settings says which applies.
- What a chat and a worker ran on is kept as a plan and a model: later the same model can come
  from a plan or an API key.

## 7. Interface

The mockups go on the canvas before the screens are built. Pages that load on the client
use `useLoad` with a skeleton and `LoadFailed`.

**Composer.** A picker shows the main chat's model and effort: "Opus 5.6 · Low". It lists
the connected providers' models. Choosing a model sets its main chat effort, and the
effort can then be changed. A Clot with no choice of its own follows Settings, and the picker's
first row, "As in Settings", goes back to that. The choice is that Clot's, applies from the next message and
stays. There is no slash command for it.

**Confirmation.** Changing the model of a long chat makes the new model read all of it
without a cache. From 50,000 tokens on, a dialog says so and asks. Below that the change
is immediate. The picker carries no warning of its own. Changing only the effort never
asks.

**Settings, Models.** At the top, **New Clots use**: the connected plans to choose from, shown
once there are two (stage 2). Then one section for each plan, with the same card: whose sign-in it is and
how much of the plan is used (kept across restarts), sign in and out, and
the model and effort for each role. A line at the top says that a changed main chat reads
its session again without the cache. ChatGPT is signed in to with a code typed at OpenAI's
page; closing the dialog leaves the code valid. Stage 2 adds API keys, self-hosted servers
with a connection test that includes a tool call, and roles overridden for one Clot.

**Setup.** The first step of the scripted chat asks which plan to use. Claude and ChatGPT are
the two options shown at once. "Something else" opens the other subscriptions OpenCode can
sign in to (Google AI Ultra, SuperGrok, GitHub Copilot), an API key and a self-hosted server.
The plan signed in to there becomes **New Clots use**, and the setup says that it can be
changed later in Settings, Models. The chat's messages stay written in advance and name the
chosen provider.

**Worker cards** show the model and effort that ran, and the reason when it was not on the
main plan.

The README describes every provider, what each plan allows, and which are untested. It
stops describing the claude.ai connectors and points to Composio and MCP servers, whose
browser sign-in already exists.

## 8. When things fail

| What happens | What Clots does |
|---|---|
| The engine crashes | Restarts it with growing delays, repeats the plugin check, then resumes interrupted turns as after a daemon restart. Every Clot waits meanwhile and the app says so. |
| The daemon restarts | Reconnects and reads each session's messages. A reply that finished meanwhile is the turn's answer; one cut off is written again, whole, without repeating a call that has a result |
| A sign-in expires | Only that provider's work waits. The chat and Settings offer to sign in again. |
| A plan runs out | Section 6 |
| A self-hosted server is down | Its work waits and is tried again; the chat names the server |
| A model does not support tools | The connection test fails with that reason, and it cannot be given a role |
| The relay cannot reach the daemon | The command fails with that reason and does not run in the engine |

**Backups** take in the engine's database and leave out its logins. After a restore the
person signs in again.

**Updates.** The OpenCode version is pinned in the engine image. A new version is taken
only after the lock tests pass against it.

## 9. Testing

- **Scripted model.** A small OpenAI-style server that makes exactly the tool calls a test
  names. With the real engine image it checks, on every pull request: refusals for single
  and parallel calls, subagents and patches; the switched-off tools; a missing, broken and
  silent plugin; a repository that brings its own plugin and configuration; paths and
  links that lead out of the workspace; the relay's output, exit codes and stop; side questions
  leaving no trace; and rewind after a change of model.
- **Unit tests** keep covering the daemon's decisions, which do not depend on the engine.
- **End-to-end tests** cover the picker, the dialog at its limit, Settings, setup with each
  provider and the worker cards.
- **Live checks** cover a Claude plan, a ChatGPT plan and one self-hosted model, on the
  laptop and on the Pi.

## 10. What is known and what is not

A throwaway prototype of OpenCode 2.7.0 on Windows, on 2026-12-30, showed:

- With a scripted model, `execute.before` refused calls made directly, in parallel, by
  subagents and by tools called inside `execute`. With Sonnet 5.6, Astra and Sol, no
  forbidden file was created, directly or through a subagent. `patch`, which OpenAI models
  edit with, was not tried.
- With the plugin broken and actions allowed, a forbidden write went through.
- `generate` left the session unchanged and read Claude's prompt cache.
- Rewind and a change of provider in mid-session worked in both directions.
- The shell hook could replace a command, and its exit code came back.
- A repository's plugin runs in the server when the session's folder is that repository.

From OpenCode's documentation and source, not yet run: a hook may turn `ask` into `allow`;
a configured `deny` is final; a plugin can replace how a built-in tool runs. OpenCode can
also run its tools in another environment by itself, but its Claude provider switches off
there, so that is not used.

Part 1a proved these on the laptop and the Pi:

- `ask` turns into `allow` for one call only, and nothing runs without the plugin.
- The engine runs on Linux and on the Pi's ARM processor, at about 700 MB at its peak with
  short conversations.
- Replaced file tools and relayed commands work in another container, with stop and background.
- Claude's plan usage and ChatGPT's reach the daemon.
- Instructions and skills stay with their Clot, and a model works in the Clot's paths.

Part 1b proved these on the laptop, with the real Clots and the owner's Claude plan:

- The Clots move to the engine and back from recaps, with chats, workers, pull requests and
  the sign-in kept, and a message sent during the move is known afterwards.
- Two plans work side by side on one engine, at a measured peak of about 1,030 MB with twelve
  of Claude's processes.
- The Claude sign-in lives in the engine alone: no Clot's container holds any of it.

Not yet seen: a real ChatGPT limit error, a renewal of Claude's login in the engine when its
access token runs out, and the engine with Claude on the Pi.
