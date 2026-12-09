# Clots: settings load states

Date: 2026-12-09
Status: built.
Follow-up to the web UI (`2026-11-23-clots-stage-4a-web-ui-design.md`). That stays as built; this one gives the settings
pages a loading state that looks like the page and a failure state with a way out.

## 1. What it delivers

A settings page whose data cannot be loaded must say so and let the person try again. Today:

- General and Schedule show only their header, forever (`.catch(() => undefined)` swallows the failure).
- Keys and Integrations show skeleton rows forever, with no word that anything failed.
- Skills and the Claude sign-in show a plain line, with no way to retry.
- While loading, General and Schedule show nothing but a header, and the other pages show two generic rows.

After this change:

- Every page that loads its data on the client shows a **skeleton shaped like the page** while it loads.
- If the first load fails it shows an **inline panel with a readable sentence and a Retry button**, in place of the content.
- A page that failed or reloaded in the background loads again by itself when the connection returns or the tab comes
  back, and a failed reload never replaces data that is already on screen.

Settings is not reachable from a phone (`PhoneRedirect` sends a phone to the Clots list), so this is designed for the
desktop layout only.

**Pages.** General, Schedule, Keys (the Keys section of Settings, Integrations), Integrations, Skills and plugins, and the
Claude sign-in row. Manage Clots reads the app state, has no load of its own, and is not
changed.

**Not changed.** Chat, Waiting, New Clot and onboarding keep their own loading and failure handling. Saves and other
writes keep their toasts and field errors.

## 2. `useLoad`

`apps/web/lib/use-load.ts`:

```ts
useLoad<T>(fetcher: () => Promise<T>, options?: { onData?: (data: T) => void; reloadOn?: unknown }):
  { data: T | undefined; setData: (next: T) => void; status: "loading" | "ready" | "failed"; failure: string | undefined;
    retrying: boolean; retry: () => Promise<void>; reload: (o?: { loud?: boolean }) => Promise<void>;
    poll: () => Promise<T> }
```

- Loads on mount. `status` is `loading` until the first answer, `ready` once there is data, `failed` when the first load
  failed and there is no data.
- `failure` is `readableError(error, "Couldn't load this page.")`, so a daemon that is down, a timeout and any other
  failure each get the sentence the app already uses for them.
- `retry()` loads again. `retrying` is true while it runs; the status stays `failed` until it succeeds.
- It loads again by itself when the stream resyncs (`onResync` from the app state). The stream calls it when it opens
  and when the tab becomes visible again (`useStream`), so a tab return reloads through it; the hook has no
  visibility listener of its own, which would fetch twice.
- A reload that fails while there is data keeps the data and the `ready` status: no panel, no toast. The next resync
  tries again.
- An answer is applied if it is newer than the last one applied and dropped if older, and a failure of a call older than
  the last applied answer is dropped too (no toast, no failed status); `setData` (a page's own write, such
  as a save's response) counts as applied, so a reload that began before a save never lands after it.
- `poll()` is an ordered read for a page that polls (Keys' restart poll): it is applied like a load and returns the data,
  rejects on a failure, and returns the newer data when a newer answer was applied meanwhile (also when its own call
  failed), so a poll begun before a delete cannot bring the row back.
- `reload` and `retry` return a promise that settles with their own call and never rejects. After the person's own write
  (a key saved or removed, a plugin updated) a page reloads with `{ loud: true }`, which toasts a failure that would
  otherwise be hidden by the keep-the-data rule.
- `reloadOn` is one value; the hook reloads when it changes (Keys uses `version`).
- It never loads again after unmount, and works under React Strict Mode.
- `onData` runs after each successful load. General and Schedule use it to set their editable form: a refresh keeps
  the fields the person changed against the last saved copy and takes every other field from the new answer
  (`rebaseEdits`, `lib/rebase-edits.ts`), so an unsaved edit survives a reload and a change made elsewhere meanwhile is
  not saved back over. Schedule's time zone always follows the daemon, and a window the person edited and the file then
  disables stays whole (both times and the switch) in the form.

The pages' own `config.changed` handling stays where it is: it calls the hook's reload, not `api` directly. The hook
exposes `reload()` for that; `retry` is `reload` plus the `retrying` flag.

Keys' Add key is disabled until the list is there and refuses a name that is already set (the row's Replace is the way
to change one); a cross-tab race on the same name is not guarded at the daemon. The Add inbox and Add a tool buttons on
Integrations are disabled while its overview has failed.

**Replaces** the one-off loaders in `general.tsx`, `schedule.tsx`, `keys.tsx`, `useIntegrations` in `lib/integrations.ts`,
and the `load`/`failed` pairs in `skills.tsx` and `claude-section.tsx`.

## 3. `LoadFailed`

`apps/web/components/clots/load-failed.tsx`: `<LoadFailed message retrying onRetry />`.

- Sits where the page's content would be, under the page header, which stays. It is a bordered card like `ListCard`,
  with the tile icon (a Phosphor warning icon, `StatusPage`'s tile), the sentence, and an outline **Retry** button.
- While retrying the button reads "Retrying…" and is disabled; the panel stays.
- `role="alert"`, so a screen reader hears it when it replaces the skeleton. The Retry button is a real button in the
  tab order. The panel passes the accessibility check in light and dark.
- On General and Schedule, Save is disabled while there is no form.

## 4. Skeletons

`apps/web/components/clots/settings/settings-skeletons.tsx` (`skeletons.tsx` is the chat's and the Clots list's): `GeneralSkeleton`,
`ScheduleSkeleton`, `KeysSkeleton`, `IntegrationsSkeleton`, `SkillsSkeleton`, and `ClaudeRowSkeleton` for the Claude sign-in row (built from the loaded row's own `ListCard`/`ListRow`, so it has the row's height). `SkillsSkeleton` draws the real, disabled folder picker.

- Each is built from the page's own primitives, `PageHeader`, `Section`, `FieldRow`, `ListCard`/`ListRow`, with the real
  headings and labels, and `Skeleton` blocks where the controls and values go (a switch, a select, a stepper, a
  text field each have a block of their own width and height). Using the same primitives keeps spacing from drifting.
- Rows that appear only under a condition (General's sweep interval and weekly spend limit) are drawn as the daemon's
  defaults have them (both on, so both rows are there); Schedule's skeleton shows seven day rows per section, weekdays on and
  the weekend off, as the defaults have them. A control's block has the control's own size, and a switch's row the
  27 px line box a switch makes.
- The container is `role="status"`, `aria-busy="true"` with a label naming the page ("Loading General"), like
  `ChatSkeleton`. Nothing in it is a control; the container itself takes focus (`tabIndex=0`), because the page's scrolling
  area must hold something a keyboard can reach and a page-high skeleton has no enabled control.
- `RowSkeletons` in `list-card.tsx` stays for lists inside a loaded page (the Skills lists, an inbox list).

**Layout shift.** The skeleton and the loaded page put each section heading at the same y position, within 1 px, on the
desktop viewport (an e2e check, section 6). General and Schedule hold this for every heading; on Integrations and Skills,
where a list's length depends on the data, it holds for the headings above the first variable-length list (Inboxes and
Composio on Integrations, whose Inboxes rows are drawn as ConnectionRows; Import and Plugins on Skills), and each list's
skeleton has rows. A change to a page's rows that moves a heading must change its skeleton too;
the check is what catches it.

## 5. Page by page

| Page | Loading | Failed |
| --- | --- | --- |
| General | `GeneralSkeleton` under the real header | header, then `LoadFailed`; Save disabled |
| Schedule | `ScheduleSkeleton` | header, then `LoadFailed`; Save disabled |
| Keys (Settings, Integrations) | `KeysSkeleton` | `LoadFailed` in the section |
| Integrations (tools, inboxes) | `IntegrationsSkeleton` | `LoadFailed` in the section |
| Skills and plugins | `SkillsSkeleton` | `LoadFailed` in place of the lists |
| Claude sign-in row | `ClaudeRowSkeleton`, the loaded row's own height | `LoadFailed` in the row, replacing the plain line |

A page with several independent loads (Skills has plugins, skills and rules) shows one `LoadFailed` for the first that
fails, and Retry reloads them all.

## 6. Tests

- **Unit** (`apps/web/tests/use-load.test.tsx`): loading to ready; failing then retry to ready with `retrying` true in
  between; a failed reload keeps the data and status; reload on resync, and none on a visibility event alone; a late
  older answer and an older failure are dropped; `poll` ordering; no state change after unmount; `onData` called per
  success. `rebase-edits.test.ts` and `rebase-schedule.test.ts` cover the merge on a refresh.
- **e2e** (`apps/web/e2e/load-states.spec.ts`), against a new fake-daemon control that makes a named route answer 500 or
  answer late, and puts it right again:
  - each of the six pages, with its route failing, shows its header and the panel, not a blank page or skeletons;
  - Retry with the route put right shows the page, and the panel is gone;
  - a page that failed shows its data again when the stream resyncs, with no click;
  - a failed reload leaves the page as it was;
  - the skeleton and the loaded page have each section heading at the same y, within 1 px (the route is held, then
    released);
  - the panel and the skeletons have no serious accessibility violations, light and dark.
- The existing specs that wait for these pages keep passing; any that relied on the blank state change with them.

## 7. Documents

- **Claude Design.** "Clots Web UI" gets the loading and failed states of each page above. "Clots" (the design system)
  gets `LoadFailed` and the settings skeleton rule: built from the page's own primitives, real labels, blocks for controls.
- **CLAUDE.md** Conventions has one line: a page the person waits on, loaded on the client, uses `useLoad` and `LoadFailed`.
