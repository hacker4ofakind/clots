# Settings load states Implementation Plan

> **Execution workflow** — Use `pro-skills:executing-plans` for session roles, manual verification, and recording deviations. The executor implements the tasks with TDD and tracks them with the checkboxes.

**Goal:** Every client-loaded settings page shows a skeleton shaped like the page while it loads, and an inline panel with a Retry button when its first load fails.
**Specs:** `.superpowers/specs/2026-12-09-clots-settings-load-states-design.md`
**Architecture:** One hook (`useLoad`) owns the load, retry, reload-on-resync and reload-on-visible logic and replaces the pages' one-off loaders. One component (`LoadFailed`) is the failure panel. One file of skeletons is built from the pages' own primitives (`PageHeader`, `Section`, `FieldRow`, `ListCard`). The fake daemon gets a control that makes a route fail or answer late, so e2e can drive every state.
**Tech Stack:** Next.js (client components), React, Tailwind, Phosphor icons, vitest + Testing Library (jsdom), Playwright + axe.

## Global Constraints

- Desktop only: settings is not reachable from a phone; no phone layout work.
- A failed reload never replaces data already on screen and shows no panel or toast.
- Failure text is `readableError(error, "Couldn't load this page.")`; never raw `ApiFailure.message`.
- Panel button labels: `Retry`, and `Retrying…` (with the real ellipsis character) while it runs.
- Skeleton containers: `role="status"`, `aria-busy="true"`, `aria-label="Loading General"` (the page's own name: `Loading Schedule`, `Loading Integrations`, `Loading Skills and plugins`).
- Skeleton and loaded page put each section heading at the same y, within 1 px, on the 1280×800 desktop project.
- Keep each file's line endings (`git ls-files --eol`); all files named here are LF.
- Lint is `--max-warnings 0`. The pages already disable `react-hooks/set-state-in-effect` with a reasoned comment for a fetch on mount; the hook is the one place that needs it now.
- Locally run e2e as `pnpm run test:e2e --global-timeout=1800000 <spec names>`, in the background, and only the specs this plan touches (see CLAUDE.md).

## File Map

- `apps/web/lib/use-load.ts` (create): the hook.
- `apps/web/components/clots/load-failed.tsx` (create): the failure panel.
- `apps/web/components/clots/settings/skeletons.tsx` (create): the five page skeletons.
- `apps/web/components/clots/settings/general.tsx`, `schedule.tsx`, `keys.tsx`, `skills.tsx`, `claude-section.tsx`, `integrations.tsx` (modify): use the hook, skeleton and panel.
- `apps/web/lib/integrations.ts` (modify): `useIntegrations` built on `useLoad`.
- `apps/web/e2e/fake-daemon.mts` (modify): `/fail` control.
- `apps/web/e2e/load-states.spec.ts` (create): all e2e for this feature.
- `apps/web/tests/use-load.test.ts`, `apps/web/tests/load-failed.test.tsx` (create).
- Claude Design: "Clots Web UI" and "Clots" artifacts (update); `CLAUDE.md` (one convention line).

## Key Decisions & Gotchas

- **`useLoad` shape** (cross-task contract):
  ```ts
  useLoad<T>(fetcher: () => Promise<T>, options?: { onData?: (data: T) => void; deps?: unknown[] }): {
    data: T | undefined; setData: (next: T) => void;
    status: "loading" | "ready" | "failed"; failure: string | undefined;
    retrying: boolean; retry: () => void; reload: () => void;
  }
  ```
  `reload()` is a quiet load (no status change on failure once there is data; before the first success a failure sets `failed`). `retry()` is `reload()` plus `retrying`. `deps` reload when they change (Keys uses it for `version`). `setData` exists for Keys' restart polling, which writes the list itself. Keep `fetcher` and `onData` in refs so callers can pass inline functions without re-triggering the load.
- **Late answers:** a sequence number per hook; only the latest call may write state. Also an `alive` ref cleared on unmount.
- **Stream resync and visibility:** `useAppState().onResync(reload)` and a `visibilitychange` listener that reloads when `document.visibilityState === "visible"`. Both go through `reload`, so a healthy page does a silent refetch and never flickers.
- **General and Schedule keep their own `saved` / `form` state.** The hook's `onData` is where each page sets them. General's existing merge (a dirty form keeps its edits, except a public URL field the person left untouched follows the new value) becomes General's `onData`, so a reload from `config.changed`, resync or focus all use that one rule. Schedule's rule is simpler: set `saved`; set `form` only if not dirty. Their `config.changed` subscribers keep their event filters and call `reload()` instead of `api` directly. The `dirtyNow` and `savedUrl` refs stay.
- **Save stays disabled with no form** (General and Schedule): the header renders with `<Button disabled>` while `status !== "ready"`; do not render the `<form>` until there is data.
- **Keys** loads in `Keys` (rendered inside `IntegrationsSettings`), so it has its own `useLoad`, its own skeleton rows and its own `LoadFailed` inside the Keys `Section`. `pollRestart` calls `setData`. `version` goes in `deps`.
- **Integrations** (`useIntegrations`) keeps returning `{ overview, reload }` and adds `status`, `failure`, `retrying`, `retry`. Its other consumers (`integration-dialog/pick-step.tsx` and `new-clot-tools.tsx`) destructure only `overview` and `reload`, so adding fields is safe; do not change what those two return. The Integrations page puts one `LoadFailed` in the Inboxes section and one in the Tools section while the overview has failed, both calling the same `retry`; the skeleton shows in both while loading.
- **Skills** has one `fetchImported()` (plugins, skills, rules, integrations in a `Promise.all`; the integrations part already swallows its own failure on purpose and stays that way). One `LoadFailed` replaces the three lists; the Import section (the picker) stays but disabled, as it is while `data` is undefined now.
- **Claude sign-in row**: replace the `failed` flag and the plain line with `useLoad(() => apiParsed(claudeLoginStatusSchema, "/claude-login"))`; its dialog's `onSignedIn` calls `reload()`.
- **Skeletons duplicate labels** from the pages (e.g. `FieldRow label="Time zone"`). That is deliberate: the e2e layout-shift check is the guard. Do not extract page row constants unless a page is already being restructured. Skeleton controls use `Skeleton` from `@/components/ui/skeleton` with the classes of the control they stand for (`w-28` for a time select, the stepper's width, a switch's `h-5 w-9`); read each control's real class before choosing.
- **Fake daemon `/fail` control:** extend the existing `api.route` wrapper (which already has `slowMs`) with a `failing` map from route pattern to `{ mode: "error" | "slow"; ms?: number }`. On a GET whose pattern is in the map: `error` returns `new ApiResult(500, { error: "e2e: failing" })`; `slow` waits `ms` then continues. Control body `{ route: "/settings/general", mode: "error" | "slow" | null, ms?: number }`; `null` puts it right. `/fail` with `{ clear: true }` clears all. Reset on the fake daemon's existing reset path if there is one (look for where `failedOnce.clear()` runs, ~line 359). Check that routes registered later (`/claude-login`, `/plugins`, `/rules`, `/skills`, `/keys`, `/integrations`, `/settings/*`) go through the wrapper: it is installed on the `api` instance before they register, but confirm for `fake-import.mts` and `fake-claude-login.mts`, which receive `api` as an argument.
- **Web side of a 500:** `/api/d/*` passes the daemon's status through, so the hook sees an `ApiFailure(500)` and `readableError` gives its generic sentence; the "can't reach the daemon" sentence is already covered by `readable-error.test.ts`, so e2e only drives status 500.
- **Test hygiene:** every e2e test that fails a route ends by clearing it (`afterEach` → `control(request, "/fail", { clear: true })`), or the next spec inherits the failure.

## Tasks

### Task 1: `useLoad`
**Files:** `apps/web/lib/use-load.ts` (create), `apps/web/tests/use-load.test.ts` (create; `// @vitest-environment jsdom`)
**Interfaces:** Produces the `useLoad` contract above.

**Build:**
- Implement per Key Decisions. Mock `@/components/clots/app-state` in the test with a `useAppState` that returns an `onResync` the test can fire (look at `composer-stop.test.tsx` for the mock style).
- `failure` is computed with `readableError(error, "Couldn't load this page.")` from `@/lib/readable-error`.

**Tests (behaviours):**
- Given a fetcher that resolves, status goes `loading` → `ready` and `data`/`onData` are set once.
- Given a first load that rejects, status is `failed`, `failure` is the readable sentence, `data` undefined; `retry()` sets `retrying` true until it resolves, then status `ready`.
- Given data loaded and a later reload that rejects, status stays `ready`, data unchanged, `failure` undefined.
- Resync event and `visibilitychange` to visible each call the fetcher once more; to hidden does not.
- Given two overlapping loads where the older resolves last, the older answer is dropped.
- After unmount a pending answer changes nothing (no state-update warning).
- A change in `deps` reloads; a changed inline `fetcher` identity alone does not.

**Done when:** `pnpm --filter web exec vitest run tests/use-load.test.ts` passes; `pnpm run typecheck` and `pnpm run lint` are clean.

- [ ] Task 1 complete

### Task 2: `LoadFailed` and the fake daemon's `/fail` control
**Files:** `apps/web/components/clots/load-failed.tsx` (create), `apps/web/tests/load-failed.test.tsx` (create), `apps/web/e2e/fake-daemon.mts` (modify)
**Interfaces:** Produces `LoadFailed({ message: string; retrying: boolean; onRetry: () => void })`; the `/fail` control above.

**Build:**
- Panel: a bordered card in the style of `ListCard` (read `list-card.tsx` and `status-page.tsx` for the tile classes), the `status-tile` look at a smaller size, Phosphor `WarningCircleIcon`, the message, an outline `Button` "Retry" / "Retrying…" (disabled while retrying). `role="alert"` on the panel; the icon is `aria-hidden`.
- Add the `/fail` control to the fake daemon as specified; no change to the daemon's real code.

**Tests (behaviours):**
- Renders the message and a "Retry" button; clicking calls `onRetry` once.
- With `retrying` the button reads "Retrying…", is disabled, and clicking does nothing.
- The panel has `role="alert"`.
- e2e smoke (in `load-states.spec.ts`, created here with one test): with `/settings/general` set to `error`, a `GET /api/d/settings/general` from the page returns 500; after `null`, 200.

**Done when:** `vitest run tests/load-failed.test.tsx` passes; the smoke test passes with `pnpm run test:e2e --global-timeout=1800000 load-states`.

- [ ] Task 2 complete

### Task 3: General and Schedule
**Files:** `general.tsx`, `schedule.tsx`, `skeletons.tsx` (create: `GeneralSkeleton`, `ScheduleSkeleton`), `e2e/load-states.spec.ts`
**Interfaces:** Consumes `useLoad`, `LoadFailed`, `/fail`. Produces the skeleton pattern the later tasks follow: `export function XSkeleton()` returning the container from Global Constraints.

**Build:**
- General and Schedule: load with `useLoad`, seed `saved`/`form` in `onData` per Key Decisions; while `loading` render `<XSkeleton />`, while `failed` the header (Save disabled) then `<LoadFailed />`, otherwise the form as today.
- `GeneralSkeleton`: the same `PageHeader` (with a disabled Save), the same sections in order (the unlabelled first block with Time zone, Theme, Content width and Public URL; then "Claude" with its one-row `Skeleton`; then "Clots", "Incoming events", "Spending") with real `FieldRow` labels and help text and control-shaped blocks; conditional rows start collapsed. `ClaudeSection` (rendered by General, with its own `/claude-login` load, Task 5) is skeleton-shaped here only until General's form is there.
- `ScheduleSkeleton`: header, the time-zone line, "Scarce hours" and "Lead-in hours" sections with seven day rows each (`Windows` is the real row; read it for the row's height), and the "Hold when usage reaches" row.
- Remove the old `.catch(() => undefined)` loaders and `if (!form) return <PageHeader … />` early returns.

**Tests (behaviours) (e2e):**
- With `/settings/general` failing: header "General" and the panel with the readable sentence are visible, Save is disabled, no form field is rendered. Same for Schedule with `/settings/schedule`.
- Clicking Retry after clearing the route shows the form and removes the panel; the Save button is enabled.
- A fired stream resync (use `gotoLive` and the fake daemon's existing way to drop and restore the stream, see `stream-loss.spec.ts`) while failed, with the route cleared, shows the form without a click.
- Given a loaded page with unsaved edits, a failed reload (route set to `error`, then a resync) leaves the form and its edits as they are and shows no panel.
- Layout shift: set the route to `slow` (2500 ms), open the page, wait for the status element `Loading General`, record the y of every `h2` (and the first field label), wait for the Save button, record again; each pair equal within 1 px. Same for Schedule.
- No serious accessibility violations on the failed panel and on each skeleton (`expectNoSeriousViolations`), light and dark.
- Existing specs `settings-config`, `settings-layout`, `settings`, `sign-in` still pass.

**Done when:** `pnpm run test:e2e --global-timeout=1800000 load-states settings-config settings-layout settings sign-in` passes.

- [ ] Task 3 complete

### Task 4: Integrations and Keys
**Files:** `lib/integrations.ts`, `integrations.tsx`, `keys.tsx`, `skeletons.tsx` (add `IntegrationsSkeleton`, `KeysSkeleton`), `e2e/load-states.spec.ts`
**Interfaces:** Consumes the Task 3 skeleton pattern. Produces `useIntegrations(): { overview; reload; status; failure; retrying; retry }`.

**Build:**
- `useIntegrations` on `useLoad` with `subscribe` for `integration.status` → `reload` (as now). `IntegrationsSkeleton` is the Inboxes and Tools sections' headings (with their disabled Add buttons) and two rows each; `KeysSkeleton` is the Keys section with its disabled Add key button and rows.
- Keys: `useLoad` with `deps: [version]`, `config.changed` → `reload`, `pollRestart` uses `setData`. `LoadFailed` inside the Keys section only; the rest of the page stays usable.
- Both sections show their own `LoadFailed` when their own load failed; Retry reloads only that section's data.

**Tests (behaviours) (e2e):**
- `/integrations` failing: header plus a panel in each of Inboxes and Tools; the Keys section still lists keys. `/keys` failing: Keys section panel, the Inboxes and Tools lists still show.
- Retry on either recovers that section only.
- Layout shift check with `/integrations` and `/keys` set to `slow`: section headings at the same y within 1 px before and after.
- Accessibility check as in Task 3.
- Existing `integrations` and `account-keys` specs pass.

**Done when:** `pnpm run test:e2e --global-timeout=1800000 load-states integrations account-keys` passes.

- [ ] Task 4 complete

### Task 5: Skills and the Claude sign-in row
**Files:** `skills.tsx`, `claude-section.tsx`, `skeletons.tsx` (add `SkillsSkeleton`), `e2e/load-states.spec.ts`

**Build:**
- Skills: `useLoad(fetchImported)`; visibility reload now comes from the hook, so remove the page's own `visibilitychange` effect. `SkillsSkeleton` is the Import, Plugins, Skills and Rules section headings with two rows in each list. `failed` → one `LoadFailed` replacing the three lists.
- Claude sign-in row: per Key Decisions; the existing one-row skeleton (`data-claude-loading`) stays, since e2e uses it.

**Tests (behaviours) (e2e):**
- `/plugins` failing: Skills page shows the panel instead of the Plugins, Skills and Rules lists; the Import picker is disabled; Retry after clearing shows the lists.
- `/claude-login` failing: on General, with the rest of General loaded, the "Claude" section holds the panel; Retry shows the account row.
- Layout shift check with `/plugins` slow.
- Accessibility check.
- Existing `import`, `settings` specs pass.

**Done when:** `pnpm run test:e2e --global-timeout=1800000 load-states import settings` passes.

- [ ] Task 5 complete

### Task 6: Documents and the full affected set
**Files:** Claude Design artifacts, `CLAUDE.md`.

**Build:**
- Claude Design: add the loading and failed states of General, Schedule, Integrations (with its Keys section), Skills and the Claude sign-in row to "Clots Web UI" (https://claude.ai/artifact/6cEazNWMA5h7eiTedSTuZw), and the `LoadFailed` panel and the settings-skeleton rule to "Clots" (https://claude.ai/artifact/C2iquQj5wikdWzjyFDaYmQ). Take the exact layout from the built pages in the browser (dev mode, per CLAUDE.md), not from this plan.
- `CLAUDE.md` Conventions: one line that a client-side page load uses `useLoad` and `LoadFailed`, never a bare `.catch(() => undefined)`.
- Run typecheck, lint, unit tests, and the specs of Tasks 3–5 together once, with the 30 minute limit.

**Done when:** `pnpm run typecheck && pnpm run lint && pnpm test` are clean, and the e2e set `load-states settings-config settings-layout settings sign-in integrations account-keys import` passes.

- [ ] Task 6 complete

## Manual Verification Checklist

**Shared setup:** from the repository root, in two terminals, use the e2e stack's fixed ports and environment:

```powershell
$env:CLOTS_DAEMON_URL="http://127.0.0.1:8791"; $env:CLOTS_UI_SECRET="e2e-secret"; $env:CLOTS_UI_DEV_OWNER="owner@example.com"; $env:CLOTS_UI_DEV_HOST="localhost"; $env:FAKE_DAEMON_PORT="8791"; $env:NEXT_DIST_DIR=".next-e2e"; $env:CLOTS_E2E_HARNESS="1"; cd apps/web; node --import tsx e2e/fake-daemon.mts
```

```powershell
$env:CLOTS_DAEMON_URL="http://127.0.0.1:8791"; $env:CLOTS_UI_SECRET="e2e-secret"; $env:CLOTS_UI_DEV_OWNER="owner@example.com"; $env:CLOTS_UI_DEV_HOST="localhost"; $env:NEXT_DIST_DIR=".next-e2e"; $env:CLOTS_E2E_HARNESS="1"; cd apps/web; node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON server.mts --dev -H 127.0.0.1 -p 3100
```

Open `http://localhost:3100` in the browser at a desktop width (1280×800). Failing a route: `curl -X POST http://127.0.0.1:8792/fail -H "content-type: application/json" -d '{"route":"/settings/general","mode":"error"}'`; putting it right: same with `"mode":null`; slow: `"mode":"slow","ms":4000`; everything: `{"clear":true}`. Stop both servers when done.

#### MV-1: General shows a skeleton like itself, then the page
- **Setup:** `/fail` `/settings/general` slow 4000.
- **Steps:** 1. Open `/settings/general`. 2. Look at the page for 4 s, then after it loads.
- **Expected:** At once the header "General" with a disabled Save, and rows with the real labels ("Time zone", "Theme", "Content width", "Public URL") and grey blocks for the controls, under the section headings "Clots", "Incoming events", "Spending". After the load the headings are at the same places (no jump). Not expected: a blank page.
- **Method:** Browser

#### MV-2: General failed
- **Setup:** `/settings/general` mode `error`.
- **Steps:** 1. Open `/settings/general`.
- **Expected:** The header "General" with Save disabled, and below it a panel with a warning icon, a sentence, and a "Retry" button. No form fields, no skeleton.
- **Method:** Browser

#### MV-3: Retry recovers
- **Setup:** MV-2 state.
- **Steps:** 1. `/fail` `/settings/general` null. 2. Click Retry.
- **Expected:** The panel goes (the button reads "Retrying…" meanwhile), the form shows, Save is enabled.
- **Method:** Browser

#### MV-4: A failed reload leaves a loaded page alone
- **Setup:** `/settings/general` loaded; change "Workers at once" without saving.
- **Steps:** 1. `/fail` `/settings/general` error. 2. Switch to another tab and back.
- **Expected:** The form and the unsaved edit are exactly as they were; no panel, no toast.
- **Method:** Browser

#### MV-5: Schedule failed and skeleton
- **Steps:** as MV-1 to MV-3 with `/settings/schedule`; the skeleton has the sections "Scarce hours" and "Lead-in hours" with seven day rows each, and a "Hold when usage reaches" row.
- **Expected:** as in MV-1 to MV-3.
- **Method:** Browser

#### MV-6: Integrations sections fail separately
- **Steps:** 1. `/fail` `/keys` error; open `/settings/integrations`. 2. Clear, then `/fail` `/integrations` error; reload the page.
- **Expected:** 1. Inboxes and Tools list as usual; the Keys section holds the panel; Retry (after clearing) shows the keys. 2. Panels in Inboxes and Tools; the Keys section lists keys; one Retry (after clearing) restores both.
- **Method:** Browser

#### MV-7: Skills failed
- **Steps:** `/fail` `/plugins` error; open `/settings/skills`; then clear and Retry.
- **Expected:** One panel in place of the Plugins, Skills and Rules lists; the Import picker is disabled; after Retry the lists show and the picker is enabled.
- **Method:** Browser

#### MV-8: The Claude sign-in row
- **Steps:** `/fail` `/claude-login` error; open the page that holds the "Sign in to Claude" row (General); then clear and Retry.
- **Expected:** The panel sits in that row; after Retry the account row shows with its "Sign in" button.
- **Method:** Browser

#### MV-9: Comes back by itself
- **Setup:** `/settings/schedule` error, page showing the panel.
- **Steps:** 1. `/fail` `/settings/schedule` null. 2. Switch to another browser tab and back.
- **Expected:** The form appears without a click on Retry.
- **Method:** Browser

#### MV-10: Real daemon down
- **Steps:** with the real daemon not running, start `pnpm run web` (dev) as CLAUDE.md says and open `/settings/general`.
- **Expected:** The panel's sentence is "Can't reach the Clots daemon. Check that it is running, then try again."
- **Method:** `[user-only]`: needs the user's own dev environment and Tailscale-gated access.

## Out of Scope

- Chat, Waiting, New Clot and onboarding loading and failure handling; Manage Clots (no client load).
- Save and other write errors (toasts and field errors stay).
- A shared skeleton generator or row constants shared between pages and skeletons.
- Phone layouts.
