# Contributing

[CLAUDE.md](CLAUDE.md) describes the architecture, the commands and the project's conventions. The design and the stage-by-stage plans are in `.pro-skills/specs/` and `.pro-skills/plans/`; start with `2026-10-10-clots-design.md`.

## Layout

`apps/daemon` (with its Clot image and plugin), `apps/web`, the shared `packages/`, and `deploy/` for the server. Run the commands below from the repository root.

## Setup

Node 22.22.3 or later, the pnpm version in `package.json`'s `packageManager`, and Docker Desktop (open it first).

```bash
pnpm install
pnpm run preflight
pnpm run image
pnpm run daemon
pnpm run web
```

## Tests

```bash
pnpm test
pnpm run typecheck
pnpm run lint
pnpm run test:e2e
```

The first three run through Turborepo, which skips a package whose inputs have not changed since it last passed (add `--force` to run it anyway).

Six sets of daemon tests are opt-in and are run without Turborepo, so that a saved result is never reported for them: `CLOTS_DOCKER_TESTS=1 pnpm --filter @clots/daemon test browser` and `CLOTS_DOCKER_TESTS=1 pnpm --filter @clots/daemon test memory-integration`, `CLOTS_DOCKER_TESTS=1 pnpm --filter @clots/daemon test audit-integration` (a confined session audit in a real container, against a local model transport, so it costs nothing; real containers from the Clot image, or from `CLOTS_TEST_IMAGE`), `CLOTS_DOCKER_TESTS=1 pnpm --filter @clots/daemon test setup-integration` (setup changes written into real containers; without the variable it runs over folders held in memory, and its backup case runs through `apps/daemon/scripts/mv14.sh` in a Linux container), `CLOTS_ENGINE_TESTS=1 pnpm --filter @clots/daemon exec vitest run tests/engine` (the engine's lock, tools, turns, outages and backup in real containers from both images, against a scripted model; run it after any change of the OpenCode or Claude Code version), and `LIVE=1 pnpm --filter @clots/daemon test composio-reviewer` (scores the reviewer against the real model). Setting those variables on `pnpm test` does nothing.

The e2e tests run the web app against a fake daemon with a fake GitHub and a fake Docker, so they need no Docker or secrets. `pnpm --filter @clots/claritee test` tests the Claritee language on its own.

Changes to a project's own guidance are tested over a GitHub held in memory (`apps/daemon/tests/helpers/fake-github.ts`), and nothing is ever sent to the real one. `pnpm --filter @clots/daemon exec vitest run tests/project-integration.test.ts -t MV-06` runs one checklist case (MV-06 to MV-13, MV-15, MV-19 to MV-23) and prints the clock, the queue, what GitHub was asked to change, the files on the branch and the chats at each step. The browser cases (MV-01 to MV-05, MV-14, MV-16 to MV-18) are in `apps/web/e2e/project-maintenance.spec.ts`; the controls in the header of `apps/web/e2e/fake-project.mts` set the same states up for any browser.

After changing the Claritee catalog in `packages/claritee/src/catalog/`, run `pnpm run gen:components` to regenerate `apps/daemon/plugin/skills/clapboards/components.md`.

## CI

`.github/workflows/ci.yml` runs typecheck, lint, unit tests and the web build on every push to master and every pull request. e2e and the engine tests run on pull requests, nightly at 04:21 UTC and by hand, after the fast checks pass. Changes that only touch docs and tooling skip the checks. The `CI` gate job is the one check to require for merging.

The Claritee catalog e2e spec compares screenshots, with baselines per platform: `*-win32.png` from a local run and `*-linux.png` from CI's runner. After a change that moves the catalog's pixels, regenerate the Windows ones with `pnpm --filter web exec playwright test claritee-catalog --update-snapshots`, and the Linux ones with the "Update Linux screenshot baselines" workflow (Actions tab, Run workflow, pick the branch).

## The web app in development

`pnpm run web` serves on port 3000. To reach a dev server through `tailscale serve` on the tailnet name, start it with `CLOTS_UI_DEV_ORIGINS=<machine>.<tailnet>.ts.net` (comma-separated for more names), or the page renders without hydrating: `next dev` only serves its scripts and hot-reload socket to hosts it knows. Set `CLOTS_DAEMON_URL=http://127.0.0.1:8788` and `CLOTS_UI_SECRET` from `.env` as well.

The web app reads only its own keys from the repository's `.env` (`CLOTS_UI_SECRET`, `CLOTS_DAEMON_URL`, `CLOTS_UI_DEV_OWNER`, `CLOTS_UI_DEV_HOST`, `CLOTS_UI_DEV_ORIGINS`), never the daemon's credentials, and a variable already in the environment wins. On the server the web service gets its environment from `data/web.env`.

To see a Claude sign-in time out without waiting, start the daemon with `CLOTS_DEV_LOGIN_TIMEOUTS_MS=<urlMs>,<finishMs>,<checkingMs>` (for example `5000,20000,10000`). After a Claude Code CLI bump, `pnpm exec tsx apps/daemon/scripts/spike-claude-login.ts` checks the sign-in prompt and the rejection lines against `apps/daemon/tests/fixtures/claude-login/`, how a refused renewal reads, and that a copy with no refresh token still works, in throwaway containers (no account needed).

After a CLI or SDK bump, `pnpm exec tsx apps/daemon/scripts/spike-plugins.ts` checks what importing relies on (the managed settings stop file hooks and inline commands while the daemon's own hooks run, a plugin copy loads, and the plugin CLI fetches); it needs `CLAUDE_CODE_OAUTH_TOKEN` in `.env`. `apps/daemon/scripts/spike-judge-fork.ts <clot>` runs real turns in that Clot's container to check that a side session (which judges events) reads the main session's cache and leaves nothing behind; run it after a CLI or SDK bump and after any change of `OPUS` in `apps/daemon/src/models.ts`. `apps/daemon/scripts/spike-memory.ts` checks that a session still reads a memory folder it cannot write; run it after a CLI or SDK bump and after any change to where memory lives. `apps/daemon/scripts/spike-mcp-container.ts` starts an `npx`, a `uvx` and a `bunx` MCP server in containers; run it after changing the image, and on arm64 at deploy.

After an OpenCode or Claude Code bump in the engine image, `pnpm --filter @clots/daemon exec tsx scripts/spike-engine.ts` checks what the engine relies on, in containers of its own and with a scripted model; `--live` spends some of the ChatGPT plan the engine is signed in to. Every Clot runs on the engine, so the daemon needs its image: run `pnpm run image` first. `"engine": "claude-code"` in `clots.config.json` and a restart move the Clots back to the old engine, and `"opencode"` forward again. `CLOTS_LIVE_CLAUDE=<volume>` with `CLOTS_ENGINE_TESTS=1` runs `tests/engine/contract.test.ts` on a real Claude plan, signed in to a volume of its own and never `clots-claude-home`: one place only may use a sign-in. `CLOTS_TEST_WORKER_WINDOW=30000` gives its workers' models a small context window, so that compaction can be seen.

## Checking a source against the real service

`apps/daemon/scripts/spike-*.ts` and `capture-*.ts` check assumptions against real services and are not part of the test suite: `spike-2c-email.ts`, `spike-2c-watch.ts`, `spike-2e.ts` (Composio; see its header), and `capture-2c.ts <source>` or `capture-2e.ts` to watch deliveries arrive.
