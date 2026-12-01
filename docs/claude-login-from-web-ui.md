# Signing each Clot in to Claude from the web UI

This is a queued idea, not a spec. Nothing is decided in detail yet beyond the two parts below; when the work starts it gets its own spec and plan in `.superpowers/`.

## The problem

Signing a Clot's container in to Claude is a manual step today: `docker exec -it clot-<name> claude /login`, then a daemon restart (README, "Deploy on a server"). The web UI's onboarding checklist (webhook, tools, push-branch) has no Claude sign-in step.

Without a login a container uses the `CLAUDE_CODE_OAUTH_TOKEN` from `.env`, which has no claude.ai connectors (Claude Docs and the like) and no plan limits. The goal is to get the connectors and the limits without a terminal step per Clot.

## Two parts

1. **Daemon-driven login.** The daemon runs `docker exec` with a pty, captures the sign-in URL that `claude /login` prints, and sends it to the UI. The UI shows an "Open Claude to sign in" button and a field for the code the browser shows afterwards; the daemon writes the code to the process's stdin. No terminal is involved. First check whether the CLI has a non-interactive login mode, because the output parsing depends on the CLI's prompt wording.
2. **Reuse one login across Clots.** A button copies `/home/clot/.claude/.credentials.json` from a logged-in container into the other containers' `<name>-home` volumes (`docker cp` or a throwaway container). Test refresh-token behaviour with one login in several containers first.

## Possible companions (not chosen, so ask before including)

- A "Sign in to Claude" onboarding checklist step that ticks via `hasOwnLogin()`.
- Re-running `hasOwnLogin` / `ownLogins` without a daemon restart.
- A Settings indicator for each Clot's sign-in state.

## Relevant code

`hasOwnLogin` and `sessionEnv` in `src/agent/container.ts`; `ownLogins` and `accountClot` in `src/daemon.ts`; `src/onboarding/checklist.ts`; `web/components/clots/onboarding-card.tsx`.
