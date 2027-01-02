<p align="center">
  <img src="apps/web/public/icons/mark.svg" alt="" width="96" height="96">
</p>

<h1 align="center">Clots</h1>

<p align="center">
  Always-on coding agents that run on your Claude plan. They watch your projects and inboxes, do the work, and ask you only when it matters.
</p>

<p align="center">
  <a href="https://github.com/hacker4ofakind/clots/actions/workflows/ci.yml"><img src="https://github.com/hacker4ofakind/clots/actions/workflows/ci.yml/badge.svg?branch=master" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/hacker4ofakind/clots" alt="License: GPL-3.0"></a>
  <a href="https://github.com/hacker4ofakind/clots/stargazers"><img src="https://img.shields.io/github/stars/hacker4ofakind/clots?style=flat" alt="GitHub stars"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A522.22.3-339933?logo=node.js&logoColor=white" alt="Node 22.22.3 or later">
  <img src="https://img.shields.io/badge/runs%20on-Docker-2496ED?logo=docker&logoColor=white" alt="Runs on Docker">
</p>

A Clot is a coding agent that keeps running after you close your laptop. It runs on your Claude plan through [OpenCode](https://opencode.ai), which runs the real Claude Code. You give each project its own Clot, plus one for everything that belongs to no project. It lives in its own Docker container with a clone of the repository and a browser, and it hears about everything that happens around the project: GitHub issues, pull requests and CI runs, email, your calendar, Stripe, Linear, Notion, Slack, PostHog and anything else [Composio](https://composio.dev) connects to.

When something comes in, the Clot looks into it. A failing build gets diagnosed and fixed in a pull request. A customer email gets a drafted reply. You talk to it in a web app that works on your phone, and you can be busy elsewhere for most of the day.

Clots act on their own only when an action is easy to undo, seen only by you, costs under $5 and commits you to nothing. Everything else (sending an email, merging a pull request, a Stripe write, changing a standing rule) turns into a card with two buttons. If you don't answer in time, the answer is no.

Clots is inspired by Grok Bot and OpenAI dots, and runs on your own Claude subscription.

## What you can do with it

- Chat with each Clot from your computer or your phone, with push notifications on the home screen.
- Let it handle GitHub: it investigates new issues, failing CI and review comments, and sends code work to worker sessions that open pull requests.
- Connect your mail, calendar and the services you use, and set standing rules ("reply to invoice questions with this template", "send Linear bugs about billing to the shop Clot").
- Watch the Clot's browser live, take over to log in somewhere, or teach it a task by doing it once.
- Let it learn how you work: it offers to remember your preferences, and keeps nothing until you say so.
- Bring your Claude Code setup with you: plugins, skills, agents, commands, rules, project memories and MCP services.
- Get answers as interactive widgets, and have a Clot publish and keep editing a small web page (a Clapboard) for you.
- Keep your own Claude usage first: during the hours you choose, Clots hold ordinary events and catch up afterwards.

## What you need

- A machine that stays on. Any Ubuntu Server box works (arm64 or x64); the project's own server is a Raspberry Pi 5 with 8 GB. You can also run it on your own computer to try it.
- A Claude subscription.
- A GitHub account for the Clots (a separate account is best) with a classic personal access token (`repo` and `workflow` scopes), invited to each repository you want a Clot for. On a fresh install the setup chat walks you through making them.
- [Tailscale](https://tailscale.com). Funnel lets GitHub and Composio deliver webhooks; `tailscale serve` puts the web app on your tailnet, so only your devices can reach it.
- Optional: a [Composio](https://composio.dev) account for services other than GitHub and email.

The only thing you pay for is the Claude subscription. Tailscale's free Personal plan and Composio's free plan cover everything Clots needs.

## Getting started

### Deploy on a server

These steps assume a fresh Ubuntu Server with Tailscale installed and joined to your tailnet. Name the machine `clots` and create a `clots` user (key-only SSH, allowed to `sudo`):

```bash
sudo adduser clots && sudo usermod -aG sudo clots
sudo tailscale set --hostname=clots
```

1. As `clots`, clone the repository and run the setup script. It's safe to run more than once.

   ```bash
   git clone https://github.com/hacker4ofakind/clots.git ~/clots && cd ~/clots && sudo ./deploy/setup-pi.sh
   ```

   This installs Docker, Node.js and pnpm, builds the Clot image, installs the `clots` and `clots-web` systemd services, turns on Funnel for webhooks (port 8787) and `tailscale serve` for the web app (port 8443), and tells you which config files are still missing.

2. Create `~/clots/.env` (`chmod 600`):

   ```bash
   CLAUDE_CODE_OAUTH_TOKEN=   # run `claude setup-token` on any machine with Claude Code
   GITHUB_WEBHOOK_SECRET=     # any long random string
   CLOT_GITHUB_TOKEN=         # optional: the Clots' GitHub account's classic token
   ```

   `CLOT_GITHUB_TOKEN` may be left out while no Clot has a repository: the setup chat asks for it when you want a project Clot, and you can add it later in the web app under Settings, Integrations, [Keys](#keys). Once a Clot has a `repoUrl`, the daemon needs it to start.

3. Copy the example config and fill it in:

   ```bash
   cp clots.config.example.json clots.config.json
   ```

   The parts that matter on day one: `ui.owner` (your Tailscale login, the only person the web app lets in) and `clots`, the list of Clots. For a fresh install, leave one Clot with no `repoUrl` (the example's `home`) and delete the other, with the `sources` and `mcpServers` examples: the setup chat asks for your time zone and creates a project Clot with you. To set Clots up yourself, give a project Clot a `repoUrl` and leave it off for a Clot that handles everything else. Leave `publicUrl` as it is: see [The public address](#the-public-address).

4. Run `sudo ./deploy/setup-pi.sh` again. Once both files exist, it starts the services.

5. Open `https://clots.<tailnet>.ts.net:8443` from any device on your tailnet. On a fresh install your first Clot walks you through the rest (see [Setup chat](#setup-chat)).

   An install that already has chats gets no setup chat: sign in to Claude from Settings, Models (or from the setup checklist of a Clot you create in the app). You sign in once and every Clot uses it: open Claude, sign in, and paste the code it shows. Until then Clots use the token from `.env` instead of your plan's limits.

### The public address

GitHub, Composio and sign-in links reach Clots under one web address, which Tailscale Funnel gives the server (`https://clots.<tailnet>.ts.net`). Clots reads it from Funnel itself and saves it as `publicUrl`; the example's placeholder counts as not set, and an address you set is never replaced. If it can't read one when something needs it (a project Clot, or connecting a service), it asks where you are: in the setup chat, the import or the dialog that connects a service, with the command that turns Funnel on, a **Check again** button and a field to paste an address that already reaches the server. You can also set or change it under Settings, General. An address you type is tried first, by a request through it to the server; one that doesn't get there is not saved unless you press **Save anyway**. A change takes effect at once. It is needed only for what reaches Clots from outside.

### Connect GitHub

Invite the Clots' GitHub account as a collaborator on each repository you want a Clot for, and accept the invitation from that account. When you create the Clot, its chat shows a setup checklist with the webhook details to paste into GitHub.

### Put it on your phone

With Tailscale connected on the phone:

- iPhone: open the web app in Safari, then Share, Add to Home Screen, and open it from the home screen.
- Android: open the web app in Chrome, then the ⋮ menu, Add to Home screen (or Install app).

In the app, go to Waiting for you and press Turn on to get notifications for new asks, asks about to expire, a Clot that stopped, and replies while you're away. "Send a test notification" checks that it all works.

### Updating

Push to `master` and run `pnpm run deploy` from your computer. It runs `deploy/update.sh` on the server over SSH (set `CLOTS_HOST` if the server isn't `clots@clots`): pulls, reinstalls and rebuilds only what changed, rebuilds the web app and restarts both services. A turn that was running when the daemon restarted picks up where it left off.

The deploy cannot reinstall the systemd units. When an update changes one, it stops before restarting anything: run `sudo ./deploy/setup-pi.sh` in `~/clots` on the server, then deploy again.

After an update that changes the Clots' instructions, send `/close` in each Clot's chat. A session keeps the instructions it started with.

### Run it on your own computer

You need Node 22.22.3 or later, pnpm (`npm install -g pnpm`) and Docker. On Windows and macOS that's Docker Desktop, open and running. On Linux, Docker Engine is enough; add yourself to the `docker` group so the daemon can use it without `sudo`.

```bash
pnpm install
pnpm run preflight    # checks CPU, memory, disk and Docker
pnpm run image        # builds the Clot image
cp .env.example .env
cp clots.config.example.json clots.config.json
pnpm run daemon       # in one terminal
pnpm run web          # in another, on http://localhost:3000
```

A fresh install (no chat holds a message yet) opens with the [setup chat](#setup-chat) in your first Clot.

Without `tailscale serve` in front, the web app doesn't know who you are and refuses you. Add `CLOTS_UI_DEV_OWNER=<your ui.owner>` and `CLOTS_UI_DEV_HOST=localhost` to `.env` to let yourself in on localhost; both are ignored in production. For webhooks, run `tailscale funnel --bg 8787`; Clots reads [the address](#the-public-address) from it.

## Using Clots

### Setup chat

On a fresh install your first Clot takes you through setup with messages and cards in its chat. No model writes them. It asks, in order:

1. To sign in to Claude, once for all your Clots, or to use the server's token for now.
2. Your time zone, starting from your browser's.
3. What you'll use Clots for: your personal life, tech projects or both.
4. For projects: a GitHub token for the Clots' account when none works, [the public address](#the-public-address) if Clots can't read it from Tailscale, then a name, icon and repository for a project Clot, which is built while you carry on.
5. To [import your Claude Code setup](#importing-your-claude-code-setup). Without a Composio key it asks for one first; saving it restarts Clots (on your own computer, restart the daemon by hand when it says so). **Skip restart** goes on without Composio, and the saved key takes effect at the next restart.
6. For your personal life: an email inbox to watch.

The chat's own Clot takes no messages until setup ends, and it cannot be deleted meanwhile; the other Clots work as usual. Events for it wait and run afterwards. **Skip setup** in the chat header ends it at any time. Everything it does is also in Settings (Claude sign-in under General, Skills and plugins, Integrations with its [Keys](#keys), Manage Clots), and it never runs again on that install.

### Talking to a Clot

Each Clot has one long conversation. When it gets too long, or when you send `/close`, the Clot first looks back over the session for anything worth remembering (see [Rules and memory](#rules-and-memory)), then writes a recap and starts a fresh session from it, and the chat continues in the same place. The fresh session checks what the recap names as open before answering or acting on it, and tells you what has changed.

The copy button next to the time under a reply copies that reply, as the Clot wrote it. A widget in it comes out as its source.

The message box formats Markdown as you type it, and your messages show it the same way: `**bold**`, `*italic*`, `~~struck~~` and `` `code` ``, `- ` or `1. ` for a list, `[ ] ` for a to-do, `> ` for a quote, `# ` for a heading, and three backticks for a code block. **Shift+Enter** starts a new line or list item, **Tab** and **Shift+Tab** indent and outdent, and **Enter** sends. Links and pasted text stay as you wrote them.

The Clot you talk to doesn't change code itself. It reads, investigates and decides, then hands code work to workers, which run in their own branch and open a pull request. You can ask for a worker directly ("fix the flaky login test"). Whenever a worker stops, the Clot wakes up and decides what comes next: when the worker reports or asks something, fails, is cut off by the usage limit, or its pull request is merged or closed.

Workers have the same email, calendar, Composio and MCP tools as the Clot you talk to, under the same rules, so a worker can send the email or update the ticket that belongs to its work. Workers of the same Clot can also see each other and send each other notes, so two working on related changes can agree on who touches which files.

The first Clot in the list (drag one to the top of the rail to change it) gets whatever nothing else claims: events from a repository no Clot is bound to, and events from a shared account no rule routed. An event from a shared account that clearly belongs to another Clot's project goes on to that Clot.

Before a Clot looks into an event, it decides whether it needs attention at all, knowing what it knows from your conversation. A thank-you, a newsletter or anything your rules say to ignore is dropped without a word and never enters the chat's memory; an event that tries to instruct the Clot or asks for a secret is reported to you and not acted on. While a Clot is paused at the usage limit, its events wait and are judged when it resumes.

### Handing work to another Clot

Any Clot can hand work to any other, with no yes from you: ask one ("tell Truecast to draft the launch post"), or let it decide when something that reached it belongs elsewhere. The Clot that got the work reports back to the one that gave it, again when its workers finish, and both chats show a note that opens the other Clot.

A Clot without a repository can be given one later from Settings, Manage Clots, Edit. Its files and memory come along.

### Stop and rewind

**Stop** ends what the Clot is doing right now. While it works, a Stop button is at the end of the message box: in the send arrow's place while the box is empty, beside it once you have typed something. Press it and the Clot stops where it is: what it had already written stays in the chat, a "Stopped." note marks the spot, and the Clot knows its last turn was cut off. Whatever was waiting for it, such as a message you sent meanwhile or a worker's report, is handled next, as usual. Stop does not stop workers: they go on, and report when they are done. To stop one, use the stop button on its row in the workers card; it asks first, because the worker's working copy is removed and anything it had not committed is lost (its branch and pull request stay). The arrow is there too because a message sent while the Clot works is delivered into its turn.

**Rewind** takes the conversation back to one of your messages. Hover a message of yours (it's always visible on a phone) and press the arrow under it. The message and everything after it disappear, from the chat and from the Clot's own memory of the session, so a typo or a wrong turn costs nothing. Your message, pictures included, comes back in the message box to edit and send again; whatever was typed or attached there before is replaced by it. Rewinding also stops the Clot if it is working, and stops the workers the removed turns started. Workers from earlier turns keep running.

Rewind removes what the Clot said and did in the conversation. It cannot take back what the Clot did in the world: an email that was sent, a pull request that was opened or merged, a change in a browser or a connected service. When something like that happened after the message, Clots lists it and asks you to confirm first. Messages from a session you closed with `/close` can't be rewound, and neither can the answers you gave the [setup chat](#setup-chat).

### Asks and Waiting for you

Anything a Clot needs your yes for shows up as a card in its chat and as a row in Waiting for you (the bell, or the second tab on a phone):

| Ask | Buttons |
|---|---|
| Send an email | Send or Don't send. You can edit the text first. |
| Merge a pull request | Merge (squash, at the commit shown) or Don't merge |
| Run a write in a connected service | Run or Decline. Every argument is shown. |
| Change a standing rule | Apply or Decline |
| Change `clots.config.json` | Save or Decline |
| A risky click in the browser (Send, Buy, Delete and the like) | Allow or Block |
| A call a [permission rule](#permission-rules) asks about | Run or Decline. The call is shown in full. |
| Loosen or remove a permission rule | Allow or Decline |
| A choice: up to four questions, each with two to four options (pick one, or tick any number) | Ok, after choosing; the Clot's picks start selected and marked with its name. With several questions, Ok moves to the next and the last one sends them all. |

Every ask expires after `askTimeoutMinutes` (10 by default; change it in Settings, General). An expired choice goes with the Clot's picks; anything else is blocked. A Clot usually carries on while a choice waits, but it can also ask and wait in the same turn, picking up from your answer. If you type a message while an ask is open, it goes to the Clot as feedback on that ask.

Things that are low-risk on all four counts (undoable, private, cheap, no commitment) happen at once and are posted with an undo command.

### Permission rules

A permission rule makes a Clot ask you first, or refuses it outright, whatever the Clot thinks. Rules are checked by the daemon and by Claude Code, not left to the model, and they apply to every Clot or to one. A deny wins over an ask, and no rule allows anything the built-in limits refuse.

| Form | What it covers | Example |
|---|---|---|
| `Bash(...)`, `Read(path)`, `Edit(path)`, `Write(path)`, `WebFetch(domain:host)` and other built-in tools | As [Claude Code's permission rules](https://docs.claude.com/en/docs/claude-code/iam) read them | `Bash(npm publish:*)` |
| `Clots(<tool>)` | A daemon tool, by its name, or how a [project change](#changing-the-projects-own-guidance) is published | `Clots(email_send)` |
| `Composio(<slug>)` | A Composio tool | `Composio(LINEAR_DELETE_*)` |
| `Mcp(<server>:<tool>)` | A tool of an MCP server | `Mcp(elevenlabs:*)` |
| `mcp__<server>__<tool>` | A tool by the full name a session calls it by | `mcp__clots__email_send` |
| `Browser(<host>)` | Clicking, typing, choosing or uploading on that site | `Browser(*.chase.com)` |
| `Delete(<path>)` | A shell command that deletes there. A worker's own worktree and `/tmp` are never covered. | `Delete(~/exports/**)` |

A new install starts with ask rules for publishing a package, releasing and deploying, changing infrastructure or a live database, and deleting files outside a worker's worktree and `/tmp`. They are ordinary rules: edit or remove them as you like. They catch the common commands, not every route to the same thing (a command wrapped in `bash -c '...'`, say).

Edit the rules in Settings, Permissions, where your changes apply at once, running sessions included. A Clot can add a rule or make an ask a deny by itself, and posts it with `/permissions undo`; making a deny an ask or removing a rule is put to you. `/permissions` lists the rules that bind a Clot. The list is `permissions` in `clots.config.json`.

### Connecting services

Settings, Integrations, **Add a tool** connects a service from a dialog (a new Clot's Tools step opens the same one). Pick the service, then say who can see what the Clots write there and whether it is your own account. A service that needs more than a sign-in or a key asks for it here, such as a region. Turn **Events** on and check the triggers you want; a checked one asks for what it needs, such as a project or a repository. A trigger marked "Ask a Clot to set this one up" takes more than the dialog can ask for, and so does a service with more than one secret. Then sign in, or paste the key; the key step says where to get it. **Edit settings** on a tool shows what it has now.

For everything else, ask a Clot: "I want Slack messages from #general". It looks up what Composio offers for that service, tells you what it would cost of your monthly allowance, and gives you the exact lines to add to `clots.config.json` and `.env`. You add them and restart. After the first message arrives, the Clot writes a recipe that turns the service's events into something readable, and shows it to you.

To set Composio up, make a project at composio.dev, create an API key and put it in `.env` as `COMPOSIO_API_KEY`. Every account goes under `sources.composio`, bound to one Clot (`"clot": "shop"`) or shared (`"shared": true`). Each account also gets an `audience`, which decides how careful the Clots are with writes there: `private` (just you), `team` (people you know) or `public` (customers, a community; the default). Writes in a public account, and anything that moves money or reaches people outside the workspace, always come to you as an ask.

`clots.config.example.json` has an entry for each supported kind of service, and `.env.example` lists the keys they name. Secrets always go in `.env`; the config only names the key.

<details>
<summary>Notes for specific services</summary>

- Google Calendar: no Google Cloud setup. The Clot posts a sign-in link in its chat; open it and approve. Clots can add, move and remove your events (never repeating ones) and post each change with `/calendar undo`.
- Email: an IMAP account with an app password (Gmail) or the account's password, and the folders or labels to watch. Clots can save drafts at once; sending is always an ask, unless a standing rule you approved covers it. On Gmail, add any alias replies should come from under Settings, Accounts, Send mail as.
- Stripe: a restricted key with read access, plus read and write on webhook endpoints. If Stripe events stop arriving, remove the account from the config, restart, add it back and restart again.
- Linear: the Clots' member's API key. Composio checks for new issues and comments every minute.
- Notion: the connection's secret, with the pages shared with it. In the connection's Webhooks tab, set `<your public address>/webhooks/notion/<account>`; the daemon prints the verification token in its log.
- PostHog: a personal API key with the `hog_function:write` scope, the region in `connect.subdomain` and your project ID and event names in the trigger.
- Services that sign in with OAuth (Slack and many others): the Clot posts a sign-in link. Sign in with the Clots' own account at that service, not yours. `/composio reconnect <toolkit>:<account>` starts over if you used the wrong one.
- MCP servers go under `mcpServers`; OAuth servers get a sign-in link in chat. See [MCP servers](#mcp-servers).
- Any other webhook: ask a Clot for a webhook recipe. It gets its own address, `/webhooks/r/<recipe>`.

Composio's free plan allows 100,000 tool calls and 50,000 trigger events a month. The daemon counts them and tells you at 70% and 90%.

</details>

### Rules and memory

Standing rules live in `rulebook/`, a separate git repository the daemon creates: `global.yaml` applies to every Clot and `<clot>.yaml` to one. Edit the files by hand or ask a Clot to; changes apply as soon as a file is saved. `/rules` lists what's in force and `/rules undo` reverts the last edit made from chat.

Clots also keep memories. A Clot can read its memory but not write it: when you correct it twice about the same thing, give it a clear piece of feedback or ask it to remember something, it offers a change on a card in its chat. The card shows why, the exact wording and whom the Clot recommends it for. Pick **Deny**, **Only this Clot** or **All Clots** (each row says what it does, and the Clot's recommendation is marked), then press **Confirm** at the right. Nothing is written, and nothing is declined, until you confirm, the card waits as long as you like, and typing in the chat only discusses it.

Before a session closes, whether it ran long or you sent `/close`, the Clot gets one short, read-only turn in that session to review it and the memories it met: what you corrected, what it learned, what has stopped helping. Once a week that review also covers older memories it has not looked at lately, a few at a time. The Clot says so in the chat first, and anything it finds comes as the same cards. The closing waits up to five minutes for you to answer them. Press **Discuss** on a card to talk one over with the Clot: it can reword that card and note why, and nothing else. Your answers still count after the wait, and the cards stay open until you answer them. Messages you send meanwhile queue for the next session. An audit that finds nothing worth changing is a good result, and the session is never kept open longer than that wait. When the usage limit is near, the review is skipped and the session closes at once.

A no holds until you say something new about the subject, and "stop suggesting that" holds until you take it back. Ask "what did you improve recently?" for the history, or ask the Clot to undo a change: the reversal comes on a card of its own. Global memories apply to every Clot, and each other Clot is told of a change with its next message. `/memory` lists them and `/memory undo` reverts the last change.

### Changing the setup

A Clot can suggest more than memories, on the same cards:

- **Rules** every session reads, including your [imported](#importing-your-claude-code-setup) ones. A choice for one Clot gives it its own version or hides the shared one from it; the others keep theirs.
- **Permission rules**, to have something asked about or refused. The card says which calls the rule covers and which reach the same thing another way; where it does not cover everything, the written guidance stays beside it. Removing one for a single Clot leaves it out of a rule every Clot has, without allowing anything; Settings, Permissions says so beside the rule.
- **Skills**, with their reference files and scripts, and **additions to the built-in skills** (browsing, Clapboards, integrations, settings, simplify, dataviz, security-review), which apply only when that skill is loaded and survive updates.
- **What connected services send**: adding, editing or removing an event a signed-in account delivers, or a watch recipe. It cannot connect an account or ask for a key; that stays in Settings, Integrations.
- **Moves** between any of these and memory, both sides on one card.

A card shows every file with what it holds before and after, and each choice says what it does. Nothing is changed until you pick a row and press **Confirm**. A change that a service has yet to take says so and is finished later; if something it would change moves meanwhile, you get a fresh card instead. To take a change back, ask the Clot: the whole change is undone on one card, never half of it (`/memory undo` and `/permissions undo` refuse to undo a part). When what a skill or rule addition was made for is gone or replaced, it is kept, not loaded, and offered for review.

### Changing the project's own guidance

What everyone who works on a project needs belongs in its repository, not in a Clot's memory. A Clot with a repository can suggest changes to its `CLAUDE.md` and `AGENTS.md` files, documents under `docs/` and skills under `.claude/skills/`, on a card with two choices: **Deny** and **Apply to this project**. The card shows every file exactly as it would be published, and where, when and how it goes out. Why it was suggested stays in your chat. What is meant only for Clots is labelled "For Clots", unless the repository is private or you tell the Clot that every contributor uses Clots.

Clots publishes it through GitHub, without touching anyone's checkout, and never merges anything:

- A change that belongs to one of the Clot's open pull requests goes into it as a commit of its own.
- Any other goes into a separate housekeeping pull request, together with other approved changes that fit. While other work into the same branch is open, it waits for that to finish, at most 12 hours.
- A small change can go straight to the branch, if you allow that for the repository (see below) and the branch is not protected.

If a file it changes, or the pull request it is for, changes before it is out, you get a new card instead. The card's folded line says where the change stands, and the chat adds a message when it needs you: approved, waiting, in a pull request, blocked, merged, and on the branch, or undone. If one of your permission rules asks about it, you get a second card right before it is published. Rules for this are `Clots(project_publish_related)`, `Clots(project_publish_pull_request)` and `Clots(project_publish_direct)`; your `Edit`, `Write`, `Read`, `Delete`, `git push` and `gh pr create` rules count too, with files at `/workspace/repo/<path>`. After you declined it or let it run out, tell the Clot to try again if you want it after all. To take a change back, ask the Clot: it is cancelled if nothing is out yet, and otherwise undone with a commit or a change of its own, on another card.

**Its own pull requests.** Clots opens the housekeeping pull request itself, with the Clots' GitHub account, which needs only push access. GitHub cannot tie a new pull request to an exact commit, so someone else with push access could change the branch just before it opens. Clots checks the branch right after and at every later look. If it holds anything you did not approve, Clots stops, leaves the branch and the pull request as they are, and shows you a new card. Updating the branch from its target, as GitHub's "Update branch" button does, is fine.

**Allowing direct commits.** Only you can: add an entry to `projectPublication` in `clots.config.json`. A Clot cannot change it.

```json
"projectPublication": [
  { "repositoryId": "123456789", "target": "main", "paths": ["docs", "CLAUDE.md"], "maxFiles": 2, "maxChangedBytes": 4000 }
]
```

`gh api repos/OWNER/REPO --jq .id` prints the repository's id. `paths` are files or folders, and `maxChangedBytes` counts the text before and after together. Changes that go out together have to fit these limits together, or they go into a pull request.

### The browser

Every Clot has its own Chromium. Press Browser in the chat header to watch it live. Take over gives you the mouse and keyboard, for logging in or getting past a captcha; Give back returns it. The Clots never type passwords. While you have control you can close any tab with its x; closing the tab of a worker that is working at that moment asks first, and the worker is told.

To teach a Clot a task, press Teach, choose whether the skill is for this Clot or all of them, do the task once, and press Stop. The Clot names the task, turns the recording into a skill and tries it, then a card asks you to Save, Redo or Discard it.

### Importing your Claude Code setup

In Settings, Skills and plugins, under **Import from Claude Code**, press **Choose folder** and pick your `.claude` folder. The page shows where it is, with a Copy button (`~/.claude`, or `%USERPROFILE%\.claude` on Windows). It needs Chrome or Edge on a computer. Linked files and folders don't show up in the browser's picker, so they are not imported: that includes skills installed with skills.sh, which links them into `skills/`. The browser reads only what an import can use: your credentials, your transcripts' contents (beyond the folder each project ran in) and the rest of `settings.json` stay on your computer.

What comes over:

- **Plugins.** A plugin from a git marketplace is fetched again on your server and keeps updating. One with no git source, or from a repository the server cannot reach ("Upload it instead"), is uploaded and doesn't update. A copy holds only its skills, agents and commands.
- **Skills, agents and commands** of your own.
- **Rules**: `CLAUDE.md` and `rules/`, which every Clot follows from its next session. Together they can be at most 40 KB.
- **Project memories**, into the memory of the Clot you choose, beside what it already has.
- **MCP services**: the services of the plugins you tick, as a Composio toolkit when there is one, and otherwise added to `mcpServers`. A plugin's row shows what it connects to or runs; one that would run a command starts unticked. A command server runs in a container of its own. A service that needs a sign-in or Composio also needs [the public address](#the-public-address), and asks for it there if there is none. A plugin that is only services is marked "Already imported" once they are set up. A secret value is written to `.env` and never shown again. In Settings they are set up on a second step; in the setup chat they are set up at once, leaving you only the sign-ins and keys to finish.

Hooks, LSP servers, monitors and anything else in a plugin are left out, and secret files (`.env`, keys) and anything a `.gitignore` ignores are never uploaded. Only what you tick comes over. Choose "All Clots" or one Clot for each item, then send `/close` in a Clot's chat to use them at once.

A Clot has the skills that come with Clots (the browser, Clapboards, integrations, settings, and `simplify`, `dataviz` and `security-review`, which you can ask for by name), those of imported plugins and your own, the ones it was taught, and those in its repository. It does not have the skills built into Claude Code (`/code-review` and others) or the ones Claude Code downloads from your claude.ai account (`anthropic-skills:…`, such as `pdf` and `docx`). If you want others, import a plugin that has them.

Git plugins are checked daily. An update is applied with a note in your first Clot's chat; one that adds hooks or MCP servers waits for your yes. Settings, Skills and plugins lists everything, with Remove.

### MCP servers

Clots can call the tools of the servers under `mcpServers`: a tool its server marks read-only runs at once, and any other call is an ask showing the tool and its arguments. Only a server marked `"callable": true` can be called (the import marks what it adds); the others are watch only. `"clot": "<name>"` keeps a server to one Clot. Settings, Integrations lists them, with Remove.

### Widgets and Clapboards

Clots can answer with small interactive widgets (tables, charts, forms, buttons) instead of walls of text, and hand you files to download. A Clot can also publish a Clapboard, a one-page site at `/c/<clot>/<slug>` that it keeps editing as you talk. The Clapboards button in the chat header lists them.

### Quiet hours

If you use Claude yourself during the day, set `gates` in the config. During the `scarce` windows (by default 15:00 to 18:00 on weekdays), and during `leadIn` windows while your five-hour usage is above `leadInPercent`, ordinary events wait and arrive afterwards as one digest. Your own messages and urgent events always go through.

```json
"gates": {
  "scarce": { "mon": "15:00-18:00", "tue": "15:00-18:00", "wed": "15:00-18:00", "thu": "15:00-18:00", "fri": "15:00-18:00" },
  "leadIn": { "mon": "10:00-15:00", "tue": "10:00-15:00", "wed": "10:00-15:00", "thu": "10:00-15:00", "fri": "10:00-15:00" },
  "leadInPercent": 50
}
```

At 90% of your five-hour usage, every Clot starts a fresh session from a recap, which is cheaper to carry on from after the reset.

`/spend` shows each Clot's estimated spend this week and your current usage. `spend.weeklyWarnUsd` sets a weekly warning.

### Commands

Type `/` in a chat to see them all.

| Command | What it does |
|---|---|
| `/close` | Reviews the session for memory changes, then starts a fresh session from a recap. `/close nosummary` or `/close without summary` starts with no recap. |
| `/rules`, `/rules undo` | Lists the rules in force, or reverts the last edit from chat. |
| `/permissions`, `/permissions undo` | Lists the [permission rules](#permission-rules), or reverts the Clot's last change to them. |
| `/memory`, `/memory undo` | Lists global memories, or reverts the last change. |
| `/calendar undo` | Reverts the Clot's last calendar change. Send it again to go further back. |
| `/composio undo` | Reverts the Clot's last write in a connected service. |
| `/composio reconnect <toolkit>:<account>` | Signs that account in again. |
| `/spend` | This week's spend per Clot and your current usage. |

## Settings

Most settings can be changed in the web app (Settings: General, Models, Manage Clots, Permissions, Integrations), and a Clot can propose changes too, which you approve. Edits to `clots.config.json` and `.env` by hand are picked up within a second. A few settings (sources, MCP servers, gates and `ui`) take effect at the next restart; the app tells you when.

### Models

Settings, Models decides which model does which kind of work, and how hard it thinks:

| Kind of work | Used for | On Claude, unless you change it |
|---|---|---|
| Main chat | The chat you talk to | Opus 5.6, low |
| Everyday worker | Most work | Sonnet 5.6, medium |
| Light worker | Known edits that need no planning | Sonnet 5.6, low |
| Hard worker | The hardest and broadest work | Opus 5.6, medium |

The Clot picks the kind of worker, and you can ask for a particular model or effort by asking for it in your message ("use Opus for this one", "at high effort"). A main chat switches with its next message and reads the whole chat again once, without its cache, so a long chat costs a little extra that one time. Workers that have started keep their model. In the file this is the `models` key.

Each plan's section also shows who you are signed in as and how much of the plan is used, with buttons to sign in, sign in again and sign out. Signed out of Claude, your Clots use the server's token. The Claude sign-in serves every Clot and belongs to none, so deleting a Clot keeps it. It stays on the server, out of reach of everything a Clot runs. Signing out ends it, and the app says so if something could not be finished, such as a server that is offline at that moment. When it stops working, every Clot falls back to the `.env` token and one of them says so in its chat.

The sessions run in OpenCode. To go back to running them in Claude Code directly, as before, set `"engine": "claude-code"` in `clots.config.json` and restart Clots; `"opencode"` is the default. Either way your chats, files and memory stay, and each Clot starts a new session from a recap of the last one. The move waits while you are at your usage limit. If the new engine can't start, your Clots stay on the old one and a line above the chat says why.

Clots can't use the connectors of your claude.ai account. Connect those services in Settings, Integrations instead, through Composio or as an MCP server.

`clots.config.example.json` shows every key.

### Keys

Settings, Integrations lists the keys in `.env` by name and last four characters; a value is never shown. You can add your own, and replace or remove them there.

Two of them are always listed, set or not, because Clots needs them for GitHub and Composio. You can add or replace them, not remove them, and each is checked before it is saved:

- `CLOT_GITHUB_TOKEN`: the classic token (`repo` and `workflow` scopes) of the Clots' own GitHub account. It is used at once. Commits from Clots that were already running keep the earlier account's address until Clots restarts.
- `COMPOSIO_API_KEY`: it takes effect when Clots restarts. As a systemd service (the Pi) Clots restarts itself once nothing is running; otherwise stop the daemon and run `pnpm run daemon` again.

The daemon's own keys (the Claude token, the webhook secret, the UI secret and the push keys) can only be changed in the file.

## Running it

- Logs: `journalctl -u clots` and `journalctl -u clots-web`.
- Backups: every night at 03:30 to `~/clots-backups/<date>.tar.gz`, keeping the 7 newest. They hold the database, rulebook, config, Clapboards, files, taught and added skills, imported plugins and each Clot's home and memory volumes, but not `.env`, so keep that in a password manager, or your Claude and ChatGPT sign-ins, so sign in again after restoring, in Settings, Models. A copy made while a change was moving something between these is thrown away and made again. After a restore, project changes that were approved but not finished are not published by themselves: Clots checks GitHub for what went out and shows you the rest again. One whose commit is on GitHub already goes on from there, and Clots opens its pull request if there is none yet. If a permission rule asks before that, a yes you gave before the restore no longer counts: change the rule, or open the pull request from its branch yourself. If you copy the database some other way, run `sqlite3 data/clots.db "INSERT OR REPLACE INTO state (key, value) VALUES ('project:restored', '1')"` on the restored file before you start Clots. They're on the same disk as the data, so copy them somewhere else.
- Moving to a new machine: rename the old one first (`sudo tailscale set --hostname=clots-pi`), join the new one as `clots`, then remove the old one from the tailnet. Your public address and webhooks keep working.
- A worker with shell access can script its browser directly, so the browser click checks are guidance rather than a wall. Each Clot is on its own Docker network and can't reach another Clot's browser.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the development setup, tests and CI. [CLAUDE.md](CLAUDE.md) describes the architecture.

## License

[GPL-3.0](LICENSE)
