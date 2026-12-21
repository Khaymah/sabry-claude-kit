# Patterns

## Shell

```
<div class="flex h-dvh overflow-hidden bg-background">          ← 60 canvas
  <Sidebar />                                                    ← 30 chrome, 232px, border-e
  <div class="flex min-h-0 min-w-0 flex-1 flex-col">
    <header class="md:hidden … border-b border-border bg-sidebar px-2 py-1.75">   ← mobile top bar: menu · monogram · title · bell
    <main data-focus-fallback tabIndex={-1} class="scroll-mobile min-h-0 flex-1 overflow-y-auto outline-none">
      <div class="fill-scope flex min-h-full flex-col gap-2.5 px-2 pt-2.5 md:px-4 md:pt-3.5 [&:has(.table-region)]:h-full">
        <PageHeader … actionsRef={setActionsHost} />
        <AccessGuard><PermissionGuard><ErrorBoundary key={pathname}>
          <Suspense fallback={routePageSkeleton(pathname)}><Outlet /></Suspense>
        </ErrorBoundary></PermissionGuard></AccessGuard>
      </div>
    </main>
  </div>
</div>
```

- Only `main` scrolls. The page never scrolls the body (`h-dvh overflow-hidden`).
- Providers wrap the shell once: sheet stack, media viewer, entity sheets (open a client/record sheet from anywhere), export jobs.
- Title, breadcrumb and description come from a route-meta map, not from each page. A page sets a dynamic description with `usePageDescription(text)`.
- Every region has its own error boundary keyed by path, so one broken widget doesn't blank the app.

### Sidebar

- Top: brand monogram (`size-10 rounded-xl bg-primary text-primary-foreground font-bold`, the only always-on solid accent) + title 15px semibold strong + subtitle xs muted.
- Nav: sections with a label `px-1.75 pb-1 text-xs font-semibold text-muted-foreground/90`; items `min-h-9 gap-2.5 rounded-lg px-2.5 text-sm`, icon 18px; active `bg-primary-text/13 font-semibold text-primary-text` + `aria-current="page"`; idle `font-medium text-foreground/80 hover:bg-accent hover:text-strong`. A `match` list keeps a hub item active on its child routes.
- Attention counter at the end of an item (danger tint pill); skeleton circle while loading.
- Items filtered by permission; a skeleton nav renders until permissions are ready.
- Bottom: theme toggle + language switcher (outline, `h-10 flex-1`), then a profile card `rounded-[14px] border border-border bg-card p-1.5` (avatar, name, role, logout icon button with `rtl:rotate-180`).
- Mobile (`max-md`): fixed drawer from the start edge, `translate-x` flips with RTL, `bg-black/60` overlay button, Escape closes, 200ms ease-out.

## Page actions portal

The shell's header owns a slot; pages render into it:

```tsx
<PageActions>
  <SearchField … wrapperClassName="w-[300px] max-w-full max-md:w-full" />
  <Button>{t('clients.create')}</Button>      // the screen's single solid CTA
</PageActions>
```

This keeps the title row identical across pages and puts the CTA in the same place everywhere.

## List page anatomy (most screens)

```
PageActions          → search (optional) · export · primary CTA
HubTabs (optional)   → sibling lists of one domain, ?tab= in URL, counts
KpiStrip (optional)  → 2–5 derived values for the current filter (money, age, SLA, rate); never the status counts, the chips show those
FilterBar            → StatusChips · SearchFilter · SelectFilter · DateRange · MoreFilters · Spacer · FoundCount · Refresh
ActiveFilters        → removable pills + clear all
BulkActionBar        → only while rows are selected
TableRegion          → DataTable + Pagination (fills the remaining height)
Sheets               → detail / edit / create open on the side, never a new page
ConfirmActionModal   → destructive or irreversible actions
```

- **Fill height:** wrap the table in `<TableRegion>`; `.fill-scope` + `.table-region` make the table container flex to the bottom of the viewport with its own scroll and a sticky header. On mobile the region has `min-height: 70dvh`.
- **Filters in the URL** (`useUrlFilters`) so a view is shareable and Back works; any filter change resets to page 1.
- **Server-driven lists:** page, limit (default 100), sort key, direction and filters are the query key; `placeholderData: keepPreviousData` so the old rows stay while the next page loads (refetch state, not skeleton).
- **Row click opens the detail sheet**; inline row actions only for the one most frequent action.
- **Bulk actions:**
  1. `selection` on the table, `Set<string>` of row keys in page state. Ids survive paging; any filter change clears them.
  2. The bar shows the count and the actions that apply to every selected row. Actions that only apply to some rows filter on the server and report.
  3. Destructive bulk → `ConfirmActionModal` with the count in the title (`title_one` / `title_other` + Arabic forms).
  4. The API takes the id list in one call and returns `{ ok, failed }`. Toast `bulk.done` or `bulk.partial`; keep only the failed ids selected so the user can retry; invalidate the list query.
  5. "Select all N" across pages only when the API supports acting on the current filter; send the filter, not 10,000 ids.
- **Export:** a dropdown that queues a server export job; a global manager shows progress and the download.

## Overview page anatomy (home)

Reference: `pages/overview/`.

```
PageActions   → global search (submits to the main list) · notifications (optional)
Top row       → grid xl:[2fr_3fr]: "Needs action" (4 KpiTile links, 2×2 at xl) | "This month" (6 KpiTile, 3×2 at xl)
Charts        → MetricGrid kind="card" count=3: lazy, SectionCard each, ChartCardSkeleton fallback
Split row     → grid lg:[2fr_1fr]: latest records list | breakdown list, same row count (h-10 rows)
```

- **No dead space:** the two top groups have the same number of tile rows at xl (2), so the cards are the same height; every tile has a hint line, so rows line up. Below xl each group takes a full row (4 and 3 columns). Two side-by-side cards always carry the same number of rows.
- **No repeats:** the needs-action tiles are counts that link to the filtered list; the month tiles are money, ages and changes. A value shown in a tile is not repeated as a chart label or list footer.
- **Period filter** (when the data supports it): a `FilterBar` above the top row with period segmented (today/week/month/custom), range pill and Refresh. Validate custom ranges on the client with the same limits the server enforces.
- Dashboard queries: `staleTime 5 min`, no refetch on focus; one Refresh button refetches all.

## Detail sheets and forms

- Sheet sizes: `sm` confirm-like forms, `md` default forms and details, `lg` rich records with tabs, `xl` media or comparisons.
- Header carries identity (name, `#id`, status badge in `headerContent`), tabs sit under it, actions in the footer (`outline` cancel + `default` save at the end).
- Opening a related record from inside a sheet stacks a new sheet; Back returns.
- Forms: `Field` + `FIELD_CLASS`; validate on submit, inline `role="alert"` messages; save button shows the spinner and the sheet becomes non-dismissible while pending; toast on success, then invalidate the list and the record queries.
- Unsaved changes → a confirm dialog before closing.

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

- A `ThemeContext` toggles `html.light` and stores the choice; `@custom-variant dark` means `dark:` utilities apply whenever `.light` is absent.
- `<Toaster theme={mode} position="top-center" richColors />`.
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

- Touch: primary controls 44px on mobile (`h-11`), 40px from `md`.
- Focus: `focus-visible:ring-3 ring-ring/30` (fields) or `/50` (buttons); never remove outlines without a ring.
- Roles: `tablist/tab/tabpanel`, `radiogroup/radio`, `group` with `aria-label` for chip sets and filter bars, `aria-pressed` for toggle chips, `aria-current="page"` for nav and current page, `aria-sort` on sortable headers, `aria-busy` on loading regions, `role="alert"` on errors, `role="alertdialog"` on confirms.
- Icon-only buttons have `aria-label` and `title`; decorative icons `aria-hidden`.
- Layers: one global stack. Only the top layer handles Escape and Tab (focus trapped), the page is scroll-locked while any is open, focus returns to the opener or to `main[data-focus-fallback]`.
- `prefers-reduced-motion` removes transforms and shimmer.

## Permissions-aware UI

- Nav items, hub tabs and actions are filtered by permission before render; routes have a guard that shows an access message instead of a blank page.
- A control the user can't use is hidden; a control temporarily unavailable is disabled with a `title` reason.
