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
- Skeleton and loaded page put each section heading at the same y, within 1 px, on the 1280×800 desktop project (General and Schedule fully; Integrations and Skills only above their first variable-length list; see Key Decisions).
- Keep each file's line endings (`git ls-files --eol`); all files named here are LF.
- Lint is `--max-warnings 0`. The pages already disable `react-hooks/set-state-in-effect` with a reasoned comment for a fetch on mount; the hook is the one place that needs it now.
- Locally run e2e as `pnpm run test:e2e --global-timeout=1800000 <spec names>`, in the background, and only the specs this plan touches (see CLAUDE.md).

## File Map

- `apps/web/lib/use-load.ts` (create): the hook.
- `apps/web/components/clots/load-failed.tsx` (create): the failure panel.
- `apps/web/components/clots/settings/settings-skeletons.tsx` (create): the five page skeletons.
- `apps/web/components/clots/settings/general.tsx`, `schedule.tsx`, `keys.tsx`, `skills.tsx`, `claude-section.tsx`, `integrations.tsx` (modify): use the hook, skeleton and panel.
- `apps/web/lib/integrations.ts` (modify): `useIntegrations` built on `useLoad`.
- `apps/web/e2e/fake-daemon.mts` (modify): `/fail` control.
- `apps/web/e2e/helpers.ts` (modify): `failRoute`, `clearFailures`, `expectSameLayout`. `apps/web/e2e/global-setup.ts` (modify): clear failures.
- `apps/web/e2e/load-states.spec.ts` (create): all e2e for this feature.
- `apps/web/tests/use-load.test.tsx`, `apps/web/tests/load-failed.test.tsx` (create).
- Claude Design: "Clots Web UI" and "Clots" artifacts (update); `CLAUDE.md` (one convention line).

## Key Decisions & Gotchas

- **`useLoad` shape** (cross-task contract):
  ```ts
  useLoad<T>(fetcher: () => Promise<T>, options?: { onData?: (data: T) => void; reloadOn?: unknown }): {
    data: T | undefined; setData: (next: T) => void;
    status: "loading" | "ready" | "failed"; failure: string | undefined;
    retrying: boolean; retry: () => Promise<void>; reload: (o?: { loud?: boolean }) => Promise<void>;
  }
  ```
  `reload()` is a quiet load (no status change on failure once there is data; before the first success a failure sets `failed`). `reload({ loud: true })` also toasts `readableError(error, "Couldn't refresh this page.")` on a failure that leaves old data showing; pages use it after the person's own write (see below). `retry()` is `reload()` plus `retrying`. `reloadOn` is one value; the hook reloads when it changes (Keys passes `version`), which avoids a `deps` array that `react-hooks/exhaustive-deps` cannot check. `setData` exists for a page that writes the data itself (Keys' restart polling, a save's response). Keep `fetcher` and `onData` in refs so callers can pass inline functions without re-triggering the load. Both `reload` and `retry` return a promise that settles when their own call does and **never rejects**, because Skills and the Claude row await them to order what they do next (`skills.tsx` Update button, `claude-section.tsx` `stopAndClose`).
- **Late answers:** each call gets an increasing number; an answer is applied if it is newer than the last one applied, and dropped if older. (Not "only the latest issued call may write": Keys reloads when `version` changes, and with both `/integrations` and `/keys` slow, discarding the first `/keys` answer would double its wait.) `setData` and any write a page makes count as an applied answer, so a reload that began before a save can never land after it (General's and Schedule's Save call `setData(response)`). `retrying` is cleared in the retry call's own `finally`, whatever its number, so a resync reload that overtakes it cannot leave "Retrying…" on forever.
- **Strict Mode** (`reactStrictMode: true`, and e2e runs the dev server): effects mount, clean up and mount again. Any "alive" flag must be set `true` in the mount effect body, not only initialised with `useRef(true)`, or the page keeps its skeleton forever in dev. Run the hook's unit tests inside `<StrictMode>`.
- **After the person's own write** (Keys save and remove, Skills remove, update and import, the Claude sign-in finishing) reload with `{ loud: true }` and await it, so a failed refresh is not hidden by the "failed reload keeps data" rule.
- **Stream resync and visibility:** `useAppState().onResync(reload)` and a `visibilitychange` listener that reloads when `document.visibilityState === "visible"`. Both go through `reload`, so a healthy page does a silent refetch and never flickers.
- **General and Schedule drop their `saved` state and use the hook's `data` as the saved copy; only `form` stays their own.** Dirty is `form` against `data`. The hook's `onData` is where each page sets `form`. General's existing merge (a dirty form keeps its edits, except a public URL field the person left untouched follows the new value) becomes General's `onData`, so a reload from `config.changed`, resync or focus all use that one rule. Schedule's rule is simpler: set `form` only if not dirty. Their `config.changed` subscribers keep their event filters and call `reload()` instead of `api` directly. The `dirtyNow` and `savedUrl` refs stay.
- **Save stays disabled with no form** (General and Schedule): the header renders with `<Button disabled>` while `status !== "ready"`; do not render the `<form>` until there is data.
- **Keys** loads in `Keys` (rendered inside `IntegrationsSettings`), so it has its own `useLoad`, its own skeleton rows and its own `LoadFailed` inside the Keys `Section`. `pollRestart` calls `setData`. `version` is passed as `reloadOn`.
- **Integrations** (`useIntegrations`) keeps returning `{ overview, reload }` and adds `status`, `failure`, `retrying`, `retry`. Its other consumers (`integration-dialog/pick-step.tsx` and `new-clot-tools.tsx`) destructure only `overview` and `reload`, so adding fields is safe; do not change what those two return (`reload` now returns a promise, which they ignore). The page's sections are Inboxes, **Composio** (the tools; its real title) and, when the daemon reports any, **MCP servers**. While the overview has failed, Inboxes and Composio each hold a `LoadFailed`, both calling the same `retry`; the skeleton shows in both while loading.
- **`LoadFailed`'s Retry is `type="button"`.** The shared `Button` sets no `type`, and the Claude row sits inside General's `<form>`: a default submit button would send `PUT /settings/general` and save a half-made edit.
- **Claude row placeholder:** its `h-14` skeleton is not the height of the loaded `[data-claude-account]` row, so General's headings below it move when `/claude-login` answers (it starts only after General's form renders). Make the placeholder the real row's height, and have the layout check wait for `[data-claude-account]` before it measures.
- **The 1 px layout rule is exact only where the skeleton can match.** General and Schedule: every section heading. Integrations and Skills: a list's length depends on data (the fake Skills data has 2 plugins, 3 skills and 1 rule; the fake MCP server adds a section), so check only the headings above the first variable-length list, and that no skeleton row count is zero. The check must wait until the "Loading …" status element is gone and the page's real control is enabled (the skeleton's own disabled Save would otherwise satisfy a wait for "Save").
- **File name:** `components/clots/skeletons.tsx` already exists (the chat's and the Clots list's), so the new file is `components/clots/settings/settings-skeletons.tsx`.
- **Skills** has one `fetchImported()` (plugins, skills, rules, integrations in a `Promise.all`; the integrations part already swallows its own failure on purpose and stays that way). One `LoadFailed` replaces the three lists; the Import section (the picker) stays but disabled, as it is while `data` is undefined now.
- **Claude sign-in row**: replace the `failed` flag and the plain line with `useLoad(() => apiParsed(claudeLoginStatusSchema, "/claude-login"))`; its dialog's `onSignedIn` calls `reload()`.
- **Skeletons duplicate labels** from the pages (e.g. `FieldRow label="Time zone"`). That is deliberate: the e2e layout-shift check is the guard. Do not extract page row constants unless a page is already being restructured. Skeleton controls use `Skeleton` from `@/components/ui/skeleton` with the classes of the control they stand for (`w-28` for a time select, the stepper's width, a switch's `h-5 w-9`); read each control's real class before choosing.
- **Fake daemon `/fail` control:** extend the existing `api.route` wrapper (which already has `slowMs` and the `/slow` control) with a `failing` map from route pattern to `{ mode: "error" | "slow"; ms?: number }`; keep `/slow` working by making it an alias that fills the map for `/clots` and `/clots/:clot/messages`, so there is one mechanism. On a GET whose pattern is in the map: `error` returns `new ApiResult(500, { error: "e2e: failing" })`; `slow` waits `ms` then continues. Control body `{ route: "/settings/general", mode: "error" | "slow" | null, ms?: number }`; `null` puts it right. `/fail` with `{ clear: true }` clears all. Reset on the fake daemon's existing reset path if there is one (look for where `failedOnce.clear()` runs, ~line 359). Check that routes registered later (`/claude-login`, `/plugins`, `/rules`, `/skills`, `/keys`, `/integrations`, `/settings/*`) go through the wrapper: it is installed on the `api` instance before they register, but confirm for `fake-import.mts` and `fake-claude-login.mts`, which receive `api` as an argument.
- **Web side of a 500:** `/api/d/*` passes the daemon's status through, so the hook sees an `ApiFailure(500)` and `readableError` gives its generic sentence; the "can't reach the daemon" sentence is already covered by `readable-error.test.ts`, so e2e only drives status 500.
- **Test hygiene:** the fake daemon is reused between local runs, so an interrupted run (Ctrl-C, the 30 minute limit) can leave a route failing. Clear it in `beforeEach` and `afterEach` of `load-states.spec.ts` (`control(request, "/fail", { clear: true })`), and also in `global-setup.ts` (a best-effort POST to the control port, after the warm-up, ignoring failure).
- **One set of e2e helpers, one table.** Put `failRoute`, `clearFailures` and `expectSameLayout(page, path, route, ...)` in `e2e/helpers.ts`, and drive `load-states.spec.ts` from a table of pages (path, failing route, loaded marker, skeleton label) so Tasks 3–5 add rows, not copies of the routine.

## Tasks

### Task 1: `useLoad`
**Files:** `apps/web/lib/use-load.ts` (create), `apps/web/tests/use-load.test.tsx` (create; `// @vitest-environment jsdom`)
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
- A change in `reloadOn` reloads; a changed inline `fetcher` identity alone does not.
- Given two calls where the newer answers first and the older second, the older answer is dropped; given the older answering first, both apply in order (newer-than-last-applied rule).
- `setData(x)` while a reload is in flight: the reload's later answer does not overwrite `x`.
- Retry overtaken by a resync reload (the retry's answer is dropped as stale): `retrying` is still false afterwards.
- `reload()` and `retry()` return promises that resolve, never reject, even when the fetcher rejects; `reload({ loud: true })` toasts on a failure with data showing and `reload()` does not (mock `sonner`).
- Inside `<StrictMode>` the hook still reaches `ready` and calls `onData` once per successful answer.

**Done when:** `pnpm --filter web exec vitest run tests/use-load.test.tsx` passes; `pnpm run typecheck` and `pnpm run lint` are clean.

- [x] Task 1 complete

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

- [x] Task 2 complete

### Task 3: General and Schedule
**Files:** `general.tsx`, `schedule.tsx`, `settings-skeletons.tsx` (create: `GeneralSkeleton`, `ScheduleSkeleton`), `e2e/load-states.spec.ts`
**Interfaces:** Consumes `useLoad`, `LoadFailed`, `/fail`. Produces the skeleton pattern the later tasks follow: `export function XSkeleton()` returning the container from Global Constraints.

**Build:**
- General and Schedule: load with `useLoad`, seed `form` in `onData` and use `data` as the saved copy per Key Decisions (Save calls `setData(response)`); while `loading` render `<XSkeleton />`, while `failed` the header (Save disabled) then `<LoadFailed />`, otherwise the form as today.
- `GeneralSkeleton`: the same `PageHeader` (with a disabled Save), the same sections in order (the unlabelled first block with Time zone, Theme, Content width and Public URL; then "Claude" with its one-row `Skeleton`; then "Clots", "Incoming events", "Spending") with real `FieldRow` labels and help text and control-shaped blocks; conditional rows start collapsed. `ClaudeSection` (rendered by General, with its own `/claude-login` load, Task 5) is skeleton-shaped here only until General's form is there.
- `ScheduleSkeleton`: header, the time-zone line, "Scarce hours" and "Lead-in hours" sections with seven day rows each (`Windows` is the real row; read it for the row's height), and the "Hold when usage reaches" row.
- Remove the old `.catch(() => undefined)` loaders and `if (!form) return <PageHeader … />` early returns.

**Tests (behaviours) (e2e):**
- With `/settings/general` failing: header "General" and the panel with the readable sentence are visible, Save is disabled, no form field is rendered. Same for Schedule with `/settings/schedule`.
- Clicking Retry after clearing the route shows the form and removes the panel; the Save button is enabled.
- A fired stream resync (use `gotoLive` and the fake daemon's existing way to drop and restore the stream, see `stream-loss.spec.ts`) while failed, with the route cleared, shows the form without a click.
- Given a loaded page with unsaved edits, a failed reload (route set to `error`, then a resync) leaves the form and its edits as they are and shows no panel.
- Layout shift: set the route to `slow` (2500 ms), open the page, wait for the status element `Loading General`, record the y of every `h2` (and the first field label), then wait until that status element is gone, Save is enabled and (General) `[data-claude-account]` is visible, record again; each pair equal within 1 px. Same for Schedule. Use the shared helper from `e2e/helpers.ts`.
- Clicking the Claude section's Retry (with `/claude-login` failing) sends no `PUT /settings/general` and shows no "Saved" toast (it sits inside General's form; compare `sign-in.spec.ts:113`).
- No serious accessibility violations on the failed panel and on each skeleton (`expectNoSeriousViolations`), light and dark.
- Existing specs `settings-config`, `settings-layout`, `settings`, `sign-in` still pass.

**Done when:** `pnpm run test:e2e --global-timeout=1800000 load-states settings-config settings-layout settings sign-in` passes.

- [x] Task 3 complete

### Task 4: Integrations and Keys
**Files:** `lib/integrations.ts`, `integrations.tsx`, `keys.tsx`, `settings-skeletons.tsx` (add `IntegrationsSkeleton`, `KeysSkeleton`), `e2e/load-states.spec.ts`
**Interfaces:** Consumes the Task 3 skeleton pattern. Produces `useIntegrations(): { overview; reload; status; failure; retrying; retry }`.

**Build:**
- `useIntegrations` on `useLoad` with `subscribe` for `integration.status` → `reload` (as now). `IntegrationsSkeleton` is the Inboxes and Composio sections' headings (with their disabled Add buttons) and two rows each; `KeysSkeleton` is the Keys section with its disabled Add key button and rows.
- Keys: `useLoad` with `reloadOn: version`, `config.changed` → `reload`, `pollRestart` uses `setData`. `LoadFailed` inside the Keys section only; the rest of the page stays usable.
- Both sections show their own `LoadFailed` when their own load failed; Retry reloads only that section's data.

**Tests (behaviours) (e2e):**
- `/integrations` failing: header plus a panel in each of Inboxes and Composio; the Keys section still lists keys. `/keys` failing: Keys section panel, the Inboxes and Composio lists still show.
- Retry on either recovers that section only.
- Layout shift check with `/integrations` and `/keys` set to `slow`: the Inboxes and Composio headings at the same y within 1 px before and after (the helper's relaxed rule; the Keys heading sits below a data-dependent MCP servers section).
- After a Keys remove with `/keys` set to `error` just before the follow-up reload, a toast says the list could not be refreshed (the loud reload).
- Accessibility check as in Task 3.
- Existing `integrations` and `account-keys` specs pass.

**Done when:** `pnpm run test:e2e --global-timeout=1800000 load-states integrations account-keys` passes.

- [x] Task 4 complete

### Task 5: Skills and the Claude sign-in row
**Files:** `skills.tsx`, `claude-section.tsx`, `settings-skeletons.tsx` (add `SkillsSkeleton`), `e2e/load-states.spec.ts`

**Build:**
- Skills: `useLoad(fetchImported)`; visibility reload now comes from the hook, so remove the page's own `visibilitychange` effect. `SkillsSkeleton` is the Import, Plugins, Skills and Rules section headings with two rows in each list. `failed` → one `LoadFailed` replacing the three lists.
- Claude sign-in row: per Key Decisions; the existing one-row skeleton (`data-claude-loading`) stays, since e2e uses it.

**Tests (behaviours) (e2e):**
- `/plugins` failing: Skills page shows the panel instead of the Plugins, Skills and Rules lists; the Import picker is disabled; Retry after clearing shows the lists.
- `/claude-login` failing: on General, with the rest of General loaded, the "Claude" section holds the panel; Retry shows the account row.
- Layout shift check with `/plugins` slow: the headings above the first variable-length list (Import from Claude Code, Plugins) at the same y within 1 px.
- The Claude row's skeleton is the height of the loaded `[data-claude-account]` row (no heading below it moves when it answers).
- Skills' Update button stays disabled until its follow-up reload settles (a second click cannot send a second update).
- Accessibility check.
- Existing `import`, `settings` specs pass.

**Done when:** `pnpm run test:e2e --global-timeout=1800000 load-states import settings` passes.

- [x] Task 5 complete

### Task 6: Documents and the full affected set
**Files:** Claude Design artifacts, `CLAUDE.md`.

**Build:**
- Claude Design: add the loading and failed states of General, Schedule, Integrations (with its Keys section), Skills and the Claude sign-in row to "Clots Web UI" (https://claude.ai/artifact/6cEazNWMA5h7eiTedSTuZw), and the `LoadFailed` panel and the settings-skeleton rule to "Clots" (https://claude.ai/artifact/C2iquQj5wikdWzjyFDaYmQ). Take the exact layout from the built pages in the browser (dev mode, per CLAUDE.md), not from this plan.
- `CLAUDE.md` Conventions: one line that a page the person waits on, loaded on the client (the settings pages), uses `useLoad` and `LoadFailed` and never a bare `.catch(() => undefined)`. Silent event-driven loaders (`use-clapboards`, `use-browser`) are not covered.
- Spec section 2 gets the built signature (`reloadOn`, promise-returning `reload`/`retry`, `setData`, the newer-than-applied rule) in place, as the design as built; section 4's layout rule gets the relaxed list-page form from Key Decisions.
- Run typecheck, lint, unit tests, and the specs of Tasks 3–5 together once, with the 30 minute limit.

**Done when:** `pnpm run typecheck && pnpm run lint && pnpm test` are clean, and the e2e set `load-states settings-config settings-layout settings sign-in integrations account-keys import` passes.

- [x] Task 6 complete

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
- **Expected:** 1. Inboxes and Composio list as usual; the Keys section holds the panel; Retry (after clearing) shows the keys. 2. Panels in Inboxes and Composio; the Keys section lists keys; one Retry (after clearing) restores both.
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

## Differences in execution

- **Task 1 / Global Constraints (lint):** `react-hooks/set-state-in-effect` does not fire in `useLoad` (state is set only after an `await`), so no disable comment was needed there; an unused directive is itself a warning under `--max-warnings 0`. Pages that call a hook's `reload` from an effect need no directive either unless lint says so.
- **Task 2 / fake daemon `/fail`:** the `reset` at ~line 359 of `fake-daemon.mts` is the onboarding/ClapFs reset, not a general one, so `/fail` is not cleared there; tests and `global-setup.ts` clear it explicitly. `/slow` is an alias over the same `failing` map (`/slow` with `ms: 0` removes it).
- **Task 3 / Key Decisions (skeleton shape):** a switch's real control is `h-6 w-10` (not `h-5 w-9`), and the row around a switch is 3 px taller than its 24 px box (a 27 px line box), so `SwitchSkeleton` is a `h-6.75` wrapper around the 24 px block. General's conditional rows ("Look every", "Weekly limit") start **expanded**, not collapsed: the daemon's defaults have both on, so that is the page as it most often loads and the only way the 1 px rule holds on the e2e config. Schedule's skeleton has weekdays on (two time blocks) and the weekend off, the daemon's default.
- **Task 3 / skeletons and focus:** each skeleton container has `tabIndex={0}` (and `outline-none`), not "nothing focusable": axe's `scrollable-region-focusable` fails on the page's scrolling area when a page-high skeleton holds nothing a keyboard can reach (its Save is disabled).
- **Task 3 / Claude row:** `ClaudeRowSkeleton` (exported from `settings-skeletons.tsx`, carries `data-claude-loading`) is built from `ListCard`/`ListRow` so it has the loaded row's height; it is used by `GeneralSkeleton` now and by `claude-section.tsx` in Task 5. The "Claude section Retry sends no PUT" e2e is written in Task 5, with the panel it needs.
- **Task 3 / existing specs:** a skeleton has the page's headings, so a heading no longer means "loaded". `settings-config.spec.ts` gets a `loaded(page)` wait (the "Loading …" status gone, 15 s) after each goto/reload of General or Schedule.
- **Task 3 / e2e:** the Retry test opens with `gotoLive` and makes the route `slow` (1500 ms) before the click, because the stream's own first resync would otherwise recover the page before the click. The "failed reload" test waits for `/api/d/clots` to answer 200 after `/kill` + `/start`, so the next test does not start on a connection the restart broke.
- **Task 4 / `useIntegrations`:** its return type is `Omit<UseLoad<Overview>, "data" | "setData"> & { overview }`, so `reload` is now `(o?: { loud?: boolean }) => Promise<void>`. Callers that hand it to a prop typed `(jobId) => void` (`IntegrationDialog`'s `onAdded`, `InboxDialog`'s `onSaved`) wrap it: `() => void reload()`. The overview page's own `remove` awaits `reload({ loud: true })`.
- **Task 4 / page structure:** `IntegrationsSkeleton` replaces the Inboxes and Composio sections while the overview loads (its status is "Loading Integrations"); `Keys` shows `KeysSkeleton` (status "Loading Keys") while its own load runs. While the overview has failed, the Add inbox and Add a tool buttons are disabled; Add key stays enabled when only Keys failed.
- **Task 4 / row geometry:** the skeleton's rows copy `ConnectionRow` (`py-2 pr-2 pl-3.5`, icon buttons `size-7.5`, 46 px a row), which is what lets the Composio heading (below two inbox rows) hold the 1 px rule. `load-states.spec.ts` drives the Integrations row of the table with `layoutRoutes: ["/integrations", "/keys"]`; the layout helper also checks that a list page's skeleton has `li` rows.
- **Task 5 / Claude row skeleton:** the one-row skeleton is no longer a single `Skeleton` but the loaded row's own `ListCard`/`ListRow` with blocks (`ClaudeRowSkeleton`, still carrying `data-claude-loading` and `aria-busy`), so it has the loaded row's height (65.75 px).
- **Task 5 / `SkillsSkeleton`:** it draws the real `PickerCard` (disabled) in the Import section. `PickerCard` draws nothing before hydration, so the layout check waits for the "Choose folder" button (`hydrated` option of `expectSameLayout`) before measuring the skeleton. The Import section of the failed page stays, picker disabled. `RowSkeletons` is no longer used by Skills (only by other lists).
- **Task 5 / e2e:** the Claude section Retry (no `PUT /settings/general`, no "Saved") test lives in Task 5's block of `load-states.spec.ts`, as Task 3's note says. The Skills "Update stays disabled" test forces a second click on the disabled button and counts the POSTs.
- **Task 6 / Claude Design:** done through the claude-artifacts tools. "Clots Web UI" gets one new board, `SettingsLoadStates.dc.html` (Desktop page, x 0, y 24240), with the loading and failed states of General, Schedule, Integrations (Keys included), Skills and the Claude row, drawn from the built pages' structure and sizes in plain HTML (the exact heights are in the spec and the skeleton file), not captured from the browser. "Clots" gets `components/LoadFailed` and `components/SettingsSkeleton` (README + preview each). Neither board was opened in a browser to look at.
- **Task 6 / spec:** section 4 names `settings-skeletons.tsx`, says conditional rows follow the defaults, that a skeleton's container is focusable, and the relaxed layout rule; the status is "built". Section 2 already had the built signature.
- **Task 6 / unit test:** `tests/settings-lists.test.tsx` expected the status "Loading"; Keys' skeleton is now "Loading Keys", and a test for its failed panel and Retry was added.
- **Check commands:** `pnpm run typecheck && pnpm run lint && pnpm test`, and `pnpm run test:e2e --global-timeout=1800000 load-states settings-config settings-layout settings sign-in integrations account-keys import` (102 passed, ~10 min on this machine). The dev server's first compile is slow here: a long e2e wait (15 s) is deliberate.

## Differences after review rounds

Round 1 (CodeRabbit-Plus full review of `46f7f0c`, 8 findings, all valid):

- **General and Schedule / Key Decisions (dirty form on a refresh):** a refresh no longer keeps the whole dirty form or only `publicUrl`. `rebaseEdits(form, before, next)` (`lib/rebase-edits.ts`, deep, arrays of equal length item by item) keeps the fields the person changed and takes every other from the new answer, so the found public address still follows and a quiet wait or weekday window changed meanwhile is not saved back over. Schedule's time zone always follows the daemon. The pages keep the last saved copy in `savedNow` (it replaced General's `savedUrl`).
- **`useLoad` interface:** gains `poll()` (an ordered read: applied like a load, returned, rejects on failure; returns the newer data when overtaken). `Keys`' restart poll uses it instead of `api` + `setKeys`, so a poll begun before a delete cannot restore the row. `useIntegrations`' return type omits `poll` too.
- **`useLoad` failures:** a failure of a call older than the last applied answer is dropped (no toast, no failed status).
- **`useLoad` visibility:** its own `visibilitychange` listener is gone: `useStream` already calls `onOpen`, which runs `onResync`, when the tab returns. The unit test now asserts a visibility event alone does not fetch again.
- **Keys / Add key:** disabled until the list is there (`keys === undefined`); the generic Add refuses a name already set ("Use Replace on its row"), except an account key that is not set yet. The Replace flow is unchanged.
- **Integrations:** the inbox-saved and tool-connected callbacks reload with `{ loud: true }`.
- **e2e:** `load-states.spec.ts` `beforeEach` also resets `/integrations/reset` and `/import/reset`.
- **Generated cache:** `apps/web/.impeccable/hook.cache.json` is removed from git and `.impeccable/` is in the root `.gitignore`.
- **Tests:** `rebase-edits.test.ts` (new), `use-load.test.tsx` (visibility, older failure, poll), `settings-lists.test.tsx` (Add key disabled).

Round 2 (review of `28d06a3`, 5 findings; 4 fixed, 1 declined):

- **General and Schedule / baseline:** `savedNow` advances synchronously with each accepted answer (in `onData` and in a `setSaved` wrapper around the hook's `setData`), not in an effect, so two answers settling in one batch do not share a baseline. The effect is removed. Only the pure merge is unit-tested (the batching itself has no component test).
- **Schedule / remote disable of an edited window:** `rebaseSchedule` (exported from `schedule.tsx`) keeps `on` from the form for a window whose `from`/`to` were edited, so Save cannot drop the edit; other windows still follow the file. `tests/rebase-schedule.test.ts`.
- **`useLoad.poll`:** a poll that fails after a newer answer was applied returns the current data instead of rejecting, so the restart indicator does not replace the status. Unit test added.
- **Declined: Keys Add as create-only at the daemon.** It would need a `create` flag on `PUT /keys/:name` in the daemon and `ui-api-schemas` for a cross-tab race (another tab adds the same name between this tab's load and its save); the page's own check already covers the normal case and an overwrite is a key replaced with one the person typed. Out of scope for a load-states stage.

Round 3 (review of `319d737`, 1 finding, fixed): `rebaseSchedule` keeps the whole local window (both times and the switch) when the incoming row is off and its times were edited, since the daemon fills disabled rows with placeholder times; an incoming active row still merges field by field. The regression test has an untouched endpoint that differs in the disabled row. No further review round (one finding).
