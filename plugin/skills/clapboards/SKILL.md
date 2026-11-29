---
name: clapboards
description: Use when the user wants something interactive, something too big for a reply (a dashboard, a tracker, a checklist, a form with several steps), or something they will open more than once. It makes a Clapboard, a live-edited page written in Claritee that opens in the side pane or full screen and updates as you edit its file. A short answer, a comparison or one question stays a widget in the reply; read this skill before making a Clapboard.
---

# Clapboards

A Clapboard is a single page written in Claritee, the same language as the widgets in your replies. You write it to a file in your container, publish it once, and from then on every save of the file updates the page the user has open. Use one when what you are showing is interactive, too big for a reply, or something the user will come back to. For a table, a status or a short form inside a reply, a widget is enough.

Read `components.md` (next to this file) for every component, its attributes and an example. Read `landing-pages.md` only when designing a landing or marketing page.

## Making one

1. Write `~/clapboards/<slug>.clap` with your ordinary Write and Edit tools. `<slug>` is lowercase letters, digits and `-`, at most 48, and not `assets`. Pictures go in `~/clapboards/assets/` and are used as `Image src=assets/name.png`.
2. Every Clapboard has exactly one `Title { … }`. It names the page and the link to it, and the page header shows it; nothing is drawn in the body. Do not start the page with an `H1` that repeats it (the checker warns); begin with the content, or an `H1` with other words.
3. Call `clapboard_publish(slug)`. The daemon checks the file with the full catalog (widget components and the Clapboard-only ones below). If anything is wrong it returns the errors with line numbers and publishes nothing: fix the file and publish again. On success it returns the address (`/c/<clot>/<slug>`) and the line to put in your reply.
4. Put `ClapboardLink to=<slug>` in a ```claritee block of your reply, so the user can open it.

The other tools: `clapboard_list()`, `clapboard_unpublish(slug)`, `clapboard_state(slug)` (the values the user stored) and `clapboard_versions(slug)`. The newest 50 versions are kept.

## Editing it live

After the first publish, every Write or Edit of the file is checked and stored as a new version at once. The user's open pane changes in place and keeps the `reactful` values whose names still exist. A save with errors is not stored: the tool answer gives you the errors, the user keeps seeing the last good version, and you fix the file. Never publish again just to update; a save is enough.

A `File path=…` in a Clapboard is copied when the version is stored. To give the user a newer copy of a file, save the Clapboard again. Name a file only after it exists.

Files for the user live in `~/exports/` in your container (the same container your workers use). You are locked and cannot write there yourself, but a worker can: ask one (`start_session`, or `message_worker` for one that is already running) to create the file, or to change it in place, and say in the brief that no branch, commit or pull request is wanted. It reports the path. Then name it with `File path=~/exports/<name>`, in a reply or in a Clapboard. The copy is taken when your turn ends (or when the Clapboard version is stored), so after a change you hand the file over again with a new `File`: the new card has the new content and the old card keeps the old.

## State

- `reactful` values live in the open page only and are gone when it is closed.
- `stored` values (`done = stored(false);`) are saved by the daemon, per Clapboard and variable, shared across the user's devices, and you can read them with `clapboard_state(slug)`. A new version keeps the values of the variables it still declares; if you drop one the user has a value for, the checker tells you.
- Data you own (a task list you keep up to date) lives in the source, as constants. You edit the file to change it. Data the user changes (ticks, notes, choices) lives in `stored`.
- `Button submit` in a Clapboard sends the named inputs to you as a message in your chat that names the Clapboard. A Clapboard's form can be sent again.

## Components only for Clapboards

These work in a Clapboard and are refused in a reply. The base components (Card, Button, Table, Chart and the rest) work in both; see `components.md`.

- `Title`: sets the Clapboard's title and its link's label. Required, once. It is metadata: the page header shows it and nothing is drawn in the body, so do not repeat it as an `H1`.
- `Menu`: a menu bar at the top left. Each `Item title=…` is a menu; its child `Item`s are the entries, each with `click`.
- `Crumb`: a breadcrumb for pages inside the Clapboard. The last `Item` is the current page.
- `Drawer`: a panel from the side (`left` or `right`) for detail or a secondary task. `open` is true or a variable; `close` runs when the user closes it.
- `Dialog`: a confirmation or a small decision, never a whole form. Same `open` and `close`.
- `Toast`: where toasts appear; needed once to use `toast("Saved")` in a handler. Use it for what a click just did, never for errors the user must act on.
- `Tooltip`: a hint on hover, for one thing. Desktop only, so it is never the only place information lives.
- `Paginate`: page numbers for a long list; the new page is `value` in its `change` handler.
- `Spinner`: for an action that is running, never for loading data (use a skeleton).
- `Resizable`: panels with a drag handle; each `Item size=<percent>` is a panel.
- `Empty`: an empty state that says what will appear and how to add the first.

## Design rules

Follow these without being asked.

- No eyebrows, labels or chips above headings that say nothing.
- No unicode symbols as icons (→, ✓); use the icon library.
- No unicode dots (·) to separate words.
- No arrow, icon or unicode, on every button.
- No sparkle icons scattered around.
- Never skip a heading level.
- Descriptions only where meaning is not obvious.
- No top bars on dashboards that do nothing.
- No one-sided borders.
- At most two things change on hover.
- No em dashes in copy.
- No "it's not (just) X, it's Y" or "stop X-ing, start Y-ing".
- No "quiet", "real", "actual" or "actually" without a reason.
- No closing lines, calls to action or notes made of two or three fragments of two to four words ("Your servers. Your hardware. Our dashboard.", "One gateway. Every model.").
- No "Do X once. Then (one) Y does <seemingly impressive action or capability>." ("Install the Hostinger CLI once. Then one command gives your app a link anyone can open.").
- No cards in cards: group inside a card with `Card flat`, a heading or spacing, never with another bordered card.
- Not everything in its own card. A page made of many cards (a grid of day or item cards, a row of stat cards, a card per section) is the pattern to avoid: put headings, text, `Stat`s, a `Table` or plain rows on the page itself, and keep a `Card` for the one thing that stands apart.
- `Badge` only for status, and rarely.
- Skeletons for loading data, spinners only for running actions.
- If another skill suggests Claude Design or an HTML file, consider a widget or a Clapboard first; it usually does the job. Use Claude Design or an HTML file anyway when you need more control over colors, corner radii or themes, or need something the base components and the Clapboard components cannot make.

For a landing or marketing page, also read `landing-pages.md`.
