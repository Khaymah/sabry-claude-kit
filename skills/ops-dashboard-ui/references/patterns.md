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

- **Two levels of chips share one row.** Choosing “Online” opens its channels beside it, after a thin divider, never on a new line: `StatusChips` with `sub`. The row scrolls when it is full.
- **Many filters** live in one `MoreFilters` panel: selects two by two, `MultiChips` for “any of these”, from/to pairs side by side. Every active one is a pill under the toolbar. Copy `modules/requests/FilterPanel.tsx` and its tested `filters.ts`.
- **Fill height:** wrap the table in `<TableRegion>`; `.fill-scope` + `.table-region` make the table container flex to the bottom of the viewport with its own scroll and a sticky header. On a phone the page scrolls and the rows are cards.
- **Filters in the URL** (`useUrlFilters`) so a view is shareable and Back works; pass them as `resetKey` so the table returns to page 1. Search, sort, grouping and page size belong to the table.
- **Server-driven lists:** what `remote.onQuery` gives you plus the URL filters is the query key; `placeholderData: keepPreviousData` keeps the old rows, blurred, while the next page loads. The server sorts by the group first, then by the column, and returns the size of each group.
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
- Unsaved changes → a confirm dialog before closing.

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

## Theme

- Dark default, light opt-in. `index.html` sets the class before paint:

```html
<meta name="color-scheme" content="dark light" />
<script>
  try { if (localStorage.getItem('app.colorMode') === 'light') document.documentElement.classList.add('light'); } catch (e) {}
</script>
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
