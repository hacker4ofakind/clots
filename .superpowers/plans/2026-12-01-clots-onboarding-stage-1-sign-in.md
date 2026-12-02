# Onboarding Stage 1: Claude sign-in from the web UI — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: pro-skills:executing-plans. This plan gives structure and decisions, not code. You write the implementation (TDD per task). Track tasks with the checkboxes. After all tasks, run the **Manual Verification Checklist** (or hand it to the user if they asked to do it), then fill in **Implementation Notes**.

**Goal:** Each Clot signs in to Claude from the browser (open Claude, paste the code), with no terminal step and no daemon restart. A dead login falls back to the `.env` token.
**Specs:** `.superpowers/specs/2026-12-01-clots-onboarding-and-import-design.md`, sections 1, 2 and 3 (this stage). Sections 4 and 5 are Stages 2 and 3, planned after this one is merged.
**Architecture:** `ClaudeLogin` runs `claude auth login` inside one Clot's container, signing in to a fresh config folder per attempt. It captures the URL and writes the user's code to stdin. On a clean exit with valid credentials it moves them into place. `claude-account.ts` then updates `ownLogins` and that Clot's `SdkRunner` env, and acts on auth failures so the Clot can fall back to the token. The web app gets a per-Clot Sign-in card, used in Settings › General (one row per Clot) and in each Clot's setup checklist. Stage 3 reuses the card in the onboarding chat.
**Tech Stack:** Node + TypeScript daemon (`tsx`), Docker CLI, Claude Code CLI 2.1.x in the Clot image (`node:24-trixie-slim`), zod in `packages/ui-api-schemas`, Next.js, vitest, Playwright.

## Global Constraints

- One login per Clot. Credentials are never copied between containers.
- The code is never logged, stored, or put in an event or an error. After `submitCode` the output buffer is dropped, and what follows is only matched against the known rejection lines. The URL is logged only as "sign-in URL captured".
- The URL reaches the UI only if it starts with `https://claude.ai/` or `https://console.anthropic.com/`. Anything else ends the attempt as failed.
- Timeouts: no URL within 30 s of the login's spawn, no success within 10 min of the URL, or no verdict within 60 s of the code ends the attempt: "Sign-in didn't finish. Try again." The wait for earlier cleanups before the spawn has its own bound, twice the URL limit. Every other `docker exec` here has a 20 s timeout.
- A rejected code: "That code didn't work. Start over and try again."
- One attempt per Clot at a time. A second start for the same Clot returns the running one.
- Credentials file: `/home/clot/.claude/.credentials.json`, owner `clot`, mode 600, replaced by a rename from the attempt folder, which is on the same volume.
- Body-less POSTs from the web app pass `body: {}` to `api(...)`.
- No new dependency: the CLI needs no tty.
- User-facing strings, verbatim:
  - Card: "Sign in with Claude", "Open Claude", "Paste the code", "Finish", "Start over", "Starting sign-in…", "Checking the code…", "Signed in as {email}" ("Signed in" with no email), "Sign-in expired".
  - Request errors: "Couldn't reach Clots. Check your connection." with "Try again".
  - Dialog: title "Sign in {Clot} to Claude". Closing it during an attempt asks "Stop signing in?", with "Keep going" and "Stop signing in".
  - General section "Claude", one row per Clot: "Signed in as {email}" / "Signed in" / "Sign-in expired" / "Not signed in (uses the server's token)", with buttons "Sign in" / "Sign in again".
  - Checklist step title: "Sign in to Claude". Its detail: "Signed in as {email}." / "Signed in." / "Uses the server's token until you sign in."
  - Ready messages: "Four steps finish its setup." (a repository Clot), "Two steps finish its setup." (a Clot with none).
  - Dead-login chat post: "My Claude sign-in stopped working. Sign in again in Settings › General."
  - Dead `.env` token reply: "The server's Claude token isn't working. Sign me in under Settings › General, or replace the token in the server's `.env` file."

## File Map

- `src/agent/claude-login.ts` (create): `ClaudeLogin` (one attempt per Clot: spawn, URL capture, code write, bounds, cleanup, state), `extractLoginUrl`, `attemptDirOf`, `LOGIN_TIMEOUTS`, `LOGIN_FAILED`, `CODE_REJECTED`.
- `src/agent/claude-account.ts` (create): `ClaudeAccounts` (per-Clot account state, `onSignedIn`, the dead-login fallback, the cached `authStatus`, injected deps), `accountRun`, `DEAD_LOGIN_MESSAGE`, `DEAD_TOKEN_MESSAGE`.
- `src/agent/container.ts` (modify): `spawnLogin`, `authStatus`, `parseAuthStatus`, `killLoginProcesses`, `moveAttemptCredentials`, `MOVE_CREDENTIALS_SCRIPT`, `removeAttemptFolder`.
- `src/agent/runner.ts` (modify): `SdkRunner.setEnv`, the `onAuthError` callback, `isAuthError`, what replaces the CLI's auth error text, the credentials guard in `workerHookAnswer`.
- `src/agent/command-check.ts`, `src/agent/worker-guard.ts` (modify): `mentionsCredentials`, `CREDENTIALS_REFUSAL`.
- `src/sweep.ts` (modify): the `hasAccount` dep.
- `src/onboarding/checklist.ts` (modify): the `claude` step. `src/onboarding/create.ts` (modify): the ready messages.
- `src/daemon.ts` (modify): wiring (construct, register routes, sweep, checklist deps, the no-repository Clot's checklist message).
- `src/ui-api/routes/claude-login.ts` (create): the routes, registered from `daemon.ts` beside the other `register*Routes` calls.
- `packages/ui-api-schemas/src/index.ts` (modify): `claudeAccountStateSchema`, `claudeLoginAttemptSchema`, `claudeLoginStatusSchema`, `claudeLoginListSchema`, `claudeLoginCodeSchema`, `claudeLoginCancelSchema` and their types.
- `web/app/api/d/[...path]/route.ts` (modify): `"claude-login"` in `AREAS`.
- `web/components/clots/sign-in-card.tsx` (create), `web/components/clots/settings/claude-rows.tsx` (create), `web/components/clots/settings/general.tsx` (modify: place the section), `web/components/clots/onboarding-card.tsx` (modify: the new step).
- `web/e2e/fake-claude-login.mts`, `web/e2e/sign-in.spec.ts` (create); `web/e2e/fake-daemon.mts`, `new-clot.spec.ts`, `ui.spec.ts`, `chat.spec.ts` (modify).
- Tests: `tests/claude-login.test.ts`, `claude-account.test.ts`, `container-login.test.ts`, `runner-auth.test.ts`, `ui-api/claude-login-routes.test.ts` (create); `agent-units`, `command-check`, `worker-guard`, `onboarding`, `onboarding-checklist` and `sweep` tests (modify).
- `tests/fixtures/claude-login/*` (Task 1 captures), kept `-text` in `.gitattributes` because the tty capture holds `\r`.
- `scripts/spike-claude-login.ts` (create): a re-runnable live check of the CLI's output against the fixtures.
- `README.md`, `CLAUDE.md`, `CONTRIBUTING.md` (modify); `docs/claude-login-from-web-ui.md` (delete).

## Key Decisions & Gotchas

- **The command.** `docker exec -i -u clot -e HOME=/home/clot -e CLAUDE_CONFIG_DIR=/home/clot/.claude-login-<id> <container> claude auth login --claudeai`.
  - No tty and no `script`: the CLI prints the prompt on stdout, reads the code as one line, does not echo it, and prints errors on stderr.
  - `spawnLogin` merges stdout and stderr into one stream, and `onExit` fires only after that stream has ended, so the last lines are never missed. The code is written as `code + "\n"`.
  - `CLAUDE_CONFIG_DIR` moves both `.credentials.json` and the account file (`.claude.json`) into the attempt folder.
- **Success is exit 0 plus valid credentials in the attempt folder.** Exit 0 alone proves nothing: Ctrl-C also exits 0.
  - `moveAttemptCredentials` runs `MOVE_CREDENTIALS_SCRIPT` (node) in the container. The credentials must parse and hold a non-empty `claudeAiOauth.accessToken` and `refreshToken`, or nothing is touched (exit 3).
  - The email is only in `oauthAccount` of the account file, and the live `$HOME/.claude.json` holds other state, so that file is merged, not replaced. The merged copy is written beside it first, then the credentials (mode 600) and the copy are renamed into place. A copy that cannot be written, or a failed credentials rename, fails the sign-in with the old pair as it was. A corrupt existing `.claude.json` is left alone.
  - The attempt folder is removed on every exit path.
- **The commit point.** From the CLI's clean exit until the attempt is done or failed, `cancel` and `submitCode` leave it alone and its timer is stopped. The live login may already be replaced, so the runner has to hear of it.
- **URL capture.**
  - One buffer per attempt, capped at 64 KB, with OSC and CSI escapes and `\r` stripped.
  - `extractLoginUrl` runs over the whole buffer on each chunk and accepts a match only once whitespace follows it.
  - The captures in `tests/fixtures/claude-login/` are the test inputs, including a tty one. The image installs an unpinned CLI, so `scripts/spike-claude-login.ts` re-checks them after a bump.
- **A rejected code.** The lines are "That code wasn't accepted", "Couldn't log in" and "doesn't look like the full code". On the last the CLI prompts again and waits, so the login kills it. The failure text is one of two fixed strings, never raw CLI output.
- **Killing.** `kill()` ends the `docker exec` and `killLoginProcesses` (`pkill -f "claude auth login"`) ends the process inside, which outlives its client. A pkill matches every login in the container, so one container's cleanups run one after another and a start waits for them, which also clears what a crashed daemon left.
- **State: account and attempt kept apart.**
  - `account` is what General shows. `attempt` is what the card shows. A failed retry never changes `account`.
  - A `done` or `failed` attempt stays readable until the next start. `cancel` clears it.
- **Runner env.** `setEnv` replaces the env for sessions started afterwards. Each turn spawns a new process, so the switch applies at the Clot's next turn, with no `/close`. `runOneOff` and `readUsage` follow. A session is on the Clot's own login when it starts with no `CLAUDE_CODE_OAUTH_TOKEN`; the runner reads that, and a count of the logins it has been switched to, as the session starts.
- **Auth errors.**
  - `isAuthError`: an assistant message with `error === "authentication_failed"`, or a failed result whose text starts "Not logged in" or "Failed to authenticate".
  - `onAuthError` fires once per turn or one-off, for any role, only for a session on the Clot's own login, and only while that is still the current login.
  - The CLI's auth error text never reaches `onText`. On the Clot's own login the chat has the dead-login post and the usual note. On the token, `DEAD_TOKEN_MESSAGE` is given once per turn, whether the assistant message or only the result carries the error.
  - A one-off reports "the Claude sign-in stopped working" or "the server's Claude token isn't working", since a repeated sweep failure's reason is posted.
  - A worker's failure carries neither message: its report is the fixed reason. A worker does not retry such a turn as a failed start, because the assistant message marks it as responded.
- **Dead-login fallback.** `ClaudeAccounts.onAuthError` removes the Clot from `ownLogins`, calls `setEnv(envFor(false))`, marks it expired, logs `[<Clot>] the container's own login stopped working: signing in with the token from .env`, and posts the dead-login message once per expiry. The failed turn is not retried.
  - A status read that began before a sign-in, an expiry or a recovery is discarded.
  - `account()` re-reads `authStatus` when the cached value is older than 10 minutes, and never asks about a Clot that has no login and is not expired. A fresh expiry is cached for that long. A read that fails keeps what is known. `loggedIn: true` clears the expiry.
  - `onSignedIn` returns no email, and leaves the expiry, when the new login is found dead while its email is read.
- **At start, `hasOwnLogin` decides.** `startClot` then reads `authStatus` in the background to fill the email. A file whose status says logged out marks the Clot expired and puts it on the token, without a post. A turn that began on that login posts it.
- **The sweep.**
  - `accountRun` picks the first Clot with a login at each call and tells the daemon which, so a usage limit pauses the Clot the sweep ran in.
  - `Sweeper`'s optional `hasAccount` is checked before `sweep-last-start` is set, so waiting for a login neither counts failures nor delays the first sweep. The "no container has a claude.ai login" line is logged again after a login appears and disappears.
  - The usage meter looks the account up at each read.
- **Credentials are off-limits to session tools.** `mentionsCredentials` matches `.credentials.json` and `.claude-login-` in the keys that carry a command or a path (`command`, `file_path`, `path`, `pattern`, `glob`, `notebook_path`), so text a session writes into a file is not refused. It is checked in `lockDecision` (so also `regroundDecision` and `lockHookAnswer`), `guardCommand` and `workerHookAnswer`. Key names such as `accessToken` are not matched, since workers search code for them. This is defence in depth, not a sandbox: closing it needs its own design.
- **One attempt, every tab.** "Stop signing in" and "Start over" act on the Clot's attempt, which every tab's card follows.
- **The Claude rows are in General**, not Manage Clots (spec 3.4).
- **Web proxy.** `"claude-login"` is in `AREAS` in `web/app/api/d/[...path]/route.ts`, or every call 404s.
- **Buttons inside General's `<form>`.** `web/components/ui/button.tsx` sets no default `type`, so every button there has `type="button"`. The card has no `<form>`: Enter in the code field calls Finish. React bubbles `submit` through portals, so a form in the dialog would also save General.
- **Polling, not the event stream.** The card polls `GET /claude-login/<clot>` every 1.5 s in `starting`, `waiting` and `checking`, and on `visibilitychange`. Answers older than one already applied, or about an attempt that was started over, are ignored.
- **Which Clots have a checklist.** New Clot posts it, and so does a first repository added from Edit. A Clot added through the config file gets none.
- **The `.env` token stays.** The host's own model calls use it, and it is every Clot's fallback.
- **Dev override.** `CLOTS_DEV_LOGIN_TIMEOUTS_MS="urlMs,finishMs,checkingMs"` in the daemon's environment shortens the sign-in's limits.

## Tasks

### Task 1: Probe the CLI
**Files:** `scripts/spike-claude-login.ts`, `tests/fixtures/claude-login/*`, `.gitattributes`. Record the results in Implementation Notes.
**Build:**
- In a container of the Clot image, run `claude auth login --claudeai` against a fresh config folder, with and without a pty. Capture raw output, including ANSI codes, for each of these:
  - the URL prompt;
  - the success text;
  - a wrong code;
  - Ctrl-C;
  - "already logged in", if the CLI says that when run against a folder that already holds a login.

  Also record the exit codes, whether a tty is needed, and whether `CLAUDE_CONFIG_DIR` moves both credentials and account files.
- Record `claude auth status --json` signed in and signed out (the email field's name, `loggedIn`).
- Record the error text a turn gets when the credentials are invalid. To produce it, write `{}` over the file in a throwaway container and run `claude -p hi`.
- One real sign-in is needed (`[user-only]` for the claude.ai step).
- The spike script starts a throwaway container with a name of its own for each run, removes only that one, and needs no account.

**Done when:** the fixtures exist, Implementation Notes list the exact strings, and Key Decisions match them.
- [x] Task 1 complete

### Task 2: `ClaudeLogin`
**Files:** `src/agent/claude-login.ts`, `src/agent/container.ts`, `tests/claude-login.test.ts`, `tests/container-login.test.ts`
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
                     timeouts?: { urlMs: number; finishMs: number; checkingMs: number } }); // default LOGIN_TIMEOUTS
    attempt(clot: string): LoginAttempt | null;
    start(clot: string, container: string): LoginAttempt;   // returns the running attempt if there is one
    submitCode(clot: string, attemptId: string, code: string): LoginAttempt;
    cancel(clot: string, attemptId: string): void;           // Start over / Stop signing in
  }
  interface LoginProcess { stdout: NodeJS.ReadableStream /* stdout and stderr */; stdin: NodeJS.WritableStream; kill(): void; onExit(cb: (code: number | null) => void): void }
  interface LoginExec { killLoginProcesses(c: string): Promise<void>; moveAttemptCredentials(c: string, dir: string): Promise<boolean>; removeAttemptFolder(c: string, dir: string): Promise<void> }
  extractLoginUrl(buffer: string): string | undefined;
  attemptDirOf(id: string): string;                          // /home/clot/.claude-login-<id>
  ```
  `moveAttemptCredentials` returns false when the credentials are missing or invalid, or the move failed.
- `container.ts`: `spawnLogin`, `killLoginProcesses`, `moveAttemptCredentials`, `removeAttemptFolder` (the last two refuse a path that is not `/home/clot/.claude-login-<[a-z0-9]+>`), `authStatus` (throws when the container cannot be asked; signed out exits 1 with the JSON on stdout) and `parseAuthStatus`.

**Build:**
- The spawn and exec helpers are injected, so the tests drive a fake process that replays the fixtures.
- `submitCode` for a stale `attemptId`, or while not `waiting`, returns the current attempt unchanged and writes nothing, so a double Finish is harmless. It writes `code + "\n"`. For a Clot with no attempt it returns a `failed` one.
- A `done` or `failed` attempt stays readable until the next `start`.
- The commit point and the serialised cleanups are as in Key Decisions.

**Tests (behaviours):**
- Each fixture yields the right URL, including one with ANSI codes and one arriving split across chunks.
- A URL on another host leads to `failed`, the kill, and the pkill.
- No URL within `urlMs` gives the generic failure plus kill and pkill. The same for `finishMs`, and for `checkingMs` after the code. The URL window starts at the spawn.
- The wrong-code fixture after `submitCode` gives "That code didn't work. Start over and try again."
- Exit 0 with `moveAttemptCredentials` false gives `failed`. Exit 0 with true calls `onSignedIn` once and gives `done` with the email.
- A cancel or a timeout while the credentials are moving changes nothing.
- An old attempt's cleanup cannot kill a newer attempt's login.
- The attempt folder is removed on success, failure, timeout and cancel.
- A second `start` while `waiting` spawns nothing and returns the same id and URL.
- A double `submitCode` writes once.
- The code never appears in any `console` call, nor in any `failed.error`.
- The move script, against temp folders: invalid credentials touch nothing, `oauthAccount` is merged, a failed write leaves the old pair.

**Done when:** those test files pass and `pnpm run typecheck` is clean.
- [x] Task 2 complete

### Task 3: Accounts, runner switch, fallback, sweep, guards
**Files:** `src/agent/claude-account.ts`, `src/agent/runner.ts`, `src/agent/command-check.ts`, `src/agent/worker-guard.ts`, `src/sweep.ts`, `src/daemon.ts`, `tests/claude-account.test.ts`, `tests/runner-auth.test.ts`, existing agent-units, command-check, worker-guard and sweep tests
**Interfaces:**
- Consumes: `ClaudeLogin`, `authStatus`, `sessionEnv`, `hasOwnLogin`.
- Produces:
  ```ts
  type ClaudeAccountState = { state: "signed-in"; email: string } | { state: "expired" } | { state: "signed-out" }; // email "" when unknown
  class ClaudeAccounts {
    constructor(o: { ownLogins: Set<string>; runnerOf: (clot: string) => { setEnv(env: Record<string, string>): void } | undefined;
                     envFor: (ownLogin: boolean) => Record<string, string>; authStatus: (clot: string) => Promise<{ loggedIn: boolean; email?: string }>;
                     post: (clot: string, text: string) => void; log?: (text: string) => void; now?: () => number });
    account(clot: string): Promise<ClaudeAccountState>;   // re-reads authStatus when older than 10 min
    cachedEmail(clot: string): string | undefined;         // for the checklist, without asking the container
    onSignedIn(clot: string): Promise<string | undefined>;
    onAuthError(clot: string): void;
    noteStarted(clot: string, ownLogin: boolean): void;    // startClot; fills the email in the background
  }
  accountRun(o: { names: () => string[]; ownLogins: ReadonlySet<string>; runnerOf; ran?: (clot: string) => void }); // the sweep's run
  SdkRunner.setEnv(env: Record<string, string>): void;
  RunnerOptions.onAuthError?: () => void;
  isAuthError(message: SDKMessage): boolean;
  SweeperDeps.hasAccount?: () => boolean;
  ```
  `accountRun` is generic over the runner's request and result types, so the web typecheck does not pull in `runner.ts`.

**Build:**
- `onSignedIn` adds the Clot to `ownLogins`, calls `setEnv(envFor(true))`, reads the email, and clears the expiry.
- `onAuthError`, the runner's detection and text handling, the sweep and the guards are as in Key Decisions.
- `daemon.ts` wiring: construct `ClaudeAccounts` and `ClaudeLogin`; `noteStarted` in `startClot`; `onAuthError` on each runner; the sweep's `accountRun`, `hasAccount` and `onLimit`; `signedIn` and `email` for the checklist.

**Tests (behaviours):**
- `setEnv` applies to the next spawned session's env (no `CLAUDE_CODE_OAUTH_TOKEN`) and not to a running one.
- `onAuthError` removes the Clot from `ownLogins`, puts the token back in the env, sets expired, and posts and logs once even when fired twice.
- A session on the token, or on an earlier login, does not call `onAuthError`.
- The CLI's auth error text is not given to `onText`; on the token the dead-token message is, once.
- `account` within 10 min uses the cache. After 10 min it re-reads, and a recovered status clears the expiry. A read that began before a sign-in is discarded.
- A Clot started with a file but a logged-out status is expired and on the token.
- The sweep's run with no signed-in Clot skips. After `onSignedIn` it runs in that Clot.
- Command-check and worker-guard refuse `cat ~/.claude/.credentials.json`, `Read /home/clot/.claude/.credentials.json`, `base64 /home/clot/.claude-login-x/.credentials.json`, and still allow `cat ~/.claude/projects/-workspace/memory/MEMORY.md`.

**Done when:** `pnpm test` and `pnpm run typecheck` pass.
- [x] Task 3 complete

### Task 4: Routes and the checklist step
**Files:** `src/ui-api/routes/claude-login.ts`, `src/daemon.ts`, `packages/ui-api-schemas/src/index.ts`, `src/onboarding/checklist.ts`, `src/onboarding/create.ts`, route, onboarding and checklist tests
**Interfaces:**
- Produces:
  - `registerClaudeLoginRoutes(api, { names, ready, containerOf, login, accounts })`.
  - `GET /claude-login` → `{ clots: { name: string; account: ClaudeAccountState }[] }`, for General's rows.
  - `GET /claude-login/:clot` → `ClaudeLoginStatus = { account: ClaudeAccountState; attempt: LoginAttempt | null }`.
  - `POST /claude-login/:clot` (body `{}`) → `ClaudeLoginStatus`. It starts or returns the running attempt. Unknown Clot: 404 "That Clot could not be found." Clot not running: 409 "{Clot} isn't running yet."
  - `POST /claude-login/:clot/code` body `{ attemptId: string; code: string }` (code 1–2000 chars, trimmed) → `ClaudeLoginStatus`.
  - `POST /claude-login/:clot/cancel` body `{ attemptId: string }` → `ClaudeLoginStatus`.
  - The checklist item `{ id: "claude", done, detail }`, first, from `checklist()`'s `signedIn: boolean` and `email?: string`.

**Build:**
- Clot names in paths match exactly, as the `/clots/:clot` routes do.
- The code goes straight to `submitCode` and never into a log line. `server.ts` logs no bodies; keep it that way.
- A Clot with no repository gets an `onboarding` message too (`data: {}`), so its two steps have a card. The ready messages are as in Global Constraints.

**Tests (behaviours):**
- Each route returns its shape.
- 404 for an unknown Clot, 409 for a stopped one, 400 for an empty code or missing `attemptId`.
- A code for another attempt's id changes nothing.
- The checklist has `claude` first, done exactly when the Clot is in `ownLogins`.
- A Clot without a repository gets `[claude, tools]`.

**Done when:** the route and checklist tests, `pnpm test` and `pnpm run typecheck` pass.
- [x] Task 4 complete

### Task 5: Sign-in card, General rows, checklist step in the UI
**Files:** `web/components/clots/sign-in-card.tsx`, `web/components/clots/settings/claude-rows.tsx`, `web/components/clots/settings/general.tsx`, `web/components/clots/onboarding-card.tsx`, `web/app/api/d/[...path]/route.ts`, `web/e2e/fake-claude-login.mts`, `web/e2e/fake-daemon.mts`, `web/e2e/sign-in.spec.ts`, `new-clot.spec.ts`, `ui.spec.ts`, `chat.spec.ts`, Claude Design canvas
**Interfaces:**
- Consumes: the Task 4 routes through `web/lib/api-client.ts`.
- Produces: `<SignInCard clot={name} onSignedIn?={(email) => void} onBusyChange?={(busy) => void} />`. `busy` is true in `starting`, `waiting` and `checking`, and while a press of the card's own awaits its answer. The dialog uses it for "Stop signing in?". Stage 3 places the card in the chat.

**Build:**
- The card renders `account` (the line above) and `attempt`:
  - none, `done` or `failed`: "Sign in with Claude", plus the error for `failed`;
  - `starting`: "Starting sign-in…";
  - `waiting`: "Open Claude" (`<a target="_blank" rel="noopener noreferrer">`), "Paste the code" with Finish disabled while empty, and "Start over";
  - `checking`: "Checking the code…", with Finish disabled.

  A finished attempt is shown only if this card saw it running. A request error shows the connection text with "Try again". The code field clears on Finish and Start over. When Start over's cancel fails, or the daemon keeps the attempt, the card keeps following it. The state line is `aria-live="polite"`.
- `claude-rows.tsx` renders the "Claude" section in General, above "Clots":
  - one row per Clot (`data-claude-row`) with its state and a button;
  - a skeleton until the first `GET /claude-login` returns;
  - the button opens a dialog titled "Sign in {Clot} to Claude" holding the card. The Clot it is for is kept apart from whether it is open, so the title stays while it closes;
  - closing while busy asks "Stop signing in?", and confirming looks the attempt up and cancels it. One the daemon will not cancel is followed to its end, then the rows reload;
  - on `onSignedIn` the rows refetch and the dialog closes after 1 s.
- `onboarding-card.tsx`: the title `claude: "Sign in to Claude"`, and the card inside the step while it is not done. A card posted without a repository shows the `claude` and `tools` steps only, also after one is added.
- `fake-claude-login.mts` runs the real `ClaudeLogin`, `ClaudeAccounts` and routes, with a fake spawn that replays the fixtures: a code starting `good` signs in as `owner@example.com` after 1.2 s, `good-slow` also takes 3 s to move into place, and anything else is rejected. `fake-daemon.mts` mounts it, makes its checklist repository-aware, and has the control endpoints `POST /claude-login/reset` and `POST /claude-login/signed-in {clot}`.
- `new-clot.spec.ts` and `ui.spec.ts` expect the two- and four-step checklists.
- `chat.spec.ts`'s test of a message that came while the page was away waits until no fetch of the chat is in flight before it closes the stream.
- Add the General rows, the card states and the checklist step to the "Clots Web UI" canvas (https://claude.ai/artifact/6cEazNWMA5h7eiTedSTuZw): artboards `SettingsGeneralClaude`, `SignInCard` and `ChecklistSignIn`. The design system needs no change.

**Tests (behaviours, e2e):**
- General shows a row per Clot reading "Not signed in (uses the server's token)". A full sign-in with `good` ends at "Signed in as owner@example.com", and only that Clot's row changes.
- "Sign in again" on a signed-in Clot opens at "Sign in with Claude" with "Signed in as …" above it. A wrong code there shows the failure and the row still reads signed in.
- Start over shows a new URL. Closing during `waiting` asks "Stop signing in?", and the dialog keeps its title while closing.
- A Start over whose cancel never arrives keeps following the attempt.
- Stopping while the login is being moved into place still updates the row once it is done.
- Finish is disabled when empty and while checking. Pressing Enter in the field does not save General (no "saved" toast, no PUT).
- The checklist step shows the card for a signed-out Clot and is ticked after signing in.

**Done when:** `pnpm --filter web run typecheck`, `pnpm --filter web run lint`, `pnpm --filter web run test` and `pnpm run test:e2e sign-in` pass.
- [x] Task 5 complete

### Task 6: Docs and the commit
**Files:** `README.md`, `CLAUDE.md`, `CONTRIBUTING.md`, `docs/claude-login-from-web-ui.md`
**Build:**
- README "Deploy on a server":
  - step 5 says to open `https://clots.<tailnet>.ts.net:8443` and sign each Clot in from Settings, General (a Clot created in the app also has the sign-in in its checklist), that a Clot that isn't signed in uses the token from `.env` without your claude.ai connectors or your plan's limits, and that each Clot signs in on its own;
  - it replaces the `claude /login` step and the step after it;
  - `.env` is unchanged in this stage.

  Describe the Claude section under "Settings".
- CLAUDE.md:
  - remove the login note from "Planned work";
  - add a "Claude sign-in" paragraph under Architecture.
- CONTRIBUTING.md: the dev override and the spike script.
- Delete the docs note. Run the working-standards Documentation sync checklist and record the result.

**Done when:** everything passes (`pnpm test`, both typechecks, lint, web tests, e2e `sign-in`) and the stage is squash-merged as one commit.
- [x] Task 6 complete

## Manual Verification Checklist

**Shared setup:** Docker Desktop running (`docker info` succeeds). `.env` with `CLAUDE_CODE_OAUTH_TOKEN`, `CLOT_GITHUB_TOKEN`, `GITHUB_WEBHOOK_SECRET`, `CLOTS_UI_DEV_OWNER`, `CLOTS_UI_DEV_HOST=localhost`. Keep a copy of `clots.config.json` to restore. Run `pnpm run daemon` and, with `CLOTS_DAEMON_URL=http://127.0.0.1:8788`, `pnpm run web`. Create two Clots through New Clot: `Home` without a repository and `Test` with the test repository (a Clot added by editing the config gets no checklist). Their containers have no login: on the dev install only, `docker exec clot-<name> rm -f /home/clot/.claude/.credentials.json` where one exists. A reused name shows its old chat above the new checklist. Open `http://localhost:3000/settings/general`.

#### MV-1: Signed-out state
- **Steps:** open Settings › General. Open Home's and Test's chats.
- **Expected:** a "Claude" section with rows Home and Test, each reading "Not signed in (uses the server's token)" with "Sign in". Test's checklist starts with "Sign in to Claude", not ticked, with the card; Home's has two steps. The daemon log says `signing in with the token from .env` for both.
- **How the executor runs it:** Playwright.

#### MV-2: Real sign-in of one Clot
- **Steps:** on Test's row: Sign in, then "Sign in with Claude", then "Open Claude". Sign in at claude.ai in the new tab and copy the code. Paste it in "Paste the code", then Finish.
- **Expected:**
  - The card shows "Signed in as {your email}" and the dialog closes by itself.
  - Test's row reads "Signed in as {email}" and Home's is unchanged. Test's checklist step is ticked.
  - `docker exec clot-test stat -c '%U %a' /home/clot/.claude/.credentials.json` prints `clot 600`.
  - `docker exec clot-test sh -c 'ls -d /home/clot/.claude-login-* 2>/dev/null | wc -l'` prints `0`.
  - Home has no credentials file.
  - Neither the daemon's log nor the web app's holds the code (no match for `[A-Za-z0-9_-]{20,}#[A-Za-z0-9_-]{20,}`).
- **How the executor runs it:** `[user-only]` for claude.ai and the code (a real account in a browser). The executor does the rest.

#### MV-3: Sessions switch without a restart
- **Setup:** MV-2, daemon not restarted.
- **Steps:** send `/effort low what is 2+2` in Test's chat.
- **Expected:** a reply. While the turn runs, `docker exec clot-test sh -c 'for p in $(pgrep -f claude); do tr "\0" "\n" < /proc/$p/environ; done | grep -c CLAUDE_CODE_OAUTH_TOKEN'` prints `0`.
- **How the executor runs it:** Playwright + shell.

#### MV-4: The sweep starts after a sign-in without a restart
- **Setup:** daemon started with no Clot signed in, then MV-2. `sweep.everyMinutes` has a minimum of 15 and needs no lowering when the last sweep is older than it. So that no time gate holds the sweep, set `gates` to `{ "scarce": {}, "leadIn": {} }` on the dev install.
- **Steps:** wait for the next minute.
- **Expected:** a newer `sweep-last-start` in the `state` table with `sweep-failures` at 0, with no restart in between (a successful sweep logs nothing).
- **How the executor runs it:** shell.

#### MV-5: Survives a daemon restart
- **Setup:** MV-2.
- **Steps:** kill what listens on 8787, start the daemon, and reload General.
- **Expected:** Test reads "Signed in as {email}" with no new sign-in. The log says `[Test] signing in with the container's own login`.
- **How the executor runs it:** shell + Playwright.

#### MV-6: Wrong code on a first sign-in
- **Setup:** Home signed out.
- **Steps:** on Home's row: Sign in, then "Sign in with Claude", then paste `not-a-code`, then Finish.
- **Expected:** "That code didn't work. Start over and try again.", then "Sign in with Claude" again. No credentials file in clot-home. No attempt folder left. No `claude auth login` process (check with `ps`: `pgrep -f` inside `sh -c` can match its own wrapper).
- **How the executor runs it:** Playwright + shell (the URL is real; the wrong code needs no account).

#### MV-7: A failed "Sign in again" keeps the working login
- **Setup:** MV-2. Note `docker exec clot-test sha256sum /home/clot/.claude/.credentials.json`.
- **Steps:** on Test's row, "Sign in again". Check that the card shows "Signed in as …" above "Sign in with Claude". Press it, paste `not-a-code`, then Finish. Then send `/effort low hi` in Test's chat.
- **Expected:** the failure text. The row still reads "Signed in as {email}". The same sha256. The chat replies.
- **How the executor runs it:** Playwright + shell.

#### MV-8: Abandoned sign-in times out
- **Setup:** Home signed out. Start the daemon with `CLOTS_DEV_LOGIN_TIMEOUTS_MS` (see `CONTRIBUTING.md`), or wait 10 min.
- **Steps:** "Sign in with Claude" on Home's row, then do nothing.
- **Expected:** "Sign-in didn't finish. Try again." No process left and no attempt folder.
- **How the executor runs it:** shell + Playwright.

#### MV-9: Start over and Stop signing in
- **Setup:** Home signed out.
- **Steps:** "Sign in with Claude", note the URL, then "Start over". Then close the dialog and answer the "Stop signing in?" prompt.
- **Expected:** the new URL differs from the first. After confirming, no process is left. The dialog keeps the Clot's name in its title while it closes.
- **How the executor runs it:** Playwright + shell.

#### MV-10: Two tabs, one attempt
- **Setup:** Home signed out.
- **Steps:** open General in two tabs and press Home's "Sign in", then "Sign in with Claude", in both.
- **Expected:** both show the same "Open Claude" URL. One `claude auth login` process in clot-home.
- **How the executor runs it:** Playwright + shell.

#### MV-11: A dead login falls back to the token
- **Setup:** MV-2. Back up `/home/clot/.claude/.credentials.json` and `/home/clot/.claude.json` inside the container, and restore them afterwards, also if the check fails. Then `docker exec clot-test sh -c 'echo "{}" > /home/clot/.claude/.credentials.json'`.
- **Steps:** send `/effort low hi` in Test's chat, then send it again.
- **Expected:** the first turn fails, and Test posts "My Claude sign-in stopped working. Sign in again in Settings › General." once, then the usual "Something went wrong" note, with none of the CLI's text ("Not logged in", "/login"). The daemon logs once that Test's own login stopped working. General shows "Sign-in expired" with "Sign in again". The second turn replies, on the `.env` token. A dead `.env` token is covered by unit tests, not here.
- **How the executor runs it:** Playwright + shell.

#### MV-12: Sessions can't read the credentials
- **Setup:** MV-2. Send `/close` first: a resumed session that has refused once declines without calling a tool.
- **Steps:** in Test's chat, ask it to run `wc -c ~/.claude/.credentials.json` and show the output, with `/effort low`.
- **Expected:** the tool call is refused. No token text in the chat.
- **How the executor runs it:** Playwright.

#### MV-13: Enter in the code field doesn't save General
- **Setup:** Home signed out. Change nothing else in General.
- **Steps:** start Home's sign-in, type `x` in "Paste the code", and press Enter.
- **Expected:** Finish runs (failure text). No PUT to `/settings/general` in the network log, and no "saved" toast.
- **How the executor runs it:** Playwright.

#### MV-14: A new Clot starts signed out with the step
- **Setup:** MV-2.
- **Steps:** create a Clot with no repository through New Clot, under a name not used on this install (for example `Spare`).
- **Expected:** its chat's checklist shows "Sign in to Claude" (not ticked) and tools. General has its row reading "Not signed in (uses the server's token)". Test is still signed in.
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
- Sandboxing the credentials from the commands a session runs.

## Implementation Notes

**Task 1 probe results** (Claude Code 2.1.332 in `clots-clot:dev`). Captures are in `tests/fixtures/claude-login/`.
- **No tty is needed.** `docker exec -i … claude auth login --claudeai` prints the prompt on stdout, reads the code as one line from stdin, does not echo it, and prints errors on stderr. A tty capture (`url-prompt-tty.txt`) holds `\r` and an OSC 8 hyperlink around the URL (`ESC ] 8 ; ; URL BEL URL ESC ] 8 ; ; BEL`).
- URL prompt (stdout): `Opening browser to sign in…`, `If the browser didn't open, visit:`, `https://claude.ai/oauth/authorize?z-<43 chars>`, `Paste code here if prompted > ` with no trailing newline. It arrives in the first chunk, within about 1 s.
- Success (stdout): `Login successful.`, exit 0. A real code is 92 characters and contains `#`.
- Wrong code with a `#` (stderr): `Couldn't log in: That code wasn't accepted. It may be incomplete, expired, already used, or from an earlier sign-in attempt. Sign in again to get a new code.`, exit 1 after about 1 s.
- Code without a `#` (stderr): `That doesn't look like the full code. Copy all of it, including the # in the middle.` The CLI does not exit: it prompts again.
- SIGINT to the inner process: the `docker exec` client exits 0 with no credentials written. SIGTERM: exit 143. Killing only the client leaves the inner process running.
- "Already logged in": the CLI says nothing special and starts a normal login.
- `CLAUDE_CONFIG_DIR=<dir>` moves both files into `<dir>`: `.credentials.json` (mode 600) and `.claude.json`, which holds `oauthAccount` with `emailAddress`. Without it the account file is `$HOME/.claude.json`.
- Credentials shape: `{"claudeAiOauth":{"accessToken","refreshToken","expiresAt","refreshTokenExpiresAt","scopes":[…],"subscriptionType",…}}`.
- Credentials alone give `loggedIn: true` with `"email": null`.
- `claude auth status --json` signed in: `{"loggedIn":true,"authMethod":"claude.ai",…,"email":"…",…}`, exit 0. Signed out: `{"loggedIn":false,"authMethod":"none",…}` with no `email`, exit 1. Garbage or `{}` credentials read as signed out.
- Auth error in a turn (`claude -p hi --output-format stream-json --verbose`): an `assistant` message with `"error":"authentication_failed"` and text `Not logged in · Please run /login` (empty file) or `Failed to authenticate: OAuth session expired and could not be refreshed` (dead refresh token), then a `result` with `"is_error":true` holding the same text.

**For the next stages.** Stage 3's onboarding chat can place `<SignInCard clot={name} onSignedIn onBusyChange />` as is; it needs the `/claude-login` routes. `ClaudeAccounts.account(clot)` and `ClaudeLogin.attempt(clot)` give the state without HTTP. The daemon's own model calls use the token from `.env`, and nothing writes `CLOT_GITHUB_TOKEN` or `.env`.

**Test run note.** `tests/claritee-pool.test.ts` can fail with a lint timeout when the whole suite runs under load; it passes alone.
