# Patterns

## Shell

```
<SmoothRouter>                                                     ← page crossfade
<div class="flex h-dvh overflow-hidden bg-background">             ← canvas
  <Sidebar />                                                      ← chrome, 240px ↔ 64px, border-e
  <div class="flex min-h-0 min-w-0 flex-1 flex-col">
    <header class="md:hidden">menu · title · topBarEnd</header>    ← phone
    <div class="hidden md:flex">menu · title · desktopBar</div>    ← desktop
    <main data-focus-fallback class="scroll-mobile flex-1 overflow-y-auto [scrollbar-gutter:stable]">
      <div class="fill-scope … [&:has(.table-region)]:h-full">guard(page)</div>
    </main>
  </div>
</div>
```

- Only `main` scrolls. The page never scrolls the body.
- The title is in the bar, from a route-meta map. There is no second title, breadcrumb or subtitle inside the page: that room belongs to the data.
- Every route has its own error boundary, so one broken page doesn't blank the app.

### Sidebar

- Top: brand monogram or logo (40px), title, subtitle.
- Nav: sections with a label; items `min-h-9`, icon 18px; the active one carries the gold pill that slides (`.nav-pill`). Counters at the end; when folded, a dot on the icon and the name in a tooltip.
- Folded: 64px of icons, section names become lines. No scrollbar: the list fades at the edge (`.side-scroll`).
- Bottom: `ShellFooter` (user, settings, log out); `RailFooter` when folded.
- Items filtered by permission; a skeleton nav renders until permissions are ready.
- Phone: a drawer from the start edge, `inert` while closed, Escape closes.

## List page anatomy (most screens)

```
KpiStrip (optional)  → 2–5 derived values for the current filter; never the status counts
SmartTable
  lead + help        → StatusChips with counts · StatusHelp
  search · filters   → search · MoreFilters                 … view by · Excel · columns · main action
  notice             → active filters · bulk bar while rows are selected
  table | cards      → fills the height, or cards on a phone
  pages              → 25 by default
Sheets               → detail / edit / create open on the side, never a new page
ConfirmActionModal   → destructive or irreversible actions
```

- **Two levels of chips share one row.** Choosing “Online” opens its channels beside it, after a thin divider, never on a new line: `StatusChips` with `sub`. The row scrolls when it is full; in a table with groups or a filter button the chips first take a row of their own. When conditions can narrow the table, count the chips with `useMatch`, so a chip never promises rows the table does not show.
- **Many filters** live in one `MoreFilters` panel: selects two by two, `MultiChips` for “any of these”, from/to pairs side by side. Every active one is a pill under the toolbar. Copy `modules/requests/FilterPanel.tsx` and its tested `filters.ts`.
- **Fill height:** wrap the table in `<TableRegion>`; `.fill-scope` + `.table-region` make the table container flex to the bottom of the viewport with its own scroll and a sticky header. On a phone the page scrolls and the rows are cards.
- **Filters in the URL** (`useUrlFilters`) so a view is shareable and Back works; pass them as `resetKey` so the table returns to page 1. Search, sort, grouping and page size belong to the table.
- **Server-driven lists:** what `remote.onQuery` gives you plus the URL filters is the query key; `placeholderData: keepPreviousData` keeps the old rows, blurred, while the next page loads. The server sorts by the group first, then by the column, and returns the size of each group.
- **Drag selects rows** on a table with `selection`, with a mouse: from one row into another (from a selected row it unselects, Escape restores); a drag inside one row stays a text selection and does not open the row. It is always on, with no setting.
- **Edit in the table** only a short choice that is changed often (an owner, a priority): `columns[i].edit` with `onEdit`. Anything that needs checking against other fields stays in the side sheet. Every change shows at once; “Undo” opens when the save answers, stays 10 seconds (it waits under the pointer) and closes when the table leaves. A save the server did not confirm is not called failed: the rows are read again (`onReload`) and there is no Undo. Rows stay where they are until the reader sorts or filters again, and the message says so when a changed row no longer belongs there.
- **Newest first.** Every list opens with the last edit or activity on top: give the table a `sort` on that column and show the column. Only a list whose order means something else opens otherwise: people by name, a queue by its place, tasks by due date. A server list without a chosen sort answers in the same order.
- **A state that depends on time says so.** “Running” needs a recent sign of life; past the limit the row says that no end was recorded, it does not go on running for days.
- **Manual order** (`onMove`) only where the order itself means something (a queue, a priority list) and the list opens unsorted and ungrouped. A third press on a column header gets the reader back to that order.
- **Totals:** ask for one only where the number leads to a decision. With `remote`, the server computes `totals` and `groupSums` with the same filters as the list; without them there is no row.
- **Expand a row** (`expand`) for a quick look of 3 to 6 facts that are not already columns. Full detail and editing stay in the side sheet.
- **Ready-made filters first:** chips and one `MoreFilters` cover the questions people ask every day, in one press. Add `filter` to columns (conditions) when the questions change from one time to the next: ranges, “none of”, text a column does not contain, “the last N days”. Do not repeat a ready-made filter as the only thing a condition offers.
- **Groups fold** by their heading; “fold all”, group by, the totals switch, column search, order and pinning are all in the one columns panel (`ViewSheet` on a phone, without pinning). Do not add a second control for them in the toolbar.
- **Columns move** by dragging the header with a mouse, or with the arrows in the panel. Pins stop being sticky when less than 240px would stay free for the other columns.
- **Text people wrote is shown formatted.** Markdown opens as a document with its source one press away, and a note when a word of the source does not show (`modules/documents`). Two versions are compared with `DiffView`, never as code.
- **Row click opens the detail sheet**; inline row actions only for the one most frequent action.
- **Bulk actions:**
  1. `selection` on the table, `Set<string>` of row keys in page state. Ids survive paging; any filter or search change clears them.
  2. The bar shows the count and the actions that apply to every selected row. Actions that only apply to some rows filter on the server and report.
  3. Destructive bulk → `ConfirmActionModal` with the count in the title (`title_one` / `title_other` + Arabic forms).
  4. The API takes the id list in one call and returns `{ ok, failed }`. Toast `bulk.done` or `bulk.partial`; keep only the failed ids selected so the user can retry; invalidate the list query.
  5. "Select all N" across pages only when the API supports acting on the current filter; send the filter, not 10,000 ids.
- **Export:** `exportName` downloads what the user sees, in their column order, as Excel; `remote.exportRows` fetches every page of it. Large exports belong in a server job.

## Overview page anatomy (home)

Reference: `pages/overview/`.

```
Top row       → grid xl:[2fr_3fr]: "Needs action" (4 KpiTile links, 2×2 at xl) | "This month" (6 KpiTile, 3×2 at xl)
Charts        → MetricGrid kind="card" count=3: lazy, SectionCard each, ChartCardSkeleton fallback
Split row     → grid lg:[2fr_1fr]: latest records list | Bars by owner, same height
```

- **No dead space:** the two top groups have the same number of tile rows at xl (2), so the cards are the same height; every tile has a hint line, so rows line up. Below xl each group takes a full row (4 and 3 columns). Two side-by-side cards always carry the same number of rows.
- **Alive but calm:** cards carry `dashboard-lit`, numbers count up (`CountUp`), bars grow (`Bars`). Charts do not animate.
- **No repeats:** the needs-action tiles are counts that link to the filtered list; the month tiles are money, ages and changes. A value shown in a tile is not repeated as a chart label or list footer.
- **Period filter** (when the data supports it): a `FilterBar` above the top row with period segmented (today/week/month/custom), range pill and Refresh. Validate custom ranges on the client with the same limits the server enforces.
- Dashboard queries: `staleTime 5 min`, no refetch on focus; one Refresh button refetches all.

## Detail sheets and forms

- Sheet sizes: `sm` short forms, `md` default forms. The main record's sheet follows the user's width and sections preference (`prefs.width`, `prefs.profile`).
- Header carries identity (name, `#id`, status badge in `headerContent`), tabs sit under it, actions in the footer (`outline` cancel + `default` save at the end).
- Opening a related record from inside a sheet stacks a new sheet; Back returns.
- Forms: `Field` + `FIELD_CLASS`; validate on submit, inline `role="alert"` messages; save button shows the spinner and the sheet becomes non-dismissible while pending; toast on success, then invalidate the list and the record queries.
- Unsaved changes → a confirm dialog before closing: `useUnsavedChangesGuard` with `ConfirmActionModal`, for Cancel, links, Back and closing the tab.

- **Opening a sheet from anywhere:** `openSheet(kind, id, title)` (`app/sheets.ts`), with the kinds listed in the module's `index.ts`. `LayerSheet` adds the trail of open layers, full screen and the edit lock. Previous/next in the header uses `swapSheet`, so the sheet stays and its content changes.
- The six shapes to copy, all in `modules/requests`: record file (`RequestSheet`), long form (`RequestFormSheet`), short decision (`VisitSheet`), choose a person (`AssignSheet`), lines with a total (`QuoteSheet`), one text (`CommentSheet`). An editor with a preview tab and a kept draft: `modules/rules/RuleSheet`.

## The four states, everywhere

| State | Pattern |
|---|---|
| Loading (first) | Skeleton with the exact final geometry: route skeleton per page type, table skeleton rows with per-column shapes, KPI skeletons, chart skeleton. Reserve heights (`min-w-[4ch]`, fixed `h-[23.75px]`, `reserve` props). |
| Refetching | `RefetchBar` + `.refetch-body` (55% opacity, no pointer events). Data stays. |
| Empty | `EmptyState` or the table's built-in empty row. Say what is empty and, when useful, offer the action. |
| Error | `ErrorAlert` with the API message and request id, scoped to the failed query; toast for mutation errors. Error boundaries per region. |

Counts that are loading show a skeleton in the count slot; counts that don't exist show `—`. Never `0` for "unknown".

## Session and connection

**Signing out** happens for one of these, and the sign-in screen says which in words, then returns the person to the page they were on:

| Reason | When |
|---|---|
| `signedOut` | they chose to |
| `idle` | unused for too long |
| `expired` | the session reached its maximum age |
| `revoked` | ended from elsewhere |
| `disabled` | the account was disabled |
| `ended` | the kit's own fallback for a 401 with no reason or an unknown one; a server never sends it |

- Only an explicit “not signed in” answer (401) ends the session. No answer, a timeout, 408, 5xx or a gateway answer (502, 503, 504) never does, and 403 is a refusal, not a sign-out. The UI keeps no timer that signs out.
- **Server:** the 401 answer carries the reason; the idle window slides with every use, apart from the maximum age.
- With a refresh token, a 401 refreshes once first; only the refusal of the refresh signs out.
- `signOut` takes these reasons; a missing or unknown one becomes `ended` (“Your session ended”), never a guess such as `expired`. Once someone is signed out, later 401s are ignored until the sign-in succeeds and calls `resumeSession()`. Each request is stamped with `sessionTurn()` when sent, so a late 401 of an earlier sign-in is ignored.
- A sign-in call that fails for a connection reason says the server could not be reached, never that the password is wrong. No bar on the sign-in screen.
- The kit's gate covers the page without changing the address. A project with a sign-in route sends `reason` and the path to return to, and accepts only a path inside the app.

**A lost connection** is not an error of the page. `app/connection.ts` holds the state, `ConnectionFrame` in the shell draws it:

| | Says | When |
|---|---|---|
| `offline` | connection lost | no answer, or the browser is offline |
| `unreachable` | server not answering | 408, 5xx or a gateway, for example during an update |

- Data on screen stays, under `ConnectionBar`. A page with nothing to show is filled by `ConnectionState`. Both have “Try now”, leave by themselves and refresh the data. One live region in `ConnectionFrame` announces the change. The live indicator of the top bar turns grey and says “Offline”.
- Only the page's own queries decide which of the two. A query of the shell or a badge says `meta: { shell: true }`.
- It also asks again when the tab becomes visible or the browser says it is back online.
- **A page never moves while it loads.** One placeholder with the sizes of the data: chips keep their place, a button that needs the data is drawn disabled, a hint or a second line holds its height. A general placeholder followed by the page's own one is two jumps; `prepare` in `SmoothRouter` avoids it. `motion.mjs` measures every page of the menu.
- **Code that loads later** uses `retryLazy`, never `lazy`: a page that could not load shows `ConnectionState`, a part of a page (charts) says “Not available now”, and both load by themselves. Nothing reloads while the connection is down.
- After a failed request the probe is asked first: one broken endpoint on a healthy server stays that page's `ErrorAlert`. Waits between tries: 2, 4, 8, 15, then every 30 seconds.
- **Nothing typed is lost:** a form closes only in `onSuccess`, its `onError` toasts `getSaveError(err)`, and mutations use `networkMode: 'always'` so they fail at once instead of waiting with the sheet locked.

**Wiring a real client.** Bare `axios` for the refresh and the probe, so they do not report themselves. `isSignInCall` leaves the sign-in form's own 401 to the form. Call `resumeSession()` when sign-in succeeds. A project without refresh tokens drops the `if (!error.config.retried)` block.

```ts
let refreshing: Promise<unknown> | null = null;
const refresh = () => (refreshing ??= axios.post('/api/auth/refresh').finally(() => { refreshing = null; }));

api.interceptors.request.use((config) => Object.assign(config, { turn: sessionTurn() }));
api.interceptors.response.use((res) => { reportSuccess(); return res; }, async (error) => {
  if (axios.isCancel(error) || reportFailure(error.response?.status ?? null) !== 'signedOut' || isSignInCall(error)) throw error;
  let refused = error;
  if (!error.config.retried) {
    const failed = await refresh().then(() => null, (reason) => reason);
    if (!failed) return api({ ...error.config, retried: true });
    if (reportFailure(failed.response?.status ?? null) !== 'signedOut') throw failed;
    refused = failed;
  }
  signOut(refused.response.data?.reason ?? 'ended', error.config.turn);
  throw error;
});

watchConnection(() => axios.get('/api/health', { timeout: 8000, validateStatus: () => true }).then((res) => res.status), () => void queryClient.invalidateQueries());
```

## A new version is out

A tab left open keeps running the old build. The server sends the id of the build it serves on every API answer, in a header the project names; the client hands it to `noteBuild`, on failures too, and `NewBuildNotice` shows one toast with Reload when the id changes. Nothing reloads by itself: there may be a draft on screen.

```ts
api.interceptors.response.use((res) => { noteBuild(res.headers['x-app-build']); return res; }, (error) => {
  noteBuild(error.response?.headers['x-app-build']);
  throw error;
});
```

## Strict Content-Security-Policy

The built app runs under `script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:`, with no `unsafe-inline`. Keep it that way:

- No inline `<script>` or `<style>` and no `style="…"` in HTML. React's `style={{…}}` is fine: it sets properties, not the attribute.
- A package that adds a `<style>` tag at runtime is blocked silently and its part of the page loses its look. Import its stylesheet instead, as `main.tsx` does for sonner; `vite.config.ts` switches sonner's own injection off and fails the build if sonner changes.
- `assetsInlineLimit: 0` keeps small fonts as files, since `font-src 'self'` refuses `data:`.
- The policy applies to the build. `npm run dev` injects styles, so check on the built app with the header on: no `securitypolicyviolation` event and no `<style>` tag in the page.

## Theme

- Dark default, light opt-in. `public/mode.js` sets the class before paint, from the head of `index.html`:

```html
<meta name="color-scheme" content="dark light" />
<script src="%BASE_URL%mode.js"></script>
```

- The mode is one of the user's preferences; changing it plays the theme reveal. `@custom-variant dark` means `dark:` utilities apply whenever `.light` is absent.
- Toasts: under the menu's corner on desktop, top centre on a phone.
- `html { accent-color: var(--primary) }` so native checkboxes, radios and ranges follow the accent.

## RTL and i18n

- `react-i18next` with `en` and `ar`; detected `ar-EG` → `ar`. On language change set `<html lang dir>`. Every visible string is a key; a `check:i18n` script fails the build on missing keys in either locale.
- Layout uses logical utilities only: `ps-/pe-`, `ms-/me-`, `start-/end-`, `text-start/end`, `border-s/e`, `rounded-s/e`. No `left/right`, no `ml/mr`.
- Directional icons flip: `rtl:rotate-180` (logout, arrows), pagination chevrons `ltr:rotate-180`. Check, clock, bell, search don't flip.
- Mixed-direction values: `<bdi dir="ltr">` for phone numbers, ids, emails, IPs, money and signed deltas; `<bdi>` for dates and counts inside sentences.
- Numbers and dates through `Intl.NumberFormat(intlLocale())` / one `formatDateTime` helper; page numbers without grouping.
- Animations with direction (skeleton shimmer, refetch bar, sheet slide, sparkline) reverse under `[dir=rtl]`.
- Charts: reversed X axis, Y axis on the right.

## Accessibility

- Touch: see `mobile.md`.
- Focus: `focus-visible:ring-3 ring-ring/30` (fields) or `/50` (buttons); never remove outlines without a ring.
- Roles: `tablist/tab/tabpanel`, `radiogroup/radio`, `group` with `aria-label` for chip sets and filter bars, `aria-pressed` for toggle chips, `aria-current="page"` for nav and current page, `aria-sort` on sortable headers, `aria-busy` on loading regions, `role="alert"` on errors, `role="alertdialog"` on confirms.
- Icon-only buttons have `aria-label` and `title`; decorative icons `aria-hidden`.
- Layers: one global stack. Only the top layer handles Escape and Tab (focus trapped), the page is scroll-locked while any is open, focus returns to the opener or to `main[data-focus-fallback]`.
- `prefers-reduced-motion` removes transforms and shimmer.

## Permissions-aware UI

- Nav items, hub tabs and actions are filtered by permission before render; routes have a guard that shows an access message instead of a blank page.
- A control the user can't use is hidden; a control temporarily unavailable is disabled with a `title` reason.
