# Cloud Computer: decisions so far

These are the decisions, with their reasons and the options rejected, from a brainstorm on the "Cloud" Computer. They are not a spec. They are the basis a spec will be written from once the work starts, so a decision here can still be reopened.


Brainstormed 2026-11-27, before stage 4b was built. The computer comes after the first five stages and builds on stage 5 (browser and live view). When the spec is written, treat everything below as decided unless the project owner reopens it; only the open questions at the end remain. Parent spec: `.superpowers/specs/2026-10-10-clots-design.md` (§10 "The Clot's computer" currently says native desktop apps are out of scope; this feature changes that).

## Goal and framing
- "Cloud" in quotes: self-hosted on the user's Pi or a bigger future machine, but remote when used from phone or laptop.
- The user's end goal: Clots can do anything a person can do on a computer, so the user checks in on projects and SaaS startups about once a week. Out of scope for now: logins, captchas and 2FA (a credentials feature comes after this; captchas and 2FA maybe later).
- Inspirations: Grok Bot (SpaceXSI; many specialist bots per company, e.g. "Graphite Marketer", "Graphite Sales", "Graphite Dev", all sharing one computer with separate views) and Rakazo (a computer per agent). Clots are one per project, more like separate companies than coworkers, so they follow Rakazo here.
- A real desktop, not an emulator. Debian-based.

## Architecture
- **One computer per Clot**: the desktop goes into the Clot's existing container (spec §10 already gives each Clot a container with a repo clone and Chromium). Reasons: keeps §10's isolation rule; a shared desktop would share the home folder, keyring and browser logins across Clots, and one crash would take down every Clot's computer. The memory cost is handled by starting the desktop on demand and stopping it when idle, like the browser.
- **Docker, not VMs**: VMs would add a second hosting model next to the containers, with slower boots and more RAM, for little gain.
- **Pick the objectively better design, not what fits the 8 GB Pi**; a bigger machine is coming.
- **Desktop environment: XFCE on X11, made to look like GNOME.** GNOME itself was rejected: GNOME 49 removed the X11 session by default and GNOME 50 removes X11 from mutter, so GNOME is Wayland-only. That breaks xdotool, a full GNOME session wants systemd and logind (which means loosening the container's isolation), and most computer-use stacks assume X11.
- **Theme**: an Adwaita-based GTK theme recoloured to the Clots design system (tokens, Rethink Sans as the system font, Red Hat Mono in the terminal); picom for rounded corners and soft shadows; the wallpaper from the design system. The user's aim: Linux has historically looked dated, and this should look modern.
- **libadwaita apps** (GTK4) ignore custom GTK themes, but take named colours (`window_bg_color`, `accent_bg_color`, `headerbar_bg_color`, …) from `~/.config/gtk-4.0/gtk.css`, so they are recoloured by overriding about 20 names. Fonts come from XFCE's settings.
- **No GPU** in the container: set `GSK_RENDERER=cairo` in the desktop session so GTK4 apps don't try OpenGL.
- **No top bar at all**, not even a clock (the user removed it from the mockup).
- **Bottom dock only**, floating: app icons plus a dot for open apps, no window titles, no window buttons. Built with xfce4-panel's Docklike plugin.
- **Window title bars close-only**, GNOME style: a centred title and one round close button, no minimise or maximise. libadwaita apps draw their own header bars; set XFCE's window manager button layout to close-only so Chromium and others match.

## Apps
- **File manager: Nautilus.** The user prefers its looks; it's recoloured through the libadwaita named colours. It has tabs, an editable path bar, a details view with columns, search and "Open in Terminal". It lacks split view, bulk rename and custom actions, but the Clot rarely needs power features in a file manager (it uses the shell), and the user only sees it through the live view.
  - Thunar rejected: it follows the GTK3 theme, but its toolbar layout looks dated.
  - Dolphin rejected: Qt needs a separate theme engine, pulls in much of KDE, and never quite matches the GTK apps.
- **Terminal: Ptyxis.** libadwaita, so the same colour overrides apply; custom palettes (a Clots palette with Red Hat Mono); tabs in the header bar; built for containers; GNOME's and Ubuntu's (25.10) default. It draws with VTE on the CPU. Check that Debian 13 packages it.
  - Ghostty, Alacritty and Kitty rejected: they need OpenGL and would fall back to software rendering on the Pi's CPU just to draw text.
  - Terminator and Xfce Terminal rejected: they look old.
- **Browser: Chromium** (from stage 5).
- **Light GUI extras**: Mousepad (text editor) and Ristretto (image viewer).
- **Dock icons in the mockup**: the real Nautilus, Ptyxis (a leafy green square with a white ">") and Chromium icons, uploaded by the user, at 48 px in 60 px slots; Chromium is drawn at 42 px because its circle fills its whole square.

## The Clot's control
- **MCP server in the container**, with exactly the action set of Anthropic's computer-use tool (screenshot, left/right/middle/double/triple click, drag, scroll, type, key, hold_key, zoom, wait, mouse move), because Claude models are trained on it. Implemented with xdotool (scrolling is mouse buttons 4–7) and xclip for the clipboard.
- **Screen 1280×800**, the mockup's size; accuracy drops at high resolutions.
- **The click tool takes a short `target` description** from the Clot ("the search box"); it makes the activity rows and the logs readable, and Teach recordings too.
- **Playwright drives a headed Chromium** on the same desktop and profile, not a headless one. Benefits:
  - one live view instead of a browser view plus a computer view;
  - the Clot switches between DOM tools and pixel clicking on one browser;
  - the user takes over logins in the same window.

  Browser use starts the desktop.
- **Consequence for stage 5**: build its live view as headed Chromium on a virtual display with KasmVNC from the start, so the computer later only adds a desktop and nothing gets thrown away.
- **Workers share one screen per Clot**: one Chromium (it locks its profile folder, so two instances can't share the logged-in profile, which rules out a screen per worker). Playwright work runs in parallel, one tab per worker, because CDP doesn't need focus. Pixel control is a lease held by one worker at a time; the others queue, and the activity list shows who holds it.
- **Bash mirroring**: no re-running commands in a terminal (they would run twice, and background or parallel commands break). Instead, a hook logs each command and its output, and a read-only "Activity" terminal window tails the log, only while the desktop is already running; never start the desktop for it. Low priority, mostly eye candy.
- **General computer-use skill** (in the plugin, like the Clapboards skill). Core rules:
  - prefer the shell or DOM over pixels;
  - screenshot after every action;
  - prefer keyboard shortcuts;
  - zoom before clicking small targets;
  - only when to ask (see Permissions).

## When to use the computer
- Only for apps or tasks with no Composio toolkit, or that need a real GUI.
- **The user asks to use the computer, and a toolkit exists**: the Clot asks first, with "proceed on the computer" as its recommended pick (the user may have chosen deliberately, but sometimes forgets what is connected).
- **The task needs a GUI, and Composio has a toolkit not yet set up**: the Clot asks, recommending setting up the toolkit.
- **Composio has no toolkit for the app at all**: no question, just use the computer.
- **The answer sticks per app** ("PostHog: always use the computer"), saved in the Clot's memory, so it doesn't ask every time.

## Permissions
- No asking on every click or app open. Anything that only affects the sandbox is free: clicking, opening apps, installing packages.
- Ask only for actions that leave the sandbox through the user's accounts: sending, posting, buying, deleting, irreversible submits. That's the same line the existing approval system draws for `curl`; reuse it (the Haiku/Sonnet checker).

## User intervention
- View-only by default (avoids stray taps); a "Take over" button anytime.
- While the user has control, the computer tools return "user has control" instead of acting.
- "Give back" sends the Clot a note: "the user did things; take a fresh screenshot".
- The Clot can request a takeover with a "your turn" tool (logins, captchas, 2FA); same mechanism.

## Live view and UI
- **KasmVNC**: the user remembers noVNC showing a banner; KasmVNC also streams with less bandwidth and resizes better. Its websocket goes through the web app → daemon → container proxy path (the web app's browser never calls the daemon), not a port published from the container.
- **No live view on mobile.** The phone sees the activity list in the chat. Optional cheap extra: a "latest screenshot" thumbnail refreshed after each action.
- **Gap to note**: takeovers (logins, 2FA) need the user at a laptop until credentials work exists.
- **Desktop**: the computer opens in the side pane (4a section 7). The chat header gets a monitor button ("Minimise computer") beside Info and Clapboards, and the chat shows activity rows ("Opened Terminal", "Typed echo hello", "Clicked the search box", with the current action in the highlight colour).
- **A Clapboard opened while the computer is in the pane replaces it**; no tabs. The pane is deliberately minimal for maximum content area, and the user can switch back.
- **Mockup**: the "Computer use" artboard on the Planned page of the Web UI canvas (in the project's Web UI design canvas) is now a faithful reference, not a wireframe. The dock is frosted light glass with a soft shadow (the old dark dock had no contrast). Example window titles: "Google - Chromium" and "user@clot: ~".

## Files
- **Uploads**: a file the user uploads goes to `~/Uploads` in that Clot's container, and the Clot gets a note with the path alongside the message.
- **Files out**: no Outbox folder (an extra copy step). The `File` Claritee component, already added to the 4b spec and plan (§5.1), does this: the Stop hook copies named files out at the end of the turn. Adjacent `File`s share one card with divided rows. Design: the "File card" artboard on the Pieces page.

## Installing software and persistence
- **Passwordless sudo** in the container. Root can't escape an unprivileged container. The real risk is the Clot editing its own guardrails (hooks, approval checks, Claude settings), so every guardrail file is a read-only mount from outside; Docker drops the right to remount by default, so even root can't undo it.
- **`install(cmd)` tool, not `persistent(cmd)`**: it takes a full shell install command (apt, flatpak, npm, custom install scripts), runs it now and records it for replay. Arbitrary recorded commands (editing /etc/hosts, deleting files) could break a later rebuild; install commands are safe to repeat.
- **The Haiku checker's job** is to admit only headless, repeatable installs to the replay list. It doesn't guard sudo; sudo is open anyway.
- **Headless by construction**: the tool runs with stdin closed, `DEBIAN_FRONTEND=noninteractive` and a timeout, so a command waiting for "Y/n" fails at once with the reason instead of hanging. The Clot is also told commands must be non-interactive.
- **`/home` persists per Clot** (a volume).
- **Replay**: the daemon records the container ID after a successful replay. When it starts a Clot's container and the ID differs (rebuild or recreation, which both lose the writable layer), it replays the list in order before the Clot gets work. The record lives in the daemon's data folder, out of reach of the Clot's sudo (a marker file inside the container could be forged). Replay continues past failures and gives the Clot one note listing what failed. Installs that land in /home are replayed harmlessly.

## Pre-installed tools (image for arm64 and x64, so keep it lean)
- **Languages and dev**: git, gh, build-essential, make, Node LTS with pnpm, Bun, Python with uv, Go.
- **Command line**: jq, yq, ripgrep, fd, curl, wget, zip/unzip, rsync, tree, tmux, htop, openssh-client, gnupg, shellcheck.
- **Data clients**: sqlite3, psql (postgresql-client), redis-tools.
- **Documents and media**: poppler-utils, ffmpeg (needed for Teach recordings), ImageMagick, xclip.
- **Apps**: Nautilus, Ptyxis, Chromium, Mousepad, Ristretto.
- **Via `install`, not in the image**: Rust (about 1 GB), Java, LibreOffice, VS Code.

## Teach a skill (also for the browser)
- The user does a task while it records; the Clot turns it into a skill for that exact task. This complements the general computer-use skill.
- **Record meaningful events, not raw coordinates or keystrokes**:
  - In the browser: Playwright codegen's recorder (selectors, URLs, filled values).
  - On the desktop: at each click, read the accessibility tree (AT-SPI) for the widget's role and name and the window title, plus a cropped screenshot around the click.
  - Merge keystrokes into typed strings, and redact anything typed into a password field (both AT-SPI and the DOM identify them).
- **Video is only a fallback**, for steps the events don't explain (Claude models can't watch video).
- **The skill captures intent and parameters**, not a literal replay; the Clot does one dry run while the user watches before saving it.
- **Later, with voice mode**: the user narrates while recording, transcribed with timestamps that line up with the steps.

## Still open
- Docker inside the container, so Clots can run project databases during tests: Docker-in-Docker vs a mounted socket (the socket means control of the host). A separate discussion.
- Whether Ptyxis is in Debian 13's repositories (verify).
- Whether to add the mobile "latest screenshot" thumbnail.
- The exact idle timeout before the desktop stops.

## Settled since, in the stage 5 spec (2026-11-29)
`.superpowers/specs/2026-11-29-clots-stage-5-browser-live-view-design.md` supersedes the browser parts above where they differ:
- Browser tools are **daemon tools** on `playwright-core` (not an in-container MCP); Chromium stays in the Clot's own container (user rejected a browser sidecar: local testing, plumbing, and the computer's features need one container), so click checks are guidance, a stated risk.
- The "your turn" tool is `ask_for_computer_intervention(instruction)`; the instruction shows in the live view's frame with a Done button.
- The browser-only live view has a frame drawn by the web app (tabs labelled by worker, user picks the tab, no auto-follow); Chromium runs in kiosk mode.
- Teach for the browser records events only, no video; skills kept by the daemon in `data/skills/`, per Clot or for all Clots.
- The stream is **TigerVNC (`Xvnc`) with noVNC's viewer**, not KasmVNC (chosen 2026-11-29 after the stage 5 review): no iframe or vendored client, and the daemon's relay enforces view-only by dropping input messages. Same appearance; only KasmVNC's graceful quality drop on slow links is lost. The Cloud Computer should reuse this stack.
