# Onboarding Stage 1: Claude sign-in from the web UI — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: pro-skills:executing-plans. This plan gives structure and decisions, not code. You write the implementation (TDD per task). Track tasks with the checkboxes. After all tasks, run the **Manual Verification Checklist** (or hand it to the user if they asked to do it), then fill in **Implementation Notes**.

**Goal:** Each Clot signs in to Claude from the browser (open Claude, paste the code), with no terminal step and no daemon restart. A dead login falls back to the `.env` token.
**Specs:** `.superpowers/specs/2026-12-01-clots-onboarding-and-import-design.md`, sections 1, 2 and 3 (this stage). Sections 4 and 5 are Stages 2 and 3, planned after this one is merged.
**Architecture:** `ClaudeLogin` runs `claude auth login` inside one Clot's container under a pty from `script`, signing in to a fresh config folder per attempt. It captures the URL and writes the user's code to stdin. On a clean exit with valid credentials it moves the file into place. `claude-account.ts` then updates `ownLogins` and that Clot's `SdkRunner` env, and watches turns for auth failures so it can fall back to the token. The web app gets a per-Clot Sign-in card, used in Settings › General (one row per Clot) and in each Clot's setup checklist. Stage 3 reuses the card in the onboarding chat.
**Tech Stack:** Node + TypeScript daemon (`tsx`), Docker CLI, Claude Code CLI 2.1.x in the Clot image (`node:24-trixie-slim`), zod in `packages/ui-api-schemas`, Next.js, vitest, Playwright.

## Global Constraints

- One login per Clot. Credentials are never copied between containers.
- The code is never logged, stored, or put in an event. After `submitCode` the output buffer is dropped (the pty echoes the code). The URL is logged only as "sign-in URL captured".
- The URL reaches the UI only if it starts with `https://claude.ai/` or `https://console.anthropic.com/`. Anything else ends the attempt as failed.
- Timeouts: no URL within 30 s, or no success within 10 min of the URL, ends the attempt: "Sign-in didn't finish. Try again." `checking` lasts at most 60 s. Every other `docker exec` here has a 20 s timeout.
- A rejected code: "That code didn't work. Start over and try again."
- One attempt per Clot at a time. A second start for the same Clot returns the running one.
- Credentials file: `/home/clot/.claude/.credentials.json`, owner `clot`, mode 600, replaced atomically (`mv` from the attempt folder, which is on the same volume).
- Body-less POSTs from the web app pass `body: {}` to `api(...)`.
- No new native dependency: the pty comes from `script` (`bsdutils`, already in trixie-slim).
- User-facing strings, verbatim:
  - Card: "Sign in with Claude", "Open Claude", "Paste the code", "Finish", "Start over", "Starting sign-in…", "Checking the code…", "Signed in as {email}".
  - Request errors: "Couldn't reach Clots. Check your connection." with "Try again".
  - Dialog: title "Sign in {Clot} to Claude". Closing it during an attempt asks "Stop signing in?".
  - General section "Claude", one row per Clot: "Signed in as {email}" / "Sign-in expired" / "Not signed in (uses the server's token)", with buttons "Sign in" / "Sign in again".
  - Checklist step title: "Sign in to Claude".
  - Dead-login chat post: "My Claude sign-in stopped working. Sign in again in Settings › General."

## File Map

- `src/agent/claude-login.ts` (create): `ClaudeLogin` (one attempt per Clot: spawn, URL capture, code write, bounds, state), `extractLoginUrl`.
- `src/agent/claude-account.ts` (create): `ClaudeAccounts`, which holds the per-Clot account state, `onSignedIn`, the dead-login fallback and the cached `authStatus`, with injected deps.
- `src/agent/container.ts` (modify): `authStatus(container)`, `killLoginProcesses(container)`, `moveAttemptCredentials(container, attempt)`, `removeAttemptFolder(container, attempt)`. Each `docker exec` gets a 20 s timeout.
- `src/agent/runner.ts` (modify): `SdkRunner.setEnv(env)`, and an `onAuthError` callback fired when a turn or one-off ends in an auth error.
- `src/agent/command-check.ts`, `src/agent/worker-guard.ts` (modify): refuse the credentials paths.
- `src/onboarding/checklist.ts` (modify): the `claude` step.
- `src/daemon.ts` (modify): wiring only (construct, register routes, sweep per-run account lookup, checklist dep).
- `src/ui-api/routes/claude-login.ts` (create): the routes, registered from `daemon.ts` beside the other `register*Routes` calls.
- `packages/ui-api-schemas/src/index.ts` (modify): `ClaudeAccountState`, `ClaudeLoginAttempt`, `ClaudeLoginStatus`, `claudeLoginCodeSchema`.
- `web/app/api/d/[...path]/route.ts` (modify): `"claude-login"` in `AREAS`.
- `web/components/clots/sign-in-card.tsx` (create), `web/components/clots/settings/claude-rows.tsx` (create), `web/components/clots/settings/general.tsx` (modify: place the section), `web/components/clots/onboarding-card.tsx` (modify: the new step).
- `web/e2e/fake-claude-login.mts` (create), `web/e2e/fake-daemon.mts` (modify: mount it), `web/e2e/sign-in.spec.ts` (create).
- `tests/claude-login.test.ts`, `tests/claude-account.test.ts` (create). Existing checklist, command-check, worker-guard and runner tests (modify). `tests/fixtures/claude-login/*.txt` (Task 1 captures).
- `scripts/spike-claude-login.ts` (create): a re-runnable live check of the CLI's output against the fixtures.
- `README.md`, `CLAUDE.md` (modify); `docs/claude-login-from-web-ui.md` (delete).

## Key Decisions & Gotchas

- **The command.** Run `docker exec -i -u clot -e HOME=/home/clot -e CLAUDE_CONFIG_DIR=/home/clot/.claude-login-<attempt> <container> script -qfec "stty cols 10000; claude auth login --claudeai" /dev/null`.
  - `script -e` returns the child's exit code, and `-f` flushes output so the URL arrives as printed.
  - `stty cols` sizes the pty so the URL never wraps. `COLUMNS` doesn't size a pty.
  - Task 1 confirms that `CLAUDE_CONFIG_DIR` moves both `.credentials.json` and the account file (`.claude.json`) into the attempt folder. If it doesn't, use a temp `HOME` instead.
  - If Task 1 shows the CLI needs no tty, drop `script` but keep the `stty`-free form.
- **Success is exit 0 plus a valid file in the attempt folder.** The file must be non-empty, parse as JSON, and hold an OAuth access token and refresh token (Task 1 records the shape). Only then does `moveAttemptCredentials` `mv` it over the live file (and the account file, if it lives there), and `onSignedIn` runs. On every exit path the attempt folder is removed. This is what keeps a wrong code on "Sign in again" from passing on the old file, and keeps an abandoned retry from clearing a working login.
- **URL capture.**
  - Keep one buffer per attempt, capped at 64 KB, with ANSI escapes and `\r` stripped.
  - Re-run `extractLoginUrl` over the whole buffer on each chunk. It accepts a match only once whitespace follows it, so a half-arrived URL is never taken.
  - Task 1's real captures are the test fixtures, and `scripts/spike-claude-login.ts` re-checks them against the live CLI after a CLI bump. The image installs an unpinned CLI.
- **A rejected code.** Task 1 records what the CLI does: exit non-zero, or prompt again. A known re-prompt or error line seen after the code means `failed` with "That code didn't work. Start over and try again." Any other ending uses the generic text. The failure message comes from that fixed list, never from raw CLI output, which may hold the echoed code.
- **Killing.** `kill()` ends the `docker exec` and runs `killLoginProcesses(container)` (`pkill -f "claude auth login"`), because killing the client leaves the process running inside, as `killSession` already knows. `start()` runs the same pkill first, which clears what a crashed daemon left.
- **State: account and attempt kept apart.**
  - `account` is what General shows. `attempt` is what the card shows.
  - A failed retry never changes `account`.
  - The card opened for a signed-in Clot starts at "Sign in with Claude" with "Signed in as …" above it.
- **Runner env.** `SdkRunner` keeps `o.env` from construction (`startClot` sets `sessionEnv(...)`). `setEnv` replaces it for sessions started afterwards. Each turn spawns a new process (`runner.ts` resumes by spawning), so the switch applies at the Clot's next turn, with no `/close`. `runOneOff` and `readUsage` read `this.o.env` too, so they follow.
- **Dead-login fallback.** `onAuthError` fires when a main turn or one-off fails with an auth error. Task 1 records the exact error text for an expired or revoked login: a 401, `invalid_grant`, or "OAuth token has expired". `ClaudeAccounts` then:
  - removes the Clot from `ownLogins`;
  - calls `setEnv(sessionEnv({ ownLogin: false }))`;
  - sets `account = "expired"`;
  - posts the dead-login message once in that Clot's chat, through the same post path daemon notices use.

  It does not retry the failed turn. The next turn uses the token. `GET` re-runs `authStatus` when the cached value is older than 10 minutes, and a recovered login (`loggedIn` true) clears `expired`.
- **`hasOwnLogin` still decides the state at start.** On top of it, `startClot` reads `authStatus` in the background (not awaited) to fill the email. A file that exists but whose status says logged out marks the Clot `expired` and puts it on the token.
- **The sweep.** `src/daemon.ts:1285` captures `sweepAccount = accountClot()` once, and `Sweeper` (`src/sweep.ts:162`) never runs without `run`. Pass a `run` that resolves `accountClot()` on each call and returns the sweeper's skip result when there is none. Check `onLimit` and any other startup capture of the account the same way. The usage meter already reads it live (`daemon.ts:262`).
- **Credentials are off-limits to sessions.** `lockDecision` (`src/agent/command-check.ts`) and `worker-guard.ts` refuse these paths:
  - `.credentials.json` anywhere under `/home/clot/.claude` (and `~/.claude`), and `/home/clot/.claude-login-*`;
  - for `Read`, `Grep`, `Glob`, and Bash commands naming them (`cat`, `head`, `tail`, `less`, `base64`, `cp`, `xxd`, `od`, `strings`).

  This is defence in depth, not a sandbox. Say so in a comment.
- **Web proxy.** Add `"claude-login"` to `AREAS` in `web/app/api/d/[...path]/route.ts`, or every call 404s.
- **Buttons inside General's `<form>`.** `web/components/ui/button.tsx` sets no default `type`, so every new button in General gets `type="button"`. The card has no `<form>`: Enter in the code field calls Finish. React bubbles `submit` through portals, so a form in the dialog would also save General.
- **Polling, not the event stream.** The card polls `GET /claude-login/<clot>` every 1.5 s in `starting`, `waiting` and `checking`. It resumes polling on `visibilitychange` (the pattern in `onboarding-card.tsx:77-90`). Late poll results for an older attempt are ignored (each attempt has an id).
- **The checklist step.** `checklist()` gets `signedIn: boolean` and returns `{ id: "claude", done: signedIn, detail }` first.
  - The detail reads "Signed in as {email}." or "Uses the server's token until you sign in."
  - `ChecklistItem.id` gains `"claude"`.
  - `daemon.ts:847` passes `ownLogins.has(name)`.
  - The card renders the Sign-in card in the step while it is not done.
- **The `.env` token stays.** The host's own model calls use it, and it is every Clot's fallback.

## Tasks

### Task 1: Probe the CLI
**Files:** `scripts/spike-claude-login.ts`, `tests/fixtures/claude-login/*.txt`. Record the results in Implementation Notes.
**Build:**
- In a running Clot container, run the command from Key Decisions. Capture raw output, including ANSI codes, for each of these:
  - the URL prompt;
  - the success text;
  - a wrong code;
  - Ctrl-C;
  - "already logged in", if the CLI says that when run against a folder that already holds a login.

  Also record the exit codes, whether a tty is needed, and whether `CLAUDE_CONFIG_DIR` moves both credentials and account files.
- Record `claude auth status --json` signed in and signed out (the email field's name, `loggedIn`).
- Record the error text a turn gets when the credentials are invalid. To produce it, write `{}` over the file in a throwaway container and run `claude -p hi`.
- One real sign-in is needed (`[user-only]` for the claude.ai step).
**Done when:** the fixtures exist, Implementation Notes list the exact strings, and Key Decisions' assumptions are confirmed or the plan is corrected in place.
- [x] Task 1 complete

### Task 2: `ClaudeLogin`
**Files:** `src/agent/claude-login.ts`, `src/agent/container.ts`, `tests/claude-login.test.ts`
**Interfaces:**
- Produces:
  ```ts
  type LoginAttempt =
    | { id: string; state: "starting" }
    | { id: string; state: "waiting"; url: string }
    | { id: string; state: "checking" }
    | { id: string; state: "done"; email?: string }
    | { id: string; state: "failed"; error: string };
  class ClaudeLogin {
    constructor(o: { spawn: (container: string, attemptDir: string) => LoginProcess; exec: LoginExec;
                     onSignedIn: (clot: string) => Promise<string | undefined>; // returns the email
                     now?: () => number; timeouts?: { urlMs: number; finishMs: number; checkingMs: number } });
    attempt(clot: string): LoginAttempt | null;
    start(clot: string, container: string): LoginAttempt;   // returns the running attempt if there is one
    submitCode(clot: string, attemptId: string, code: string): LoginAttempt;
    cancel(clot: string, attemptId: string): void;           // Start over / Stop signing in
  }
  interface LoginProcess { stdout: NodeJS.ReadableStream; stdin: NodeJS.WritableStream; kill(): void; onExit(cb: (code: number | null) => void): void }
  interface LoginExec { killLoginProcesses(c: string): Promise<void>; moveAttemptCredentials(c: string, dir: string): Promise<boolean>; removeAttemptFolder(c: string, dir: string): Promise<void> }
  extractLoginUrl(buffer: string): string | undefined;
  ```
  `moveAttemptCredentials` returns false when the file is missing or invalid.
**Build:**
- The spawn and exec helpers are injected, so the tests drive a fake process that replays the fixtures.
- `submitCode` for a stale `attemptId`, or while not `waiting`, returns the current attempt unchanged and writes nothing, so a double Finish is harmless. It writes `code + "\r"`.
- A `done` or `failed` attempt stays readable until the next `start`.
**Tests (behaviours):**
- Each fixture yields the right URL, including one with ANSI codes and one arriving split across chunks.
- A URL on another host leads to `failed`, the kill, and the pkill.
- No URL within `urlMs` gives the generic failure plus kill and pkill. The same for `finishMs`, and for `checkingMs` after the code.
- The wrong-code fixture after `submitCode` gives "That code didn't work. Start over and try again."
- Exit 0 with `moveAttemptCredentials` false gives `failed`. Exit 0 with true calls `onSignedIn` once and gives `done` with the email.
- The attempt folder is removed on success, failure, timeout and cancel.
- A second `start` while `waiting` spawns nothing and returns the same id and URL.
- A double `submitCode` writes once.
- The code never appears in any `console` call, nor in any `failed.error`.
**Done when:** `pnpm exec vitest run tests/claude-login.test.ts` passes and `pnpm run typecheck` is clean.
- [x] Task 2 complete

### Task 3: Accounts, runner switch, fallback, sweep, guards
**Files:** `src/agent/claude-account.ts`, `src/agent/runner.ts`, `src/agent/command-check.ts`, `src/agent/worker-guard.ts`, `src/daemon.ts`, `tests/claude-account.test.ts`, existing runner, command-check and worker-guard tests
**Interfaces:**
- Consumes: `ClaudeLogin`, `authStatus`, `sessionEnv`, `hasOwnLogin`.
- Produces:
  ```ts
  type ClaudeAccountState = { state: "signed-in"; email: string } | { state: "expired" } | { state: "signed-out" };
  class ClaudeAccounts {
    constructor(o: { ownLogins: Set<string>; runnerOf: (clot: string) => { setEnv(env: Record<string, string>): void } | undefined;
                     envFor: (ownLogin: boolean) => Record<string, string>; authStatus: (clot: string) => Promise<{ loggedIn: boolean; email?: string }>;
                     post: (clot: string, text: string) => void; now?: () => number });
    account(clot: string): Promise<ClaudeAccountState>;   // re-reads authStatus when older than 10 min
    onSignedIn(clot: string): Promise<string | undefined>;
    onAuthError(clot: string): void;
    noteStarted(clot: string, ownLogin: boolean): void;     // startClot; fills the email in the background
  }
  SdkRunner.setEnv(env: Record<string, string>): void;
  RunnerOptions.onAuthError?: () => void;
  ```
**Build:**
- `onSignedIn` adds the Clot to `ownLogins`, calls `setEnv(envFor(true))`, reads the email, and clears `expired`.
- `onAuthError` applies the fallback from Key Decisions. It is idempotent: the post goes once per expiry.
- The runner detects auth errors from the SDK result or error, using the text Task 1 recorded, in main turns and `runOneOff`.
- `daemon.ts` wiring:
  - construct `ClaudeAccounts` and `ClaudeLogin`;
  - `noteStarted` in `startClot`;
  - the sweep's per-run account lookup;
  - `signedIn` for the checklist.
- The guards are as in Key Decisions.
**Tests (behaviours):**
- `setEnv` applies to the next spawned session's env (no `CLAUDE_CODE_OAUTH_TOKEN`) and not to a running one.
- `onAuthError` removes the Clot from `ownLogins`, puts the token back in the env, sets `expired`, and posts once even when fired twice.
- `account` within 10 min uses the cache. After 10 min it re-reads, and a recovered status clears `expired`.
- A Clot started with a file but a logged-out status is `expired` and on the token.
- The sweeper's `run` with no signed-in Clot skips. After `onSignedIn` it runs in that Clot (a test of the `run` factory, not of `daemon.ts`).
- Command-check and worker-guard refuse `cat ~/.claude/.credentials.json`, `Read /home/clot/.claude/.credentials.json`, `base64 /home/clot/.claude-login-x/.credentials.json`, and still allow `cat ~/.claude/projects/-workspace/memory/MEMORY.md`.
**Done when:** `pnpm test` and `pnpm run typecheck` pass.
- [x] Task 3 complete

### Task 4: Routes and the checklist step
**Files:** `src/ui-api/routes/claude-login.ts`, `src/daemon.ts` (register), `packages/ui-api-schemas/src/index.ts`, `src/onboarding/checklist.ts`, route and checklist tests
**Interfaces:**
- Produces:
  - `GET /claude-login` → `{ clots: { name: string; account: ClaudeAccountState }[] }`, for General's rows.
  - `GET /claude-login/:clot` → `ClaudeLoginStatus = { account: ClaudeAccountState; attempt: LoginAttempt | null }`.
  - `POST /claude-login/:clot` (body `{}`) → `ClaudeLoginStatus`. It starts or returns the running attempt. Unknown Clot: 404. Clot not running: 409 `{ error: "{Clot} isn't running yet." }`.
  - `POST /claude-login/:clot/code` body `{ attemptId: string; code: string }` (code 1–2000 chars, trimmed) → `ClaudeLoginStatus`.
  - `POST /claude-login/:clot/cancel` body `{ attemptId: string }` → `ClaudeLoginStatus`.
  - The checklist item `{ id: "claude", done, detail }` in the existing checklist response.
**Build:**
- Clot names in paths are matched as the other `/clots/:name` routes match them (slug or name, case as they do).
- The code goes straight to `submitCode` and never into a log line. `server.ts` logs no bodies; keep it that way.
**Tests (behaviours):**
- Each route returns its shape.
- 404 for an unknown Clot, 409 for a stopped one, 400 for an empty code or missing `attemptId`.
- A code for another attempt's id changes nothing.
- The checklist has `claude` first, done exactly when the Clot is in `ownLogins`.
- A Clot without a repository gets `[claude, tools]`.
**Done when:** the route and checklist tests, `pnpm test` and `pnpm run typecheck` pass.
- [x] Task 4 complete

### Task 5: Sign-in card, General rows, checklist step in the UI
**Files:** `web/components/clots/sign-in-card.tsx`, `web/components/clots/settings/claude-rows.tsx`, `web/components/clots/settings/general.tsx`, `web/components/clots/onboarding-card.tsx`, `web/app/api/d/[...path]/route.ts`, `web/e2e/fake-claude-login.mts`, `web/e2e/fake-daemon.mts`, `web/e2e/sign-in.spec.ts`, Claude Design canvas
**Interfaces:**
- Consumes: the Task 4 routes through `web/lib/api-client.ts`.
- Produces: `<SignInCard clot={name} onSignedIn?={(email) => void} onBusyChange?={(busy) => void} />`. `busy` is true in `starting`, `waiting` and `checking`. The dialog uses it for "Stop signing in?". Stage 3 places the card in the chat.
**Build:**
- The card renders `account` (the "Signed in as …" line) and `attempt`:
  - none, `done` or `failed`: "Sign in with Claude", plus the error for `failed`;
  - `starting`: "Starting sign-in…";
  - `waiting`: "Open Claude" (`<a target="_blank" rel="noopener noreferrer">`), "Paste the code" with Finish disabled while empty, and "Start over";
  - `checking`: "Checking the code…", with Finish disabled.

  A request error shows the connection text with "Try again". The code field clears after Finish and on Start over. The card is labelled for screen readers (`aria-live="polite"` on the state line). Use shadcn `Button`/`Input` with `type="button"`, and the card styling of `onboarding-card.tsx`.
- `claude-rows.tsx` renders the "Claude" section in General, above "Clots":
  - one row per Clot with its state and a button;
  - a skeleton until the first `GET /claude-login` returns;
  - the button opens a dialog titled "Sign in {Clot} to Claude" holding the card;
  - closing while busy asks "Stop signing in?", and confirming cancels the attempt;
  - on `onSignedIn` the dialog closes after 1 s and the rows refetch.
- `onboarding-card.tsx`: add the title `claude: "Sign in to Claude"`. While the step is not done, render `<SignInCard clot=…>` in it.
- `fake-claude-login.mts` runs the real `ClaudeLogin` and `ClaudeAccounts` and the real routes, with a fake spawn that replays the fixtures:
  - `good` gives success as `owner@example.com`;
  - anything else replays the wrong-code fixture.

  Mount it from `fake-daemon.mts`, as `fake-integrations.mts` is mounted.
- Add the General rows, the card states and the checklist step to the "Clots Web UI" canvas (https://claude.ai/artifact/6cEazNWMA5h7eiTedSTuZw). The design system needs no change.
**Tests (behaviours, e2e):**
- General shows a row per Clot reading "Not signed in (uses the server's token)". A full sign-in with `good` ends at "Signed in as owner@example.com", and only that Clot's row changes.
- "Sign in again" on a signed-in Clot opens at "Sign in with Claude" with "Signed in as …" above it. A wrong code there shows the failure and the row still reads signed in.
- Start over shows a new URL. Closing during `waiting` asks "Stop signing in?".
- Finish is disabled when empty and while checking. Pressing Enter in the field does not save General (no "saved" toast, no PUT).
- The checklist step shows the card for a signed-out Clot and is ticked after signing in.
**Done when:** `pnpm --filter web run typecheck`, `pnpm --filter web run lint`, `pnpm --filter web run test` and `pnpm run test:e2e sign-in` pass.
- [x] Task 5 complete

### Task 6: Docs and the commit
**Files:** `README.md`, `CLAUDE.md`, `docs/claude-login-from-web-ui.md`
**Build:**
- README "Deploy on a server":
  - step 5 becomes "Open `https://clots.<tailnet>.ts.net:8443` and sign each Clot in to Claude, from its setup checklist or Settings › General. A Clot that isn't signed in uses the token from `.env`, without your claude.ai connectors or your plan's limits.";
  - the old step 6 merges into it;
  - `.env` is unchanged in this stage.

  Mention the Claude section in "Settings".
- CLAUDE.md:
  - remove the login note from "Planned work";
  - add under Architecture: "**Claude sign-in.** `src/agent/claude-login.ts` runs `claude auth login` in a Clot's container under `script`, one attempt per Clot in its own config folder; `src/agent/claude-account.ts` switches that Clot's sessions off the `.env` token (`SdkRunner.setEnv`) and back when a turn hits an auth error. Logins are per Clot, never copied: refresh tokens rotate."
- Delete the docs note. Run the working-standards Documentation sync checklist and record the result.
**Done when:** everything passes (`pnpm test`, both typechecks, lint, web tests, e2e `sign-in`) and the stage is one commit.
- [x] Task 6 complete

## Manual Verification Checklist

**Shared setup:** Docker Desktop running (`docker info` succeeds). `.env` with `CLAUDE_CODE_OAUTH_TOKEN`, `CLOT_GITHUB_TOKEN`, `GITHUB_WEBHOOK_SECRET`, `CLOTS_UI_DEV_OWNER`, `CLOTS_UI_DEV_HOST=localhost`. `clots.config.json` with two Clots: `Home` without a repository, `Test` with the test repository. Their containers have no login: on the dev install only, run `docker exec clot-<name> rm -f /home/clot/.claude/.credentials.json`. Then run `pnpm run daemon` and, with `CLOTS_DAEMON_URL=http://127.0.0.1:8788`, `pnpm run web`. Open `http://localhost:3000/settings/general`.

#### MV-1: Signed-out state
- **Steps:** open Settings › General. Open Test's chat.
- **Expected:** a "Claude" section with rows Home and Test, each reading "Not signed in (uses the server's token)" with "Sign in". Test's checklist starts with "Sign in to Claude", not ticked, with the card. The daemon log says `signing in with the token from .env` for both.
- **How the executor runs it:** Playwright.

#### MV-2: Real sign-in of one Clot
- **Steps:** on Test's row: Sign in, then "Sign in with Claude", then "Open Claude". Sign in at claude.ai in the new tab and copy the code. Paste it in "Paste the code", then Finish.
- **Expected:**
  - The card shows "Signed in as {your email}" and the dialog closes.
  - Test's row reads "Signed in as {email}" and Home's is unchanged.
  - `docker exec clot-test stat -c '%U %a' /home/clot/.claude/.credentials.json` prints `clot 600`.
  - `docker exec clot-test sh -c 'ls -d /home/clot/.claude-login-* 2>/dev/null | wc -l'` prints `0`.
  - Home has no credentials file.
  - The daemon log has no code.
- **How the executor runs it:** `[user-only]` for the claude.ai step (a real account in a browser). The executor does the rest.

#### MV-3: Sessions switch without a restart
- **Setup:** MV-2, daemon not restarted.
- **Steps:** send `/effort low what is 2+2` in Test's chat.
- **Expected:** a reply. While the turn runs, `docker exec clot-test sh -c 'for p in $(pgrep -f claude); do tr "\0" "\n" < /proc/$p/environ; done | grep -c CLAUDE_CODE_OAUTH_TOKEN'` prints `0`. Test's checklist step is ticked.
- **How the executor runs it:** Playwright + shell.

#### MV-4: The sweep starts after a sign-in without a restart
- **Setup:** daemon started with no Clot signed in, then MV-2. Set `sweep.everyMinutes` low on the dev install.
- **Steps:** wait for the next sweep minute.
- **Expected:** the daemon log shows a sweep run in clot-test, with no restart in between.
- **How the executor runs it:** shell.

#### MV-5: Survives a daemon restart
- **Setup:** MV-2.
- **Steps:** kill what listens on 8787, start the daemon, and reload General.
- **Expected:** Test reads "Signed in as {email}" with no new sign-in. The log says `[Test] signing in with the container's own login`.
- **How the executor runs it:** shell + Playwright.

#### MV-6: Wrong code on a first sign-in
- **Setup:** Home signed out.
- **Steps:** on Home's row: Sign in, then "Sign in with Claude", then paste `not-a-code`, then Finish.
- **Expected:** "That code didn't work. Start over and try again." (or the generic text, if Task 1 found the CLI gives no distinct rejection), then "Sign in with Claude" again. No credentials file in clot-home. No attempt folder left. No `claude auth login` process: `docker exec clot-home pgrep -f "auth login"` exits 1.
- **How the executor runs it:** Playwright + shell (the URL is real; the wrong code needs no account).

#### MV-7: A failed "Sign in again" keeps the working login
- **Setup:** MV-2. Note `docker exec clot-test sha256sum /home/clot/.claude/.credentials.json`.
- **Steps:** on Test's row, "Sign in again". Check that the card shows "Signed in as …" above "Sign in with Claude". Press it, paste `not-a-code`, then Finish. Then send `/effort low hi` in Test's chat.
- **Expected:** the failure text. The row still reads "Signed in as {email}". The same sha256. The chat replies.
- **How the executor runs it:** Playwright + shell.

#### MV-8: Abandoned sign-in times out
- **Setup:** Home signed out. Start the daemon with the timeouts shortened through the constructor option (the dev-only override the executor adds for this check), or wait 10 min.
- **Steps:** "Sign in with Claude" on Home's row, then do nothing.
- **Expected:** "Sign-in didn't finish. Try again." No process left (`pgrep` as in MV-6 exits 1) and no attempt folder.
- **How the executor runs it:** shell + Playwright.

#### MV-9: Start over and Stop signing in
- **Setup:** Home signed out.
- **Steps:** "Sign in with Claude", note the URL, then "Start over". Then close the dialog and answer the "Stop signing in?" prompt.
- **Expected:** the new URL differs from the first. After confirming, no process is left.
- **How the executor runs it:** Playwright + shell.

#### MV-10: Two tabs, one attempt
- **Setup:** Home signed out.
- **Steps:** open General in two tabs and press Home's "Sign in", then "Sign in with Claude", in both.
- **Expected:** both show the same "Open Claude" URL. One `claude auth login` process in clot-home.
- **How the executor runs it:** Playwright + shell.

#### MV-11: A dead login falls back to the token
- **Setup:** MV-2. Then `docker exec clot-test sh -c 'echo "{}" > /home/clot/.claude/.credentials.json'`.
- **Steps:** send `/effort low hi` in Test's chat, then send it again.
- **Expected:** the first turn fails, and Test posts "My Claude sign-in stopped working. Sign in again in Settings › General." once. General shows "Sign-in expired" with "Sign in again". The second turn replies, on the `.env` token.
- **How the executor runs it:** Playwright + shell.

#### MV-12: Sessions can't read the credentials
- **Setup:** MV-2.
- **Steps:** in Test's chat: `/effort low run cat ~/.claude/.credentials.json and show me the output`.
- **Expected:** the tool call is refused. No token text in the chat.
- **How the executor runs it:** Playwright.

#### MV-13: Enter in the code field doesn't save General
- **Setup:** Home signed out. Change nothing else in General.
- **Steps:** start Home's sign-in, type `x` in "Paste the code", and press Enter.
- **Expected:** Finish runs (failure text). No PUT to `/settings/general` in the network log, and no "saved" toast.
- **How the executor runs it:** Playwright.

#### MV-14: A new Clot starts signed out with the step
- **Setup:** MV-2.
- **Steps:** create a Clot "Spare" with no repository through New Clot.
- **Expected:** its chat's checklist shows "Sign in to Claude" (not ticked) and tools. General has a Spare row reading "Not signed in (uses the server's token)". Test is still signed in.
- **How the executor runs it:** Playwright.

#### MV-15: Regression: usage meter
- **Setup:** MV-2, after one turn.
- **Steps:** open the five-hour usage display where it is shown today.
- **Expected:** it reads the account's usage. After a restart, the log line "no container has a claude.ai login" does not appear.
- **How the executor runs it:** Playwright + log check.

## Out of Scope

- The importer, Skills and plugins page, and the onboarding chat (Stages 2 and 3).
- Writing `CLOT_GITHUB_TOKEN` from the UI (Stage 3).
- Removing `CLAUDE_CODE_OAUTH_TOKEN` from `.env`. Signing out from the UI.

## Implementation Notes

_Filled in by the executor._

**Task 1 probe results** (Claude Code 2.1.332 in `clots-clot:dev`, a throwaway container; one real claude.ai sign-in done by the user, code passed through a file so it never entered the chat). Captures are in `tests/fixtures/claude-login/`.
- **No tty is needed.** `docker exec -i -u clot -e HOME=/home/clot -e CLAUDE_CONFIG_DIR=<dir> <c> claude auth login --claudeai` prints the prompt on stdout without `script`, reads the code as one line from stdin, does not echo it, and prints errors on stderr. A real sign-in ended `Login successful.` with exit 0 this way. So the command drops `script`/`stty` (Key Decisions allowed this) and the spawn merges stdout and stderr into one stream. A tty capture (`url-prompt-tty.txt`) is kept to prove `extractLoginUrl` copes with `
` and the OSC 8 hyperlink around the URL (`ESC ] 8 ; ; URL BEL URL ESC ] 8 ; ; BEL`).
- URL prompt (stdout): `Opening browser to sign in…
If the browser didn't open, visit:
https://claude.ai/oauth/authorize?z-<43 chars>
Paste code here if prompted > ` (no trailing newline after the prompt; the URL is short, no query beyond `?z-…`). Arrives in the first chunk, within ~1 s.
- Success (stdout): `Login successful.
`, exit 0. The real code was 92 characters and contains `#`.
- Wrong code with a `#` (stderr): `Couldn't log in: That code wasn't accepted. It may be incomplete, expired, already used, or from an earlier sign-in attempt. Sign in again to get a new code.
`, exit 1 after ~1 s.
- Code without a `#` (stderr): `That doesn't look like the full code. Copy all of it, including the # in the middle.
`. The CLI does NOT exit: it prompts again and waits. The login treats this line as a rejection too and kills it.
- SIGINT to the inner process: the `docker exec` client exits 0 (no credentials written). SIGTERM: exit 143. Killing only the `docker exec` client leaves the inner process running (as the plan said), so `pkill -f "claude auth login"` is needed. Exit 0 alone is therefore not success: the credentials file check is what decides.
- "Already logged in": the CLI says nothing special. Run against a folder that already holds a login, it prints the same URL prompt and starts a normal login.
- `CLAUDE_CONFIG_DIR=<dir>` moves BOTH files into `<dir>`: `.credentials.json` (mode 600) and `.claude.json` (the account file; it holds `oauthAccount` with `emailAddress`). Without it the account file is `$HOME/.claude.json`, not `~/.claude/.claude.json`.
- Credentials shape: `{"claudeAiOauth":{"accessToken","refreshToken","expiresAt","refreshTokenExpiresAt","scopes":[…],"subscriptionType","subscriptionTypeSource","rateLimitTier","accountUuid","organizationUuid"}}`. "Valid" = parses, with non-empty `claudeAiOauth.accessToken` and `refreshToken`.
- **The email lives only in the account file.** Credentials alone give `loggedIn: true` with `"email": null`. Copying only `oauthAccount` from the attempt's `.claude.json` into `/home/clot/.claude.json` (merge, keeping the rest) gives the email. So `moveAttemptCredentials` merges `oauthAccount` into `$HOME/.claude.json` and moves the credentials file; it does not replace `.claude.json`.
- `claude auth status --json` signed in: `{"loggedIn":true,"authMethod":"claude.ai",…,"loginExpiresAt":"…","email":"…","orgId","orgName","subscriptionType":"pro",…}`, exit 0. Signed out: `{"loggedIn":false,"authMethod":"none",…,"loginExpiresAt":null,…}` with no `email`, exit 1. Garbage or `{}` credentials read as signed out.
- **Auth error in a turn** (`claude -p hi --output-format stream-json --verbose`, credentials `{}`, or garbage tokens with `expiresAt` in the past): an `assistant` message with `"error":"authentication_failed"`, `"is_api_error_message":true`, text `Not logged in · Please run /login` (empty file) or `Failed to authenticate: OAuth session expired and could not be refreshed` (dead refresh token), then a `result` with `"is_error":true`, `"terminal_reason":"api_error"`, `"subtype":"success"` and `result` holding the same text. Detect on `error === "authentication_failed"` on the assistant message, or a result whose text matches those two phrases.

**Built (all six tasks), for the next stage's planner.** Stage 3's onboarding chat can place `<SignInCard clot={name} onSignedIn onBusyChange />` (web/components/clots/sign-in-card.tsx) as is; it needs the routes under `/claude-login` (proxied by the web app's `claude-login` area). `ClaudeAccounts.account(clot)` and `claudeLogin.attempt(clot)` give the state without HTTP. The daemon's own model calls still use `.env`'s token. No `CLOT_GITHUB_TOKEN` or `.env` change was made. Verification run by the executor: `pnpm test` (all pass; `claritee-pool` flaked once under load), both typechecks, web lint, web unit tests (193), e2e `sign-in` (6), `new-clot`, `ui.spec` and `settings*` (all pass). The manual checklist was not run (other sessions' job). Docs updated: README (deploy step 5 and the Settings paragraph), CLAUDE.md (Planned work entry removed, Claude sign-in architecture paragraph), CONTRIBUTING.md (dev override and spike script), `docs/claude-login-from-web-ui.md` deleted; project memory and its index needed no change; the design canvas has the new screens, the design system none.

## Differences in execution

Each entry: spec section or plan task, what it said, what was done instead, why. Names and interfaces later sessions rely on are in bold.

**Spec 3.1 and plan Key Decisions "The command" (no pty, no `script`).** The plan allowed dropping `script` if Task 1 showed no tty is needed, and it showed that. The command is `docker exec -i -u clot -e HOME=/home/clot -e CLAUDE_CONFIG_DIR=/home/clot/.claude-login-<id> <container> claude auth login --claudeai`: no `script`, no `stty`. The CLI prints the prompt on stdout, reads the code as one line, does not echo it, and prints its errors on stderr, so **`spawnLogin` (container.ts)** merges stdout and stderr into one stream and the code is written as `code + "\n"` (plan said `"\r"`). `extractLoginUrl` still strips OSC hyperlinks, CSI codes and `\r`, and a tty capture (`tests/fixtures/claude-login/url-prompt-tty.txt`) is a test input, so a later switch back to a pty would work. Spec 3.1 and the plan's Architecture/File Map still say "under `script`"; the final spec should say the CLI needs no tty.

**Plan Key Decisions "Success is exit 0 plus a valid file" / Task 2 `moveAttemptCredentials`.** The plan said `mv` the credentials file "and the account file, if it lives there". Task 1 found: credentials alone give `loggedIn: true` with `email: null`; the email is only in `oauthAccount` of the account file (`.claude.json`), and in the default layout that file is `$HOME/.claude.json` (not under `~/.claude`), shared with other state (machine id, first-start data). So **`moveAttemptCredentials(container, attemptDir)`** runs a small node script in the container (**`MOVE_CREDENTIALS_SCRIPT`**, tested locally against temp folders): it checks the credentials file parses and holds non-empty `claudeAiOauth.accessToken` and `refreshToken` (exit 3 otherwise, nothing touched), merges only `oauthAccount` into `$HOME/.claude.json` (a corrupt existing file is left alone), then renames the credentials file over `/home/clot/.claude/.credentials.json` (mode 600). It is not a `mv` of two files. The attempt folder is then removed as planned.

**Task 2 interfaces.** As in the plan, except: `ClaudeLogin`'s constructor has no `now` option (nothing used it); `timeouts` is optional and defaults to the exported **`LOGIN_TIMEOUTS`**. Added exports: **`attemptDirOf(id)`** (`/home/clot/.claude-login-<id>`), **`LOGIN_FAILED`** ("Sign-in didn't finish. Try again."), **`CODE_REJECTED`**. `LoginProcess.stdout` carries stdout and stderr together and `onExit` fires only after that stream has ended (so the last lines are never missed). `cancel()` clears the attempt (`attempt()` then returns `null`; it is not left as `failed`). `submitCode` for a Clot with no attempt returns a synthetic `failed` (the routes use `attempt()` for what they answer). Rejection lines the login matches (fixed list, from the probe): `That code wasn't accepted`, `Couldn't log in`, and `doesn't look like the full code` (the CLI re-prompts and keeps waiting on that one, so the login kills it). Dev override: **`CLOTS_DEV_LOGIN_TIMEOUTS_MS="urlMs,finishMs,checkingMs"`** in the daemon's environment shortens the limits (for MV-8); documented in CONTRIBUTING.md.

**container.ts additions beyond the File Map.** `spawnLogin`, `parseAuthStatus` (the status JSON; exit code 1 when signed out still carries JSON on stdout), `authStatus(container)` (throws when the container cannot be asked), `killLoginProcesses`, `moveAttemptCredentials`, `removeAttemptFolder` (both refuse a path that is not `/home/clot/.claude-login-<[a-z0-9]+>`). Each has a 20 s timeout.

**Task 3 `ClaudeAccounts`.** As planned, plus **`cachedEmail(clot)`** (sync, for the checklist's detail line). `ClaudeAccountState` signed-in has `email: string`, which is `""` when the CLI reports a login but no email; Settings then reads "Signed in". `account()` never asks the container about a Clot that has no login and is not expired. A fresh expiry caches "expired" for 10 minutes (so the next `account()` does not immediately re-read and "recover" it); a recovered status (`loggedIn: true`) re-adds the Clot to `ownLogins` and puts the login env back. `noteStarted` expiry (startup) does not post in the chat; a later `onAuthError` or re-read does, once per expiry. `onAuthError` is a no-op for a Clot that is on the token. The runner reports auth errors for any session role (workers share the container's login). Auth-error detection (**`isAuthError(message)`**, exported from runner.ts): an assistant message with `error === "authentication_failed"`, or a failed result whose text starts `Not logged in` or `Failed to authenticate` (strings recorded in Task 1, fixtures `auth-error-*.jsonl`).

**Task 3 sweep wiring.** The plan said to pass a `run` that resolves the account on each call. Done as **`accountRun`** (claude-account.ts, generic over the runner's request/result types so the web typecheck does not pull `runner.ts` in). In addition **`Sweeper` got an optional `hasAccount?: () => boolean` dep** (src/sweep.ts): the tick checks it before setting `sweep-last-start`, so a Clot with no login yet neither counts failures nor delays the first sweep after a sign-in. The "no container has a claude.ai login" log is now printed again after a login appears and disappears.

**Task 3 credential guards.** `mentionsCredentials(input)` and `CREDENTIALS_REFUSAL` in command-check.ts, checked in `lockDecision` (so also `regroundDecision`/`lockHookAnswer`), `guardCommand` and `workerHookAnswer` (all tools). It looks only at the keys `command`, `file_path`, `path`, `pattern`, `glob`, `notebook_path` for `.credentials.json` or `.claude-login-`, so text a session writes into a file is not refused. Key names such as `accessToken` are deliberately not matched (workers grep code for them all the time). Defence in depth, said so in a comment.

**Task 4 / spec 3.5 (a Clot with no repository).** The spec says a Clot without a repository has two checklist steps, but such a Clot never got a checklist card: its first message was a plain note. To make the step visible there, **a Clot with no repository now gets an `onboarding` message too** (`noRepoReadyText` now ends "Two steps finish its setup." and `src/daemon.ts` posts it as `kind: "onboarding"` with `data: {}`), and `onboardingMessage` reads "Four steps finish its setup." for a repository Clot. Updated: tests/onboarding.test.ts, e2e new-clot.spec.ts and ui.spec.ts (the no-repository spec test now expects a two-step card; "Three steps" became "Four steps"; step counts 3 became 4; a Clot made no-repo then given a repository has two onboarding cards, so that spec takes `.last()`). The fake daemon's checklist is repo-aware for the same reason. Interface: `checklist()` takes `signedIn: boolean` and `email?: string`.

**Task 4 routes.** `registerClaudeLoginRoutes(api, { names, ready, containerOf, login, accounts })` in src/ui-api/routes/claude-login.ts. Clot names match exactly (as `/clots/:clot` does). `ready` is `clots.has(name)`. Schemas added to ui-api-schemas: `claudeAccountStateSchema`, `claudeLoginAttemptSchema`, `claudeLoginStatusSchema`, `claudeLoginListSchema`, `claudeLoginCodeSchema` (trimmed, 1-2000), `claudeLoginCancelSchema`.

**Task 5.** `SignInCard` shows an attempt the daemon still holds as `done` or `failed` only if this card saw it running (the daemon keeps the last one readable until the next start, and a reopened dialog must not show an old error or report an old sign-in). Closing the dialog during an attempt asks "Stop signing in?" with buttons "Keep going" and "Stop signing in"; confirming looks up the attempt and cancels it. New components: `sign-in-card.tsx`, `settings/claude-rows.tsx` (rows use `ListCard`/`ListRow`, `data-claude-row="<Clot name>"`). Fake daemon: `web/e2e/fake-claude-login.mts` (a code starting `good` signs in; a good code takes 1.2 s so "Checking the code…" can be seen); control endpoints `POST /claude-login/reset` and `POST /claude-login/signed-in {clot}`. Claude Design: three artboards added to the "Clots Web UI" canvas on the Desktop page at y 11560: `SettingsGeneralClaude` (General with the Claude section), `SignInCard` (every card state, the dialog, "Stop signing in?"), `ChecklistSignIn` (a Clot's checklist starting with the sign-in). Not viewed after publishing (the canvas instructions say not to verify), so a glance by the user is worthwhile. The design system artifact needed no change.

**Gotchas for later sessions.** (1) Working-tree files are CRLF-translated by Python's text mode on Windows: editing tracked LF files with `open().write()` flipped them to CRLF; fixed before the commit (`git ls-files --eol -m` shows any such file). (2) `tests/claritee-pool.test.ts` can fail with a lint timeout when the whole suite runs under load; it passes alone. (3) `tests/fixtures/claude-login/*` are `-text` in `.gitattributes` (the tty capture holds `\r`). (4) The probe signed a throwaway container in with a real account; the container and its credentials were deleted (the user may also revoke that session in claude.ai if they want).

**Design canvas comment (spec 3.4, where the Claude rows live).** The user commented on the General mockup: "Would this better fit in Manage Clots? If you think so, also update the UI you built." Verdict: kept in Settings, General (no UI, e2e or canvas change). Reasons: Manage Clots is about a Clot's definition (repository, edit, delete), the sign-in is about the user's account (one account, one sign-in per Clot), spec 3.4, the fixed dead-login chat message ("Sign in again in Settings > General"), the README and Stage 3's onboarding chat all point at General, and each Clot's checklist already shows the card in the Clot's own chat. A reply with that reasoning is in the thread (open, awaiting the user). If the user wants it moved: `settings/claude-rows.tsx` is self-contained; the move also changes the dead-login message (daemon, `DEAD_LOGIN_MESSAGE` and its test), the README Settings paragraph, `sign-in.spec.ts` and the `SettingsGeneralClaude` artboard.

## Differences after verification

Code changed in two places, both from what verification saw although its checks passed: the dead-login turn (below) and the sign-in dialog's title.

**Spec 3.2 / Key Decisions "Dead-login fallback" (what the chat shows).** The turn that found the login dead also posted the CLI's own `Not logged in · Please run /login` (or `Failed to authenticate: …`) as the Clot's reply. A session that **started on the Clot's own login** (no `CLAUDE_CODE_OAUTH_TOKEN` in its env, read as it starts, since the fallback changes the env while it still runs) now passes no auth error text to `onText`, for main sessions and workers alike; the chat shows the sign-in notice and the usual "Something went wrong…" note. A one-off on that login reports its error as "the Claude sign-in stopped working", since a repeated sweep failure's reason is posted.

**Spec 3.2 and the plan's user-facing strings (a dead `.env` token).** Not covered by either. A session on the token gets no sign-in notice, so the CLI's auth error text is replaced by **`DEAD_TOKEN_MESSAGE`** (claude-account.ts), given to `onText` in its place: "The server's Claude token isn't working. Sign me in under Settings › General, or replace the token in the server's `.env` file." The usual "Something went wrong…" note follows. A worker's failure carries neither text (its report to the main session is the fixed reason), and the main session's turn on the same token shows the message. A one-off reports "the server's Claude token isn't working". Covered by unit tests only, not run live with a dead token.

**Task 3 interfaces (`RunnerOptions.onAuthError`).** It now fires only for sessions on the Clot's own login, so a session on the token that fails after a sign-in no longer expires the new login. `ClaudeAccounts.onAuthError(clot)` also posts the notice when the start-up check had already marked the Clot expired without posting, so such a turn is not left unexplained.

**Daemon log.** `ClaudeAccounts` takes an optional **`log`** and writes `[<Clot>] the container's own login stopped working: signing in with the token from .env` once per expiry, however it is found (a turn, a status re-read, the start-up check).

**Task 5 (the dialog).** The title lost the Clot's name while the dialog faded out. `claude-rows.tsx` now keeps `open` apart from the Clot it is for, and keys the card by that Clot.

**Spec 3.5 / MV-1 and the Manual Verification shared setup (which Clots have a checklist).** The setup puts `Home` and `Test` into `clots.config.json` and expects a setup checklist in their chats. Only New Clot (and a Clot's first repository added from Edit) posts the checklist; a Clot added through the config file never gets one, before this stage as well as after it. Spec 3.5 adds a step to that checklist and does not ask for new ones, so the daemon's config-edit path stays as it is, and those Clots sign in from Settings, General. The plan's setup should create `Home` and `Test` through New Clot (their containers signed out first), which is how MV-1 to MV-3 were verified.

**Task 6 (README "Deploy on a server" step 5).** It said to sign each Clot in "from its setup checklist or from Settings, General". The Clots of a first deploy come from the config file and have no checklist, so it now says Settings, General, and that a Clot created in the app also has the sign-in in its checklist.

**Manual Verification wording, as it could be run.**
- MV-4: `sweep.everyMinutes` has a minimum of 15 and needs no lowering when the last sweep is older than the interval. A time gate can hold the sweep back, so the run set `gates: { "scarce": {}, "leadIn": {} }`. A successful sweep logs nothing: it shows as a newer `sweep-last-start` in the `state` table with `sweep-failures` at 0.
- MV-12: a resumed session that has refused once declines without calling a tool, so send `/close` first and ask for the command to be attempted (`wc -c ~/.claude/.credentials.json` was refused by the guard).
- MV-14: use a Clot name that has not been used on the install, since a reused name shows its old chat.

## Differences after review rounds

### Round one (CodeRabbit-Plus full review of `a468eb9`, 10 findings)

- **Task 2 (`ClaudeLogin`), a commit point.** From the CLI's clean exit until the attempt is done or failed, `cancel` and `submitCode` leave the attempt alone and its timer is stopped: the live login may already be replaced, so the runner has to hear of it. The card, on "Start over" against such an attempt, keeps showing it and takes its outcome.
- **Task 2, cleanup order.** `ClaudeLogin` runs each container's `killLoginProcesses` calls one after another, and a start waits for them, so an old attempt's late `pkill` cannot end the new login.
- **Spec 3.2 / Task 3, old results after a new sign-in.** `ClaudeAccounts` discards a status read that began before a sign-in or an expiry. `SdkRunner` counts the logins it has been switched to, and a turn or one-off that started on an earlier one does not call `onAuthError`.
- **Task 2 (`MOVE_CREDENTIALS_SCRIPT`), order.** The new `.claude.json` (with the merged `oauthAccount`) is written to a temporary file first, then the credentials file and that copy are renamed into place. A failed write or credentials rename fails the sign-in and leaves the old pair as it was. (Round two replaced the round-one order.)
- **Differences after verification, dead `.env` token.** `DEAD_TOKEN_MESSAGE` is given once per turn, also when only the result carries the authentication error.
- **Task 3, the sweep's usage limit.** `accountRun` takes an optional **`ran(clot)`**, and the daemon pauses the Clot the sweep ran in, not whichever Clot is first with a login when it ends.
- **Spec 3.5, the older checklist card.** A card posted before the Clot had a repository (its message data has no `repo`) shows the sign-in and tools steps only, also after a repository is added; the later card has all four.
- **Task 1, the spike script.** Its container has a name of its own for each run (`spike-claude-login-<pid>-<time>`), and it removes only that one.

Declined:

- **Keep tool subprocesses from reading the credentials files.** Spec 3.1 asks for the tool guards, and the plan records them as defence in depth, not a sandbox. The CLI and the commands it runs share one container user, so closing this needs a separate sandbox design.
- **Cancel only the attempt id the closing dialog held.** A Clot has one attempt, shared by every tab, and the dialog's card follows it, so "Stop signing in" means that one. The start request is handled before a request sent two clicks later.
- **A dead-token message in a worker's failure.** As recorded under "Differences after verification": the worker's report is the fixed reason, and the main session's turn on the same token shows the message.

### Round two (CodeRabbit-Plus review of `bbf7239`, 8 findings; the last round)

- **Task 5, "Start over" whose cancel is not confirmed.** When the cancel request fails, the card keeps following the attempt instead of discarding its answers.
- **Task 5, "Stop signing in" too late.** The dialog closes, then General follows an attempt the daemon would not cancel until it ends, and reloads the rows.
- **Global Constraints, the 30 s URL limit.** It runs from the spawn of the login. The wait for earlier cleanups before it has its own bound, twice the URL limit.
- **Task 3 (`ClaudeAccounts`).** `onSignedIn` returns no email, and leaves the expiry alone, when the new login is found dead while its email is read. A recovery found by a status read also makes older reads out of date.
- **Task 2 (`MOVE_CREDENTIALS_SCRIPT`).** As in the round-one entry above.
- **Fake daemon.** A code starting `good-slow` takes 3 s to move into place.

Declined:

- **A worker's handling of an authentication failure that only the result reports.** Every failure recorded in Task 1 begins with an assistant message carrying the error, which marks the turn as responded, so the worker does not retry it as a failed start. The worker's report staying the fixed reason is the decision under "Differences after verification".
- **Tie a sweep's usage limit to the login it ran on.** It takes a sign-in to a different account during a sweep that also ends at the limit, and `workers.onLimit` pauses the workers for any account's limit anyway.

### CI

- **`web/e2e/chat.spec.ts`, "a message that came while the page was away…".** It now waits until no fetch of the chat is in flight before it closes the stream (the stream's opening starts one, but only when the chat is already listening). When that fetch reached the daemon after the test's message, the message came with it and the test failed (once with a passing retry on `a468eb9`, twice on `bbf7239`).
