# Clots: every Clot the same, and a first Clot instead of a home Clot

Date: 2026-11-30
Status: implemented, directly on `master`.
Follow-up to the home Clot (2b section 6, `2026-10-12-clots-stage-2b-rulebook-design.md`) and to global memory
(`2026-10-14-clots-global-memory-design.md`). Those documents stay as built; where they say "the home Clot",
this one decides what is true now.

## 1. What it delivers

Clots had two kinds: project Clots (a repository, no say over the daemon) and the home Clot (a switch in General,
no repository, the only one that could change the configuration or write global memories). They run the same model
in the same harness; the only real difference was the repository. This removes the other differences.

- **A repository is optional.** New Clot takes a GitHub repository and says under the field that one is generally
  recommended for project-based Clots. Without one the Clot works from an empty workspace (`/workspace`), as the home
  Clot did: its turns start there, its workers get plain directories, and its system prompt names no project.
  A repository can be added later to a Clot made without one (section 6), once and for good: it cannot be taken away
  from one that has it. Edit shows the repository field for every Clot.
- **Any Clot may change the daemon and the global files.** `config_get`, `config_set` and `daemon_restart` go to every
  Clot, in a turn the user's own message started (as before); every change is still put to the user. `hand_to_home`
  is gone. Any Clot may write global memories (section 3). Rules already were: `own` and `global` scopes.
- **The home Clot is a Clot.** There is no `home` key and no switch. The first Clot of an install is made like any
  other and usually has no repository. It can be deleted, like any Clot but the last one left (the configuration
  needs at least one).

## 2. The first Clot

What the home Clot was to events is now the **first Clot** of the list, the top of the rail (`names[0]`; dragging
another to the top changes it). It gets what nothing else places: an event from a GitHub repository no Clot is
bound to, one from a shared account that no routing rule and no routing call placed, and the daemon's own notices
(Composio's limit, a skipped entry, a new MCP server, the sweep). The routing call may also pick it by its
description, which every Clot has (`about`; without one, "anything that belongs to no project" for a Clot with no
repository, else the repository). The Clots list in a session's prompt marks the first Clot. The sweep and the
usage reading run in the container of the first Clot that has its own claude.ai login.

**Migration.** A file with `"home": true` loads with a Clot named `home` (description "anything that belongs to no
project", no repository) added at the front of `clots`, and the key goes; `"home": false` only goes. The config store
holds the file in that form from the first read, so the next save writes it so and deleting that Clot is not undone by
the old key. The Clot keeps its name, so its container, volumes and chat stay, and so does its session until it is
given a repository (section 6). The name `home` is no longer reserved (`global`, `daemon` and `sweep` still are); the
lowercase `home` is shown as "Home".

## 3. Global memories from any Clot

A global memory is still a file `global-clot-<topic>.md` in a Clot's memory folder. What changes is who writes.

- **Each Clot's folder is where its own changes come from.** After each of its turns, and once when it starts, the
  daemon reads its `global-clot-*.md` files and compares them with the set in force (the table in global memory
  section 4 applies to each folder). A change by a turn the user started is applied at once and posted in that Clot's
  chat with `/memory undo`; one from an outsider's turn is asked first, in that Clot's chat, and a no (or no answer)
  puts that Clot's copy back.
- **The daemon never rewrites a folder under its Clot.** What another Clot changed reaches a folder through a mark
  (`memory_restores`, per Clot and file): at every apply, deletion and undo, each Clot but the writer is marked for the
  file. A marked file is written (or removed) at the Clot's next sync: before its next turn, or at the check that ends
  the running one, before that check reads the folder. So a Clot that slept through another Clot's change is not taken
  for putting the old text back. If both changed the same file in the same stretch, the one applied first wins and the
  other Clot's copy is replaced, with a note to read it again.
- **A missing folder** (a new volume, a new Clot) is written whole from the set in force, as before.
- **Undo** reverts the latest change, marks every folder for the file, tells the Clot that wrote it (when known) that
  its copy was put back and that it should not write it again, and notes the others.
- **The log** keeps the writing Clot (`memory_changes.clot`; null for changes from before). Open questions are the
  writing Clot's asks.

Every Clot's prompt carries the same global memory note: any Clot may write one, never a fact about one project,
and deleting one removes it everywhere.

## 4. Settings and the web app

- General loses the Home Clot switch. Manage Clots and the rail's menu delete any Clot except the only one left (the
  daemon refuses with a message).
- New Clot: the repository field is optional, with the note (it can be added later from Edit, one way). Without a
  repository the first step also asks "What this Clot is for" (one line, kept as `about`, and asked and kept with a
  repository too, so the other Clots know when to hand work over); the Edit of any Clot has that line, and the test command only for a Clot with a repository. The Edit of a Clot with none shows the repository field
  too, empty: leaving it empty changes nothing, and with one typed there, Next first asks "Give
  {name} a repository?" (it can't be removed later; the Clot starts a new session from a recap and its files are copied
  over, the old workspace kept), with Cancel and Continue. In the Edit of a Clot that has a repository, emptying the
  field disables Next with the hint "A repository can't be removed." A Clot without a repository gets a house icon until it has one of its own, and its first message
  says it is ready, with no checklist (its webhook and branch steps do not exist).
- `ClotSummary` has no `home` flag; `repository: null` says a Clot has none.

## 5. Not changed

Rules were already editable by every Clot. Everything a Clot asks for is still put to the user, and the
outsider-turn rules are as before. A project Clot's repository, webhook, worktrees and test command are as before.

## 6. A repository added later

Edit on a Clot with no repository can give it one. It is the move Edit already makes from one repository to another
(`ClotCreator.changeRepo` with the Clot's `repoUrl` still unset, `adopt` in the daemon's `reclone`): the repository is
checked as a new Clot's is, the Clot must not be working or have listed workers, and it is moved in the background with
the same progress events (cloning, building, starting). Its configuration entry changes only once the move has worked.
What differs from a move between repositories is what the Clot brings along, because it worked in `/workspace`, with a
system prompt that names no project, and now works in the clone at `/workspace/repo`:

- **Its files.** A throwaway container mounts the old workspace volume (read-only), the new one and the Clot's home
  volume. Everything in the old `/workspace` except `workers/` and `repo/` is copied beside the clone, by `cp -a`, after
  the clone has worked and before anything else changes. `~` (exports, checks, clapboards, logins, the rest of
  `/home/clot`) is the home volume `${container}-home`, which the old and the new container share, so it carries over as it is
  and is never copied onto itself.
- **Its memory.** Claude Code keeps the auto memory of a session under the directory the session started in, so the Clot's own
  folder `/home/clot/.claude/projects/-workspace/memory/` is copied (same container) to
  `.../-workspace-repo/memory/`, replacing what a failed earlier try left, and not made at all when the old one
  does not exist. The global memory sync takes the copy as any existing folder: the files marked for it are written, the
  daemon's block in the copied `MEMORY.md` is renewed and the Clot's own lines stay, and a copy of a global memory
  that is not the Clot's own change is not taken for one (section 3). A folder that does not exist is written whole, as always.
- **Its session.** A resumed session keeps its system prompt and its working directory, so the Clot gets a new session seeded
  with a recap (`Clot.beginMove`, seed reason `move`). The recap turn runs on the old runner, in the old workspace, after the files
  are copied and before the container is swapped. `beginMove` takes the Clot's drain, so no message starts a turn on the old
  session meanwhile; messages wait in the queue. A recap that cannot be written, or a usage limit, ends the move with a message and
  changes nothing. A failure after the recap puts the old container back and the Clot stays in the new session, which is
  fine: the drain is given back and its waiting messages run. A session that has not run has nothing to recap.
- **Afterwards.** The entry has its `repoUrl`, `about` as the user wrote it. `repoOf` and the webhook routing know the
  repository, workers and merges use it, and the Clot's chat gets the onboarding checklist of a new Clot with a
  repository (the webhook and branch steps). The runtime state (`definitions`, `repoOf`, `runners`, `clots`, the
  repository routing) goes back as it was when the move fails, as for a move between repositories. The old workspace
  volume is kept, and so is the old container until the Clot has started on the new one.
