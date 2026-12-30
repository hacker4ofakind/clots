# Clots: any model, on one engine

Date: 2026-12-30
Status: designed.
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
  claude.ai connectors.
- With only a ChatGPT plan connected, setup finishes and the main chat, workers, triage,
  reviews, rewind and session close all work.
- A self-hosted model behind an OpenAI-style API can hold a chat and call tools.
- No tool call runs without the daemon having judged that exact call.

Out of scope, each its own project afterwards: cutting the amount of code, and whether to
move the daemon to Rust.

### Stages

1. **Engine.** Clots run on OpenCode with Claude only. No visible change except that the
   connectors are gone.
2. **Providers.** ChatGPT, API keys, self-hosted models, Gemini, roles, the composer
   picker, the Settings pages and setup for any provider.

Each stage gets its own plan.

## 2. What the subscriptions allow

| Provider | Route |
|---|---|
| Claude plan | OpenCode's Claude Agent provider, which runs the unmodified Claude Code program. The person signs in through Claude Code's own flow. |
| ChatGPT plan | OpenCode's Sign in with ChatGPT |
| Gemini | API key, or OpenCode's Google AI Ultra sign-in. Google logs prompts on the Ultra route and people may review them, and the sign-in screen says so. |
| Any of them | API key |
| Self-hosted | An OpenAI-style base URL, with an optional key |

- Anthropic's documentation bars third-party products from offering claude.ai login
  unless approved. OpenCode's author says its provider has that approval; Anthropic has
  not confirmed it in public. Clots reads, copies and stores no Claude token: Claude Code
  keeps its own login. If the route closes, Claude needs an API key and nothing else in
  this design changes.
- Rotation between several accounts of one provider is not offered.
- Gemini is shipped and marked **untested** in the app and the README, since the owner has
  no Gemini plan or key to test with.
- Other providers OpenCode knows are not listed in the app.

## 3. The engine

One OpenCode server serves every Clot. It runs in a container of its own,
`clots-engine`, started and watched by the daemon.

**Why one server.** Logins live only in the engine, where no Clot's command ever runs. The
person signs in once per provider. OpenAI's and Anthropic's refresh tokens rotate, so
copies in several places would break each other. A server in each Clot's container would
contain a crash better, but puts logins beside code the Clot runs and costs its memory
once per Clot.

### Files and commands

- The engine mounts every Clot's workspace and memory at the same path that Clot's own
  container uses for them, so a path means one thing to every tool. A path names its Clot:
  `/clots/<name>/workspace`, `/clots/<name>/memory`. Memory is mounted read-only.
- Each Clot's container mounts only its own folders.
- Read, search, edit and patch tools work on the files directly in the engine.
- **Every shell command runs in the Clot's own container**, never in the engine. The
  plugin's shell hook replaces the command with a call to a small relay, which asks the
  daemon to run the original in that container with its working directory and time limit.
  Output, exit code, stop and background commands behave as they do for a local command.
- The engine has no Docker socket. The daemon runs the commands.
- A relay request names its session. The daemon looks up which Clot the session belongs
  to and ignores any Clot the request claims.
- A path outside the session's own Clot is refused, after links are resolved.

### What is switched off

- Configuration, plugins, commands and agents found inside a repository
  (`OPENCODE_DISABLE_PROJECT_CONFIG`). By default OpenCode runs a repository's own plugin
  in the server, where the logins are. `AGENTS.md` and `CLAUDE.md` still reach the session,
  given by the daemon as instructions.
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
   `allow` for a noted call and for nothing else.
4. An `ask` that is still an `ask` has no one to answer it. The daemon rejects it.

A configured `deny` is final in OpenCode: no plugin can lift it. That is why only the
switched-off tools carry one.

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
- A worker is held to its worktree and branch by the same guard as today.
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
| Close: audit, decision window, recap | The same stages. The audit is a turn in a restricted agent with only the audit's tools |
| Context rollover | The daemon still closes a session before it is full. OpenCode's automatic compaction is off |
| Skills, commands and agents from imports | The same allow-list copies, given to the engine per Clot |

- The daemon records which OpenCode message belongs to which chat message, for rewind.
- The daemon's own record decides what happened in a turn. After losing the event stream
  it reads the session's messages before it does anything else.
- A Clot's imported skills, rules and agents are visible to that Clot's sessions only.

### Moving existing Clots

Chats stay as they are on screen. A Clot's Claude Code session is closed through the
existing recap, and the recap starts its first engine session. Workspaces and memory are
copied to the new folders, checked, and only then used. The old volumes are kept until the
owner deletes them. A Clot whose move fails stays on the old engine and says so.

The old engine stays selectable with `engine: "claude-code"` in the configuration until
stage 2 is finished, for Claude only. Then it is removed. A moved Clot's container has the
same new folders under either engine, so going back loses no files; the session starts
again from a recap, as in the other direction.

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
| Quick checks | Haiku 5.5 low | GPT-6.1 Terra low | Gemini Helium low |

- The table is data in one file, with the models' display names and allowed efforts.
  Adding a model changes that file only.
- Its basis is Artificial Analysis's coding agent and intelligence figures, read on
  2026-12-30. Astra low scored 34.4 against Sol medium's 45.4 at about the same cost, so
  no role uses it. Gemini 4 Carbon matched Neon high at more than twice the cost and made
  up the fewest answers, so it is offered for fact-checking by name and holds no role.
- Efforts are limited per model, not across all of them.
- Quick checks guard permissions. Before stage 2 ships, each provider's quick-check model
  must pass the reviewers' existing cases. One that does not is replaced by the next model
  up.
- Whether a model finishes work without stopping to ask is tested with a small set of
  unattended jobs before the OpenAI column is final.
- A self-hosted model has no defaults. The person enters its context size and picks its
  roles. With no other provider connected, it takes every role.

### Choosing

- A Clot's **main plan** is the provider of its main chat.
- The Clot starts a worker with a role. The tool also takes an optional model and effort,
  for when the person asked for one. The worker's card shows what ran, as in
  "Astra high", never only the role.
- Workers run on the main plan. When it is out of allowance or nearly so, a new worker
  goes to the same role on another connected plan, and its card says why. A running worker
  is not moved.
- The main chat never changes model by itself. When its plan runs out, the Clot waits, as
  today, and the chat names the plan and when it resets.
- Quiet hours and usage gates read the main plan's usage. For a plan that reports none,
  only its limit errors are known, and Settings says that usage-based gates do not apply.

## 7. Interface

The mockups go on the canvas before the screens are built. Pages that load on the client
use `useLoad` with a skeleton and `LoadFailed`.

**Composer.** A picker shows the main chat's model and effort: "Opus 5.6 · Low". It lists
the connected providers' models. Choosing a model sets its main chat effort, and the
effort can then be changed. The choice is that Clot's, applies from the next message and
stays. There is no slash command for it.

**Confirmation.** Changing the model of a long chat makes the new model read all of it
without a cache. From 50,000 tokens on, a dialog says so and asks. Below that the change
is immediate. The picker carries no warning of its own. Changing only the effort never
asks.

**Settings, Models.** Connected plans with their state and usage, sign in and out, API
keys, self-hosted servers with a connection test that includes a tool call, and the model
for each role. Each Clot can override the roles.

**Setup.** The first step asks which provider to use and offers the sign-ins and keys. The
chat's messages stay written in advance and name the chosen provider.

**Worker cards** show the model and effort that ran, and the reason when it was not on the
main plan.

The README describes every provider, what each plan allows, and which are untested. It
stops describing the claude.ai connectors and points to Composio and MCP servers, whose
browser sign-in already exists.

## 8. When things fail

| What happens | What Clots does |
|---|---|
| The engine crashes | Restarts it with growing delays, repeats the plugin check, then resumes interrupted turns as after a daemon restart. Every Clot waits meanwhile and the app says so. |
| The daemon restarts | Reconnects, reads each session's messages, and carries on without repeating a call that may already have run |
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
  links out of the Clot's folder; the relay's output, exit codes and stop; side questions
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
- A repository's plugin ran in the server, and `OPENCODE_DISABLE_PROJECT_CONFIG` stopped
  it.

From OpenCode's documentation and source, not yet run: a hook may turn `ask` into `allow`,
and a configured `deny` is final.

Stage 1 begins by proving these, and stops for a decision if one fails:

1. `ask` turned into `allow` for one call only, and nothing running without the plugin.
2. The engine image on Linux and on the Pi's ARM processor, with its memory use under
   several sessions.
3. A command run through the relay in another container, with stop and background commands.
4. Claude plan usage reaching the daemon, for quiet hours.
5. Instructions, skills and agents kept to one Clot's sessions.
