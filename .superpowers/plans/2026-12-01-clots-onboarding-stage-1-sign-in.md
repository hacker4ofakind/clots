# Onboarding Stage 1: Claude sign-in from the web UI — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: pro-skills:executing-plans. This plan gives structure and decisions, not code. You write the implementation (TDD per task). Track tasks with the checkboxes. After all tasks, run the **Manual Verification Checklist** (or hand it to the user if they asked to do it), then fill in **Implementation Notes**.

**Goal:** One sign-in in the browser signs every Clot's container in to Claude, with no terminal step and no daemon restart.
**Specs:** `.superpowers/specs/2026-12-01-clots-onboarding-and-import-design.md`, sections 1, 2 and 3 (this stage). Sections 4 and 5 are Stages 2 and 3, planned after this one is merged.
**Architecture:** A daemon module runs `claude auth login` inside a Clot's container under a pty provided by `script`, captures the sign-in URL, and writes the user's code to its stdin. Success is judged by `hasOwnLogin`. The credentials file is then copied into every other container and into each container that starts without one, and each Clot's `SdkRunner` switches its session environment from the `.env` token to the login without a restart. The web app gets a reusable Sign-in card, shown in a dialog from a new Claude row in Settings › General. Stage 3 reuses the same card in the onboarding chat.
**Tech Stack:** Node + TypeScript daemon (`tsx`), Docker CLI, Claude Code CLI 2.1.x in the Clot image (`node:24-trixie-slim`), zod schemas in `packages/ui-api-schemas`, Next.js web app, vitest, Playwright.

## Global Constraints

- The code is never logged, stored, or put in an event. The URL is logged only as "sign-in URL captured".
- The URL reaches the UI only if it starts with `https://claude.ai/` or `https://console.anthropic.com/`. Anything else ends the login as failed.
- No URL within 30 s of the start, or no success within 10 min of the URL: the login is killed and its state becomes `failed` with "Sign-in didn't finish. Try again."
- One login at a time, install-wide. A second start while one runs returns the running one's state (same URL).
- Credentials file: `/home/clot/.claude/.credentials.json`, owned by `clot`, mode 600, written atomically (temp file in the same directory, then `mv`).
- Body-less POSTs from the web app pass `body: {}` to `api(...)`.
- No new native dependency (no `node-pty`): the pty comes from `script` inside the container (`bsdutils`, already in trixie-slim).
- User-facing strings, verbatim: card button "Sign in with Claude"; then "Open Claude" (link, new tab), field label "Paste the code", button "Finish"; success "Signed in as {email}"; General row title "Claude", states "Signed in as {email}" / "Not signed in; the Clots use the token from .env", buttons "Sign in" / "Sign in again".

## File Map

- `src/agent/claude-login.ts` (create): `ClaudeLogin`, which owns the one running login (spawn, URL capture, code write, timeouts, state) and `copyCredentials`.
- `src/agent/container.ts` (modify): `readCredentials` / `writeCredentials` helpers (docker exec, atomic write), `authStatus` (`claude auth status --json`).
- `src/agent/runner.ts` (modify): `SdkRunner.setEnv(env)` so the next sessions use a new environment.
- `src/daemon.ts` (modify): build `ClaudeLogin`; on success, copy credentials, update `ownLogins` and every runner's env; in `startClot`, copy credentials into a container that has none when a signed-in Clot exists.
- `src/ui-api/routes/claude-login.ts` (create), `src/ui-api/server.ts` (modify: register): the three routes.
- `packages/ui-api-schemas/src/index.ts` (modify): `ClaudeLoginState`, `claudeLoginCodeSchema`.
- `web/components/clots/sign-in-card.tsx` (create): the card, self-contained (fetch, poll, states).
- `web/components/clots/settings/general.tsx` (modify): the Claude section with its dialog.
- `web/e2e/fake-daemon.mts` (modify), `web/e2e/sign-in.spec.ts` (create).
- `tests/claude-login.test.ts` (create), `tests/container.test.ts` / runner tests (modify where helpers are tested today).
- `README.md` (modify: "Deploy on a server" step 5 and the `CLOT_GITHUB_TOKEN` line), `CLAUDE.md` (modify: "Planned work" drops the login note), `docs/claude-login-from-web-ui.md` (delete).

## Key Decisions & Gotchas

- **`claude auth login` exists** (probe, CLI 2.1.316: `claude auth login [--claudeai|--console|--email|--sso]`, `claude auth status --json`). It is a subcommand, not the TUI `/login`, so its output is plain lines and not a screen. Task 1 confirms what it prints in the container and whether it needs a tty. Run it as `docker exec -i -u clot -e HOME=/home/clot <container> script -qfec "claude auth login --claudeai" /dev/null`. `script -e` returns the child's exit code, and `-f` flushes output so the URL arrives as it is printed. If Task 1 shows it works without a tty, drop `script` and keep the rest.
- **The URL may be wrapped or carry ANSI codes.** Strip ANSI escape sequences and join lines before matching `https://\S+`. Some CLIs wrap long URLs at the terminal width, so set `COLUMNS=10000` in the exec's environment. Write the code followed by `\r` (a pty expects Enter as CR).
- **Success is `hasOwnLogin(container)` turning true, not the exit code alone.** Check it on process exit. Exit 0 without the file means failed. `hasOwnLogin` is sync (`execFileSync`); call it only on exit, not in a polling loop.
- **Which container signs in:** `accountClot()` if any, else `names[0]` (the first Clot). The route takes no Clot name. Stage 3 always signs in the first Clot.
- **Runner env is fixed at construction today** (`new SdkRunner({ env: sessionEnv(...) })` in `startClot`). Add `setEnv` that replaces `o.env` for sessions started afterwards. A running turn keeps its environment. The usage reading and the sweep pick the login up because they read `ownLogins` / `accountClot()` live: add each Clot to `ownLogins` as its copy lands.
- **Resumed sessions:** a resumed session spawns a new process with the runner's current env, so the switch applies at the Clot's next turn. No `/close` is needed: the environment is not part of the saved session.
- **Copying credentials:** `readCredentials(source)` is `docker exec <src> cat <file>` (the output is a string held in memory, never written to the host disk). `writeCredentials(target, json)` pipes it to `docker exec -i -u clot <target> sh -c 'umask 077 && mkdir -p ~/.claude && cat > ~/.claude/.credentials.json.tmp && mv ~/.claude/.credentials.json.tmp ~/.claude/.credentials.json'`. On login success, copy to every other running container, overwriting. A failed copy is logged per Clot and does not fail the login. That Clot keeps the `.env` token until its next start, where the start-time copy (next bullet) tries again.
- **Start-time copy:** in `startClot`, before `hasOwnLogin`, if this container has no login and `accountClot()` has one, copy it in. This one rule covers new Clots from `ClotCreator`, moved Clots (`reclone` recreates the container, but the home volume, and so the file, survives), and failed copies. Order matters: on the first daemon start, `startClot` runs in list order, so a later Clot gets the first Clot's login copied in.
- **Refresh-token spike (Task 1) gates Task 3.** If a refresh in one container invalidates the copies, the spec's fallback applies: no copying. `POST /claude-login` then takes `{ clot }`, the card takes a `clot` prop, and General lists one row per Clot. Record the result in spec 3.2 (as the design, no "changed from" note) and in Implementation Notes, then build that variant. Tasks 2 and 4–5 are unchanged apart from the per-Clot parameter.
- **Account email:** `authStatus(container)` parses `claude auth status --json`. Read the field name for the email in Task 1 and fall back to "your Claude account" if it is absent. Cache it in `ClaudeLogin` after success and at daemon start (from `accountClot()`), so `GET` does not exec on every poll.
- **Polling, not the event stream:** the card polls `GET /claude-login` every 1.5 s while the state is `starting` or `waiting`. The SSE stream carries chat events, and a sign-in is rare and short.
- **The `.env` token stays.** The host's own model calls (routing, triage, configurer) use `CLAUDE_CODE_OAUTH_TOKEN`. `sessionEnv` keeps dropping it for signed-in containers, so the login is never overridden.

## Tasks

### Task 1: Probe and spike
**Files:** none committed except `scripts/spike-claude-login.ts` (a live assumption check like the other `scripts/spike-*.ts`) and the result written into this plan's Implementation Notes and spec 3.2.
**Build:**
- In a running Clot container, run `claude auth login --claudeai` with and without `script`. Record the exact output lines (URL line, the prompt for the code, the success and failure text), whether it needs a tty, and the exit codes for success, wrong code and Ctrl-C.
- Record `claude auth status --json` output signed in and signed out.
- Spike (needs the user to sign in once, `[user-only]` for that step): sign one container in, copy the credentials into a second, run a turn in each, force a refresh (wait past the access token's `expiresAt` in the file, or edit `expiresAt` to the past in both copies), run turns in both again in either order. Pass = both keep working after either refreshes.
**Done when:** Implementation Notes hold the output samples and the spike verdict, and the spec 3.2 is updated if the verdict is a fail.
- [ ] Task 1 complete

### Task 2: `ClaudeLogin` in the daemon
**Files:** `src/agent/claude-login.ts`, `src/agent/container.ts`, `tests/claude-login.test.ts`
**Interfaces:**
- Produces:
  ```ts
  type LoginState =
    | { state: "signed-out" }
    | { state: "starting" }
    | { state: "waiting"; url: string }        // URL captured, code not yet accepted
    | { state: "checking" }                    // code written, waiting for the process to exit
    | { state: "signed-in"; email: string }
    | { state: "failed"; error: string };
  class ClaudeLogin {
    constructor(o: { spawn: (container: string) => LoginProcess; hasLogin: (container: string) => boolean;
                     email: (container: string) => Promise<string | undefined>; onSignedIn: (container: string) => Promise<void>;
                     now?: () => number; timeouts?: { urlMs: number; finishMs: number } });
    state(): LoginState;
    start(container: string): LoginState;          // idempotent while one runs
    submitCode(code: string): LoginState;          // error state if not "waiting"
    markSignedIn(email: string): void;             // daemon start, when accountClot() exists
  }
  interface LoginProcess { stdout: NodeJS.ReadableStream; stdin: NodeJS.WritableStream; kill(): void; onExit(cb: (code: number | null) => void): void }
  readCredentials(container: string): Promise<string>;
  writeCredentials(container: string, json: string): Promise<void>;
  authStatus(container: string): Promise<{ email?: string }>;
  ```
**Build:**
- The spawn function is injected, so tests drive a fake process. The real one uses the command from Key Decisions.
- URL extraction is a pure exported function (`extractLoginUrl(buffer): string | undefined`): ANSI strip, line join, allowed prefixes only.
- On exit: `hasLogin` true → `onSignedIn(container)` → `email` → `signed-in`. Otherwise `failed` with the CLI's last non-empty line when it is short (≤ 200 chars) and not the code, else the generic message.
- After `failed` or `signed-in`, `start` begins a new login.
**Tests (behaviours):**
- Given output with ANSI codes and a URL wrapped over two lines, then `waiting` with the joined URL.
- Given a URL on another host, then `failed` and the process is killed.
- Given no URL within `urlMs`, then `failed` with "Sign-in didn't finish. Try again." and the process killed. The same for `finishMs` after the URL.
- `submitCode("abc")` writes `abc\r` to stdin and moves to `checking`. In any state but `waiting` it returns `failed`-shaped feedback without writing.
- Exit 0 with `hasLogin` false gives `failed`. Exit with `hasLogin` true calls `onSignedIn` once, then `signed-in` with the email, or "your Claude account" when `email` is undefined.
- A second `start` while `waiting` spawns nothing and returns the same URL.
- The code never appears in any logged string (spy on `console`).
**Done when:** `pnpm exec vitest run tests/claude-login.test.ts` passes and `pnpm run typecheck` is clean.
- [ ] Task 2 complete

### Task 3: Sharing the login and switching the sessions
**Files:** `src/daemon.ts`, `src/agent/runner.ts`, runner and daemon-helper tests
**Interfaces:**
- Consumes: `ClaudeLogin`, `readCredentials`, `writeCredentials`, `authStatus`, `hasOwnLogin`, `sessionEnv`.
- Produces: `SdkRunner.setEnv(env: Record<string, string>): void`. An exported pure helper `copyTargets(names, source, running): string[]` (every running Clot but the source), so the fan-out is testable.
**Build:**
- `onSignedIn(container)`: read the credentials once, write them to each target (in parallel, each failure logged as `[<clot>] could not copy the Claude login: …`), and for the source and every target that succeeded, add the Clot to `ownLogins` and call `runner.setEnv(sessionEnv({ …, ownLogin: true }))`.
- `startClot`: the start-time copy from Key Decisions, before the existing `hasOwnLogin` line. The existing log line stays accurate.
- At daemon start, after the Clots have started, `markSignedIn` with `authStatus(accountClot())` when one exists.
- If Task 1's spike failed: no fan-out and no start-time copy. `onSignedIn` updates only the signing-in Clot.
**Tests (behaviours):**
- `setEnv` applies to the next `run`'s spawned env and not to one already running (check the env passed to `makeSpawn` in the existing runner test harness).
- `copyTargets` excludes the source and Clots that are not running.
- With a fake exec layer: a failed write for one Clot leaves the others signed in, and that Clot stays on the token.
- The start-time copy runs only when the container has no login and a signed-in Clot exists.
**Done when:** `pnpm test` and `pnpm run typecheck` pass.
- [ ] Task 3 complete

### Task 4: UI API routes
**Files:** `src/ui-api/routes/claude-login.ts`, `src/ui-api/server.ts`, `packages/ui-api-schemas/src/index.ts`, a route test beside the existing route tests
**Interfaces:**
- Produces:
  - `GET /claude-login` → `ClaudeLoginState` (the `LoginState` union above, as a zod discriminated union).
  - `POST /claude-login` (body `{}`) → `ClaudeLoginState`; starts or returns the running login. With no Clot running at all: 409 `{ error: "No Clot is running yet." }`.
  - `POST /claude-login/code` body `{ code: string }` (1–2000 chars, trimmed) → `ClaudeLoginState`.
**Build:** Register like the other route files. The code is validated by `claudeLoginCodeSchema` and passed straight to `submitCode`. The request body is not logged by the route layer (check how `server.ts` logs bodies and exclude this path if it does).
**Tests (behaviours):** each route's success shape. 415 without a JSON body on POST. 400 for an empty code. 409 when no Clot is running. The code is absent from the server's logs.
**Done when:** the route tests, `pnpm test` and `pnpm run typecheck` pass.
- [ ] Task 4 complete

### Task 5: Sign-in card and the General row
**Files:** `web/components/clots/sign-in-card.tsx`, `web/components/clots/settings/general.tsx`, `web/e2e/fake-daemon.mts`, `web/e2e/sign-in.spec.ts`, Claude Design canvas
**Interfaces:**
- Consumes: the Task 4 routes through `web/lib/api-client.ts` (`/api/d/claude-login`).
- Produces: `<SignInCard onSignedIn?: (email: string) => void />` (Stage 3 places it in the chat).
**Build:**
- The card renders each state:
  - `signed-out` / `failed`: "Sign in with Claude", plus the error text for `failed`.
  - `starting`: a spinner.
  - `waiting`: "Open Claude" (`<a target="_blank" rel="noopener noreferrer">`) and "Paste the code" with "Finish", which is disabled while the field is empty.
  - `checking`: a spinner.
  - `signed-in`: "Signed in as {email}".
- It polls only in `starting`, `waiting` and `checking`. The code field clears after Finish. Use the existing shadcn `Button`/`Input` and the card styling of `onboarding-card.tsx`.
- General gets a "Claude" `Section` above "Clots": the state line and a button ("Sign in" / "Sign in again") that opens a dialog holding the card. The dialog closes 1 s after `onSignedIn` and the row refreshes.
- The fake daemon gets a scripted login: start → `waiting` with `https://claude.ai/oauth/authorize?fake=1`; code `good` → `signed-in` as `owner@example.com`; any other code → `failed` with "Sign-in didn't finish. Try again."
- Add the Claude row and the card's states to the "Clots Web UI" canvas (https://claude.ai/artifact/6cEazNWMA5h7eiTedSTuZw). The design system needs no change.
**Tests (behaviours, e2e):**
- General shows "Not signed in; the Clots use the token from .env" and "Sign in". The dialog goes through Open Claude (href is the fake URL, target `_blank`), the code `good`, then "Signed in as owner@example.com", and the row then reads "Sign in again".
- A wrong code shows the failure text and "Sign in with Claude" again.
- Finish is disabled with an empty field.
**Done when:** `pnpm --filter web run typecheck`, `pnpm --filter web run lint`, `pnpm --filter web run test` and `pnpm run test:e2e sign-in` pass.
- [ ] Task 5 complete

### Task 6: Docs
**Files:** `README.md`, `CLAUDE.md`, `docs/claude-login-from-web-ui.md`
**Build:**
- README "Deploy on a server":
  - Step 5 becomes "Open `https://clots.<tailnet>.ts.net:8443` and sign in to Claude in Settings › General. One sign-in covers every Clot."
  - The old step 6 merges into it.
  - The `.env` block is unchanged in this stage. `CLOT_GITHUB_TOKEN` becomes optional only in Stage 3.
  - In "Settings", mention the Claude row.
- CLAUDE.md:
  - Remove the login note from "Planned work".
  - Add one sentence under Architecture: "**Claude sign-in.** `src/agent/claude-login.ts` runs `claude auth login` in the first Clot's container under `script`, and the credentials are copied into every container (and at each start into one without them); `SdkRunner.setEnv` moves sessions off the `.env` token."
- Delete the docs note.
- Run the working-standards Documentation sync checklist and record the result.
**Done when:** the diff reads right, and the stage's single commit is made with everything passing (`pnpm test`, both typechecks, lint, web tests, e2e `sign-in`).
- [ ] Task 6 complete

## Manual Verification Checklist

**Shared setup:** Docker Desktop running (`docker info` succeeds). `.env` with `CLAUDE_CODE_OAUTH_TOKEN`, `CLOT_GITHUB_TOKEN`, `GITHUB_WEBHOOK_SECRET`, `CLOTS_UI_DEV_OWNER`, `CLOTS_UI_DEV_HOST=localhost`. `clots.config.json` with two Clots (`Home` without a repository, `Test` with the test repository). Their containers have no login: `docker exec clot-<name> rm -f /home/clot/.claude/.credentials.json`, done by the executor on the dev install only. Then `pnpm run daemon` and, with `CLOTS_DAEMON_URL=http://127.0.0.1:8788`, `pnpm run web`. Open `http://localhost:3000/settings/general`.

#### MV-1: Signed-out state is shown
- **Setup:** none.
- **Steps:** open Settings › General.
- **Expected:** a "Claude" section reads "Not signed in; the Clots use the token from .env" with a "Sign in" button. The daemon log says `signing in with the token from .env` for both Clots.
- **How the executor runs it:** Playwright on the dev server.

#### MV-2: A real sign-in covers every Clot
- **Setup:** MV-1.
- **Steps:** press Sign in, then "Sign in with Claude", then "Open Claude". Sign in to claude.ai in the new tab and copy the code. Paste it in "Paste the code" and press Finish.
- **Expected:** "Signed in as {your email}", the dialog closes, and the row reads "Sign in again". `docker exec clot-home test -s /home/clot/.claude/.credentials.json && docker exec clot-test test -s /home/clot/.claude/.credentials.json` exits 0. `docker exec clot-test stat -c '%U %a' /home/clot/.claude/.credentials.json` prints `clot 600`. The daemon log has no code.
- **How the executor runs it:** `[user-only]` for the claude.ai sign-in (a real account and a browser login). The executor does the rest.

#### MV-3: Sessions switch without a restart
- **Setup:** MV-2, daemon not restarted.
- **Steps:** send `/effort low what is 2+2` in Test's chat.
- **Expected:** a reply. `docker exec clot-test sh -c 'cat /proc/$(pgrep -n -f "claude")/environ | tr "\0" "\n" | grep -c CLAUDE_CODE_OAUTH_TOKEN'` prints `0` while the turn runs.
- **How the executor runs it:** Playwright + shell.

#### MV-4: A new Clot gets the login at creation
- **Setup:** MV-2.
- **Steps:** create a Clot "Spare" with no repository through New Clot. Wait for it to start.
- **Expected:** the daemon log says `[Spare] signing in with the container's own login`. Its credentials file exists.
- **How the executor runs it:** Playwright + shell.

#### MV-5: Survives a daemon restart
- **Setup:** MV-2.
- **Steps:** stop the daemon (kill what listens on 8787) and start it again. Reload General.
- **Expected:** "Signed in as {email}" with no new sign-in. Every Clot logs the container's own login.
- **How the executor runs it:** shell + Playwright.

#### MV-6: Wrong code
- **Setup:** signed out (remove the credentials files as in Shared setup and restart the daemon).
- **Steps:** Sign in, then "Sign in with Claude", then paste `not-a-code`, then Finish.
- **Expected:** the card shows the failure text and "Sign in with Claude" again. No credentials file is created.
- **How the executor runs it:** Playwright (no real sign-in needed: the URL is captured, the code is wrong).

#### MV-7: Abandoned sign-in times out
- **Setup:** signed out. Start the daemon with the finish timeout shortened through the test-only constructor option, or wait 10 min.
- **Steps:** "Sign in with Claude", then do nothing.
- **Expected:** after the timeout, "Sign-in didn't finish. Try again.", and no `claude auth login` process left: `docker exec clot-home pgrep -f "auth login"` exits 1.
- **How the executor runs it:** shell + Playwright.

#### MV-8: Two tabs share one login
- **Setup:** signed out.
- **Steps:** open General in two tabs and press "Sign in with Claude" in both.
- **Expected:** both show the same "Open Claude" URL. Only one `claude auth login` process runs in the container.
- **How the executor runs it:** Playwright.

#### MV-9: Regression: the usage meter uses the login
- **Setup:** MV-2.
- **Steps:** open the five-hour usage display (where it shows today), after one turn.
- **Expected:** it reads the account's usage. The startup log line "no container has a claude.ai login" does not appear after a restart.
- **How the executor runs it:** Playwright + log check.

## Out of Scope

- The importer, Skills and plugins page, and the onboarding chat (Stages 2 and 3).
- Writing `CLOT_GITHUB_TOKEN` from the UI (Stage 3).
- Removing `CLAUDE_CODE_OAUTH_TOKEN` from `.env`.
- Signing out from the UI.

## Implementation Notes

_Filled in by the executor: deviations and why, changed names/interfaces, surprises, notes for the next stage's planner._
