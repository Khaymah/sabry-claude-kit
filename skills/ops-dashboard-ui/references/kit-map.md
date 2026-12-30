# Kit map

Everything in `assets/kit/src`. Import through the folder barrels (`@/components/shared`, `@/components/filters`, …). Before writing any UI piece, find it here; extend the kit component (new prop or variant) instead of writing a second one.

## Shell — `components/layout`

| Export | Use |
|---|---|
| `DashboardLayout({ sidebar, resolveMeta, skeletons?, desktopBar?, topBarEnd?, guard? })` | Route element around all dashboard routes. Owns the sheet stack, focus rescue, the fold of the sidebar and its motion, the phone top bar and the desktop bar. `resolveMeta(pathname) → { titleKey, sectionKey? }`. `guard(page)` wraps the page: permissions, app-wide sheets. |
| `Sidebar` props | `brand { monogram, logo?, titleKey, subtitleKey? }`, `sections`, `badges? { [itemId]: number }`, `badgesLoading?`, `ready?`, `foldable?` (groups collapse), `footer?`, `railFooter?(expand)`. Filter `sections` by permission first. `NavItemDef.match` keeps an item active on child routes. |
| `ShellFooter`, `RailFooter` | User card, settings and log out under the menu, and their icon version. |
| `TopBar({ user, onUser, onRefresh?, children? })` | Desktop bar content. Extra icons (bell, help) go in `children` with the `TOP_ICON` class. |
| `SmoothRouter({ basename? })` | `BrowserRouter` with the page crossfade. `main.tsx` passes Vite's `base`, so an app under `/admin/` needs only `base: '/admin/'` in `vite.config.ts`. It asks `lib/popGuard.ts` before it follows Back or Forward. |
| `src/app/nav.ts` | Nav, route meta and route skeletons. |

| `TopPanel({ label, trigger, children(close) })` | A button in the top bar that opens a small panel (bell, who is here). |

## App plumbing — `app`

| File | Use |
|---|---|
| `module.ts`, `modules.ts` | What a module is, and the list of installed ones (written by `add-module.mjs`). See `modules.md`. |
| `sheets.ts` | `openSheet(kind, id, title)`, `closeSheet(key)`, `swapSheet(key, id, title)`, `closeAllSheets()`, `useSheets()`. |
| `LayerSheet`, `SheetFooter` | A `Sheet` driven by `openSheet`: trail, full screen, edit lock; Cancel and Save. |
| `sheetView(() => import(…))` | A sheet that loads while the browser is idle. |
| `directory.ts` | People and the signed-in person: `useMe`, `useDirectory`, `personOf`, `nameOf`, `patchPerson`, `addPerson`. `PersonSheets.tsx` has their file and form. |
| `access.ts` | `useAccess() → { can, sees }`, `can(perm)`. |
| `badges.ts` | `setBadge(pageId, n)`: the counter beside a menu item. |
| `trash.ts` | `moveToTrash(kind, things) → undo`, `whenRestored(kind, fn)`. |
| `session.ts` | `signOut(reason)`, `onSignOut(fn(reason))`, `resumeSession()` after sign-in, `sessionTurn()` to stamp requests, `SignOutReason`. The only way a person is signed out. |
| `connection.ts` | `watchConnection(probe, onRestore) → stop`, `reportFailure(status \| null) → Outcome`, `reportSuccess()`, `retryNow()`, `useConnection() → { down, checking, missing }`. |
| `brand.ts` | `BRAND`: monogram, logo, names. |
| `ChunkFallback` | What `RouteErrorBoundary` shows when code did not load. `area="page"` or `"part"`. |
| `NewBuildNotice` | Mounted once in `App.tsx`: a toast that stays, with Reload, when `noteBuild` has seen a newer build. |
| `ConnectionFrame` | Around the page in the shell: the bar over data, or the state in place of an empty page. |
| `mockServer.ts` | The mock API's delay and its dev-only dropped connection. Deleted with the mock. |
| `datasets.ts` | How a list joins import and export. |

## Smart table — `components/smart`

`SmartTable<T>` is every list. It draws a table on desktop and cards on a phone, and remembers order, hidden columns, sort, grouping and page size per user under `id`.

| Prop | Use |
|---|---|
| `id`, `rows`, `rowKey`, `columns` | `columns[i] = { id, label, value(row), cell(row), text?, out?, hidden?, sortable?, short?, card?, skeleton? }`. `value` sorts, `text` is searched, `out` goes to Excel. The first column is pinned. |
| `onOpen`, `canOpen`, `actions` | Row press opens the sheet; `canOpen(row)` false makes that row plain, with no button role and no pointer; `actions(row)` is the pinned `RowActionsMenu`. |
| `lead`, `help`, `filters`, `tools`, `action`, `notice` | Status chips · status guide · `MoreFilters` beside the search · replaces the search · the one main button · bulk bar and active filters. |
| `groups`, `group`, `lockGroup` | `{ id, label, of(row) → { rank, label }, sort? }`. `group="none"` starts without groups. `lockGroup` hides the “view by” menu, for a list with one fixed grouping. |
| `selection` | `{ selected: Set<string>, onChange, isSelectable?, label? }`. `label(row)` names each checkbox for a screen reader (“Select Mona Adel”). |
| `exportName` | Shows the Excel button. Leave it out when the user may not export. |
| `remote` | Data from a server: `{ total, pending, refetching, onQuery, groupTotals?, exportRows? }`. `onQuery` receives `{ page, limit, search, sort, group }`; feed it to the query key with `placeholderData: keepPreviousData`. |
| `resetKey` | A string of the outside filters; when it changes the table goes back to page 1. |
| `loading`, `asGiven` | `loading` shows the skeleton for a list without `remote`; `asGiven` keeps the order the rows arrived in. |
| `remote.cursor` | `{ hasNext, page? }` for a server that pages by cursor: previous/next only, no search box, no page size; `page` sets the page from outside. |

`SortList` (a list the user reorders), `PhoneAction` (the floating button), `LIMITS`, `moved`.

## Settings — `preferences`

`loadPreferences(userId)` once at sign-in · `usePreferences()` · `setPreference(id, value)` · `SettingsSheet({ open, onClose, account? })` (appearance, layout, and an `account` tab you supply) · `SettingGroup`, `SettingRow`, `Segmented` for your own settings. Choices live in `preferences.ts`, accents in `accent.ts` (contrast is computed). Saving goes through `lib/userStorage.ts`: change that one file to use an API.

## Page frame — `components/page`

| Export | Use |
|---|---|
| `HubTabs({ tabs, label, before?, canView? })` | Sibling lists of one domain; active tab in `?tab=`; hidden when one tab. |
| `useUrlTab(allowed, fallback, param?)` | URL-backed tab state for custom tab UIs. |
| `SectionCard({ title?, aside?, as? })` | Every card block (charts, details, settings groups). |
| `KpiTile({ label, value, change?, hint?, tone?, to?, loading? })` | A metric on the overview, optionally a link to its filtered list. |
| `MetricGrid({ count, kind?: 'tile' \| 'card', label?, className? })`, `metricCols(count, kind)` | Grid for KPI tiles or chart cards whose columns follow the item count, so no stretched tiles and no half-empty last row. |
| `StatCard`, `EmptyState`, `SearchField`, `FilterChip`, `FilterPopover` | See `components.md`. |
| `Field({ label, hint?, alert? })` (`alert` reads the hint out when it appears, for a hint that is the error), `ChoiceChips`, `MultiChips` (choose several), `FilePick`, `FIELD_CLASS`, `TEXTAREA_CLASS` | All forms. Native `input/select/textarea` get `FIELD_CLASS`. |

## Filters — `components/filters`

`FilterBar`, `FilterBarSpacer`, `SearchFilter` (debounced, Enter commits; `onEnter(value)` for a second, heavier search such as inside the contents), `SelectFilter`, `DateRangeFilter`, `ChipGroup`, `MoreFilters` (popover for rare filters, shows active count), `ActiveFilters` (removable pills + clear all), `FoundCount`, `FILTER_CONTROL` (class for any extra toolbar control, e.g. Refresh). Keep filter values in the URL with `useUrlFilters()` (`lib/useUrlFilters.ts`: `get(key)`, `patch({ key: value | '' })`; two patches in one tick both land).

## Data — `components/shared`

| Export | Use |
|---|---|
| `DataTable({ columns, rows, isLoading, isRefetching, skeletonRows, getRowKey, onRowClick, canClick?, renderExpanded, sortKey, sortDir, onSort, selection, emptyText, minWidthClassName })` | The table under `SmartTable`; use it directly only inside a card. `columns[i] = { id, header, cell(row), sortKey?, skeleton?, headerClassName?, cellClassName? }`. Spread `tableLoading(query, limit)` for the three loading props. |
| `selection = { selected: Set<string>, onChange, isSelectable?(row), label?(row) }` | Adds the checkbox column (select-all for the page with indeterminate state), `aria-selected`, the selected-row tint and drag-to-select with a mouse (`useDragSelect`). Needs `getRowKey`. |
| `BulkActionBar({ count, total?, onSelectAll?, onClear, children })` | Renders only when `count > 0`. Children are `Button size="sm"` (`outline` for safe, `destructive` for delete). `onSelectAll` + `total` for "select all N" across pages when the API supports bulk by filter. |
| `RowActionsMenu({ actions: RowAction[] })` | The `⋯` menu in the last column. `RowAction = { id, label, icon?, onSelect, tone?: 'danger', disabled?, hidden?, separatorBefore? }`. Keyboard and focus via base-ui `Menu`; does not trigger the row click. |
| `TableRegion` | Wrap table + pagination so they fill the remaining height. |
| `Pagination({ page, limit, rowCount, totalCount?, isFetching, isFetched, onPrev, onNext, onPage?, onPageSizeChange?, pageSizeOptions?, hasPagination?, hasPreviousPage?, hasNextPage? })` | Under every server list. |
| `ConnectionBar({ down, checking, onRetry })`, `ConnectionState({ …same })` | Lost connection, over data or filling the page. Drawn by `ConnectionFrame`; do not place them in pages. |
| `ConfirmActionModal({ open, title, description?, confirmText?, destructive?, isPending?, onConfirm, onClose, children? })` | Destructive or irreversible actions, single or bulk. `onClose` may be a new function on every render: focus is taken once, when it opens, so a field in `children` keeps it. |
| `DiffBlock({ lines, label, git?, wrap? })` | A diff, one string per line, always left to right, with hidden characters shown. `git` for a git patch (headers and hunks get their own tone); `wrap` instead of sideways scrolling. Cap the lines you pass: every line is an element. |
| `CodeBlock({ text, label, copied?, onCopied? })` | A command or a key to copy, with its button. `copied` replaces the toast text. It shows the text as it is: run untrusted text through `visibleCode` first. |
| `PageTabs`, `Badge`, `ErrorAlert({ error, requestId? })`, `getErrorMessage(err, fallback?)`, `RequestIdBadge`, `RouteErrorBoundary`, `GlobalTooltip` (mount once), `ThemeToggle`, `LanguageSwitcher`, `PasswordInput`, `SelectCheckbox`, `EdgeArrows` | See `components.md`. |

## Ops pieces — `components/ops`

`KpiStrip({ items: { label, value?, tone? }[], label, loading? })`, `StatusChips({ chips, value, onChange, label, sub? })` (single-select chips with counts; `sub` puts a second level beside the first, on the same row), `StatusBadge({ tone })` with `StatusTone = success | warning | danger | info | gray | brand` (map each domain status to one tone in a `status.ts`), `StatusHelp({ of: StateSet[], current? })` (what each status means and what to do next), `Bars({ rows })`, `CountUp({ value, format? })`, `Avatar`, `DetailRows`/`DetailRow`, `Timeline({ items: { key, label, at?, note? }[] })` (`at` and `note` take nodes), `PhoneLinks({ phone })`, `PersonLink({ id, empty })`, `Block({ title, aside })` (a section inside a sheet), `Countdown({ to })`, `StepRail` (wizard steps), `StepDots` (where a record is), `InlineSelect` (edit a cell in place), `Toolbar` + `ROW_ACTION`.

## Sheets — `components/sheet`

| Export | Use |
|---|---|
| `Sheet({ open, onClose, title, description?, size?: sm/md/lg/xl/full, trail?, footer?, onSubmit?, dismissible?, headerExtra?, leading?, headerContent?, tabs?, bodyClassName?, fixedHeight? })` | Detail, edit, create. Render a second `Sheet` from inside the first to stack it. `onSubmit` makes the whole panel a form. |
| `useSheetStack()` → `{ depth, show({ key, title, content, footer?, size? }), back, closeAll }` | Open a sheet imperatively (from a table cell or a toast action) without local state. |
| `useLayerEscape(open, onClose, ref)` | Any custom overlay that must join the Escape/Tab layer stack. `onClose` needs no `useCallback`. |

## Loading — `components/skeleton`

`Skeleton`, `SkeletonLine`, `SkeletonPill`, `SkeletonStack`, `SkeletonBlock`, `CardSkeleton`, `KpiSkeleton`, `ChartSkeleton`, `ChartCardSkeleton`, `TableSkeleton`, `TableBodySkeleton`, `SheetSkeleton` family (`SheetBodySkeleton`, `FormSkeleton`, `DetailSectionSkeleton`, …), `PageSkeleton({ tabs?, toolbar?, body?: table|home|form|cards|blocks, columns?, rows?, blocks? })`, `routePageSkeleton(pathname, map)`, `RefetchBar`, helpers `tableLoading`, `isRefetching`, `keepPreviousFor`.

## Base — `components/ui`, `context`, `hooks`, `lib`, `i18n`

- `Button` (`variant`: default · outline · secondary · ghost · destructive · link; `size`: default · xs · sm · lg · icon · icon-xs · icon-sm · icon-lg), `buttonVariants` for links styled as buttons; `Switch`.
- `ThemeProvider` / `useTheme()` → `{ mode, setMode, toggle(origin?) }`; the pre-paint script is `public/mode.js`, a file so that `script-src 'self'` allows it.
- `usePhone`, `useFocusRescue` (layout), `useEdgeScroll` (scrollable tabs).
- `useUnsavedChangesGuard(dirty, onBack) → { leaveRequested, leave, confirmLeave, cancelLeave }` for editors: call `leave()` from Cancel and from the sheet's `onClose`, and give the other three to a `ConfirmActionModal`. It stops links (inside the app or out of it), closing the tab, and the browser's Back and Forward. `dirty` must turn false once the draft is dropped. Back and Forward need `SmoothRouter`. With two unsaved forms open at once, Back asks for each of them; a link asks once and leaves both.
- Motion: `motionOff`, `crossFade`, `useCountUp` (`lib/motion.ts`), `useListSlide`, `useColumnSlide` (`lib/flip.ts`), `revealTheme`, `originOf` (`lib/themeReveal.ts`). See `motion.md`.
- Files: `downloadTable(title, head, rows, format?)`, `saveBlob(blob, fileName)`, `toXlsx`, `toCsv` (cells that look like formulas are neutralised).
- Data: `createStore(initial, { name, local }?)` (`lib/store.ts`; a named store is what `live` shares), `newId`, `submit(fn)`, `useNow(step)`, `parseNumber`, `cleanPhone`, `ago`, `formatTime`, `formatNumber`.
- `retryLazy(() => import(…))` (`lib/retryLazy.ts`) instead of `lazy`; `RouteErrorBoundary area="part"` around it for a part of a page.
- `getSaveError(err)`: the toast of a failed save.
- `classify(status | null, online) → 'ok' | 'signedOut' | 'offline' | 'unreachable' | 'error'` (`lib/outcome.ts`).
- `copyText(text, done?, onDone?)` (`lib/copy.ts`): copies and toasts, also when the browser refuses.
- `formatBytes(n)` → `1.5 MB`; put it in `<bdi dir="ltr">`.
- `visibleCode(text)`, `visibleProse(text)` (`lib/visible.ts`): show hidden and direction-changing characters as `⟨U+202E⟩`, so text written by someone else cannot look like something it is not. `visibleCode` for names, paths and code; `visibleProse` for sentences (keeps what Arabic and emoji need). For display only: never save, compare or send the result.
- `diffKinds(lines, git)`: what each line of a diff is. `routePath(pathname, root)`: a path as the router sees it, `null` outside the app.
- `noteBuild(id)`, `useNewBuild()` (`lib/newBuild.ts`): see `patterns.md`, “A new version is out”.
- `cn`, `intlLocale()` (`ar-EG-u-nu-latn` / `en-GB`), `formatDate`, `formatDateTime`, `formatDay` (a `YYYY-MM-DD` day, the same in every time zone), `formatCompact`, `useDebouncedValue`, `useUrlFilters`.
- `i18n/index.ts`: en + ar, detection, `<html lang dir>` sync. `SUPPORTED_LANGUAGES`, `isRtl`.
- `components/shared` also has `ScrollRow` (one row that scrolls, with drag and edge fade) and `Truncate`.

## Reference page — `pages/records`

`index.tsx` (list with every piece above, server data), `RecordSheets.tsx` (detail sheet with tabs or one page by preference, create and edit form), `status.ts` (status → tone), `mockApi.ts` (replace with the real API; keep the shapes: `{ rows, total, counts, stats, groups }`, bulk `{ ok, failed }`).

## Reference page — `pages/overview`

`index.tsx` (needs-action + month groups with counting numbers, charts, split row), `Charts.tsx` (lazy recharts: area, line, bar with the shared axis/tooltip config), `mockApi.ts` (one `getOverview()` call returning every number the page shows).
