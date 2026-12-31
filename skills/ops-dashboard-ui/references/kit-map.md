# Kit map

Everything in `assets/kit/src`. Import through the folder barrels (`@/components/shared`, `@/components/filters`, …). Before writing any UI piece, find it here; extend the kit component (new prop or variant) instead of writing a second one.

## Shell — `components/layout`

| Export | Use |
|---|---|
| `DashboardLayout({ sidebar, resolveMeta, skeletons?, desktopBar?, topBarEnd?, guard? })` | Route element around all dashboard routes. Owns the sheet stack, focus rescue, the fold of the sidebar and its motion, the phone top bar and the desktop bar. `resolveMeta(pathname) → { titleKey, sectionKey? }`. `guard(page)` wraps the page: permissions, app-wide sheets. |
| `Sidebar` props | `brand { monogram, logo?, titleKey, subtitleKey? }`, `sections`, `badges? { [itemId]: number }`, `badgesLoading?`, `ready?`, `foldable?` (groups collapse), `footer?`, `railFooter?(expand)`. Filter `sections` by permission first. `NavItemDef.match` keeps an item active on child routes. |
| `ShellFooter`, `RailFooter` | User card, settings and log out under the menu, and their icon version. |
| `TopBar({ user, onUser, onRefresh?, children? })` | Desktop bar content. Extra icons (bell, help) go in `children` with the `TOP_ICON` class. |
| `SmoothRouter({ basename?, prepare? })` | `BrowserRouter` with the page crossfade. `prepare(pathname)` returns the promise of the page's code, or `null` when it is there: the old page stays until the new one is ready, 600ms at most, and the last press wins. `main.tsx` passes Vite's `base`, so an app under `/admin/` needs only `base: '/admin/'` in `vite.config.ts`. It asks `lib/popGuard.ts` before it follows Back or Forward. |
| `src/app/nav.ts` | Nav, route meta and route skeletons. |
| `src/app/pages.ts`, `pageLoads.ts` | Every page with its code; `preparePage(pathname)` for `SmoothRouter`, `loadAhead()` brings the other pages while the browser is idle (not when it asks to save data). A page of your own goes into `pages.ts`, or it opens with a blank step. |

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

`SmartTable<T>` is every list. It draws a table on desktop and cards on a phone, and remembers order, hidden columns, grouping and page size per user under `id`. `sort` is the order the list opens with, every time: the newest edit or activity on top (`sort={{ id: 'at', dir: 'DESC' }}`). A header press sorts ascending, then descending, then goes back to `sort`; the column of a `sort` that is `DESC` starts descending. A sort chosen by hand lasts until the page is left and is not saved, so a list never opens in an order that was picked weeks ago. Without `sort` the rows keep the order they came in.

| Prop | Use |
|---|---|
| `id`, `rows`, `rowKey`, `columns` | `columns[i] = { id, label, value(row), cell(row), text?, out?, hidden?, sortable?, short?, card?, skeleton? }`. `value` sorts, `text` is searched, `out` goes to Excel. The first column is pinned. |
| `onOpen`, `canOpen`, `actions` | Row press opens the sheet; `canOpen(row)` false makes that row plain, with no button role and no pointer; `actions(row)` is the pinned `RowActionsMenu`. |
| `lead`, `help`, `filters`, `tools`, `action`, `notice` | Status chips · status guide · `MoreFilters` beside the search · replaces the search · the one main button · bulk bar and active filters. |
| `groups`, `group`, `lockGroup` | `{ id, label, of(row) → { rank, label }, sort? }`. `group="none"` starts without groups. `lockGroup` hides the “view by” menu, for a list with one fixed grouping. |
| `selection` | `{ selected: Set<string>, onChange, isSelectable?, label? }`. `label(row)` names each checkbox for a screen reader (“Select Mona Adel”). |
| `exportName` | Shows the Excel button. Leave it out when the user may not export. |
| `remote` | Data from a server: `{ total, pending, refetching, onQuery, groupTotals?, exportRows? }`. `onQuery` receives `{ page, limit, search, sort, group }` (`sort: null` is the server’s own order); feed it to the query key with `placeholderData: keepPreviousData`. |
| `columns[i].total`, `formatTotal` | `'sum'`, `'count'` or `(rows) => node` puts a totals row at the bottom (one card after the list on a phone), over every matching row. No column asks, no row. Group headings show the same totals, except counts. |
| `expand` | `(row) => node`: an arrow opens a summary under the row, or inside the card. `RowFacts({ items: [{ label, value }] })` is the usual content. |
| `remote.totals`, `remote.groupSums`, `remote.groupTotals` | `{ columnId: node }`; `groupSums` and `groupTotals` (the group sizes) are keyed by `of(row).id`, or by the label when a group has no `id`. A server list shows only these, never a sum of the page. |
| `columns[i].filter` | Puts the column in the conditions filter: `{ kind: 'choice', options: [{ value, label, count? }], of? }`, `{ kind: 'text' | 'number' | 'date', of? }`. A `number` column may hand back numeric strings. `of(row)` is what is matched when it is not `value(row)` (choice may return a list). “is” on a text column matches `value(row)` too, so a name is found when `text(row)` holds more than the name. `label` renames the column in the panel and the pills (a unit: “Size (KB)”). In the browser the counts are computed from `rows`; a server list gives `count` itself. |
| Conditions filter | Applied on “Apply conditions” only, joined with “and”, kept in the address as `where.<id>`, never saved. `smart/address.ts` is the only code that reads or writes that address: swap it for another router; it writes the window’s address, so a memory router needs its own version. With no router the conditions work and are not kept in the address. A condition not yet applied waits (a dot on the filter button) until it is applied, cleared or the page is left. They render inside the table’s `MoreFilters` (one per table) and `ActiveFilters`, or in a button and pills of their own. |
| `useMatch(id, columns) → { active, match(row) }`, `withoutColumn(raw, column)` | For what stands beside the table: chip counts and bulk actions that must follow the applied conditions, and a ready-made filter that takes the place of a condition on the same column. It reads the address, so without a router it matches every row while the table still filters. |
| `remote.conditions`, `remote.countFor` | `conditions: true` shows the filter and sends `onQuery({ …, conditions: [{ column, op, value }] })`. `op`: `any`/`none` (value `string[]`), `contains`/`lacks`/`is` (string), `empty` (null), `eq`/`gte`/`lte` (number), `between` (`[number, number]` or `[day, day]`, ends included), `on`/`before`/`after` (`YYYY-MM-DD`), `last` (days, today included). `countFor(conditions)` returns the count shown before applying, with the page’s other filters; without it none is shown. `exportRows` must use the same conditions. `matcherOf(columns, conditions, now)` is the same matching for a mock. |
| Empty result | When the search, the conditions or the page’s `ActiveFilters` leave no row, the table says so and offers “Clear all”, which clears all three; `emptyText` is for a table that really is empty. A filter shown in `tools` or `lead` (tabs, chips) is not seen by the table. The table’s search folds Arabic letters and digits as the conditions do. |
| `columns[i].edit`, `onEdit` | `edit: { options: [{ value, label }], of?(row), can?(row) }` makes the column a choice edited in its cell (`InlineSelect`, which replaces `cell` on rows that may be edited). One function saves: `onEdit([{ row, column, value }])` returns `{ ok, failed }` (row keys). Resolve it only after `rows` hold the new values; Only ids in `failed` are reported as not changed. A rejection, an id in neither list, or no answer in `REQUEST_LIMIT` (10s, `app/connection.ts`) is unconfirmed: the server may have written it, so the table calls `onReload`, shows what `rows` then hold and offers no Undo. By mouse, touch or pen, the dot beside a cell’s value fills the cells below or above with the value it had when the drag began, and a chip counts the cells that will change; with the keyboard, Shift+arrows mark and Ctrl/⌘+D fills. An edited row keeps its place until the view changes; a row that leaves `rows` goes at once. Phones have no dragging: give `selection` a bulk action for the same change. |
| `onMove`, `narrowed` | A handle before each row (mouse, touch or pen drag, or ↑/↓ on the handle); on a phone, “Move up” and “Move down” in the card’s `RowActionsMenu` (the table adds one to a card with no actions or a single `Button`; a card with several buttons and no menu, or with custom actions that hold neither, gets no Move items: give it a `RowActionsMenu`). `onMove({ id, after, before })` returns `{ ok, failed }`: the moved row, the row it now follows and the row it now precedes, never a position. Off, with the reason and the remedy on the handle, while the table is sorted, grouped, searched or filtered (on touch screens the dead handle is hidden); `narrowed` says the page’s own filters (tabs, chips) are on. A drop is given up if the rows changed during the drag. A list paged by the server moves only within the page it holds. |
| `onReload` | Reads the rows again, for `onEdit` and `onMove` saves that were not confirmed: `() => queryClient.invalidateQueries({ queryKey }, { throwOnError: true })`. Without it, or when it fails, the message asks to reload the page. Reload in the save’s own `finally` too, so a rejected save does not leave old rows. |
| `canOpen`, `lockGroup` | `canOpen(row)` false: the row or card opens nothing, so it is not a button and has no pointer (it may still expand). `lockGroup` fixes the grouping to `group` (day headings in a log): neither the panel nor the view sheet offers another; folding still works. `DataTable` calls the first `canClick`. |
| `groups[i].of(row).id` | The group’s key: groups with one label and different ids stay apart, and a folded group stays folded in the other language. In the browser a folded group takes one place on the page; a server page is shown as it came. |
| `resetKey` | A string of the outside filters; when it changes the table goes back to page 1. |
| `loading`, `asGiven` | `loading` shows the skeleton for a list without `remote`; `asGiven` keeps the order the rows arrived in. |
| `remote.cursor` | `{ hasNext, page? }` for a server that pages by cursor: previous/next only, no search box, no page size; `page` sets the page from outside. |

### Conditions on a server: the contract

`onQuery` and `countFor` send `[{ column, op, value }]`. It is untrusted input. The server:

1. **Allow-lists** each `column` and, per column, its `op`; maps the column id to its own SQL expression. Anything else is a `400`, never skipped (skipping returns more rows than were asked for).
2. **Binds every value** as a parameter; no value or column id is put into SQL text. In `LIKE` patterns escape `%`, `_` and the escape character, then add the wildcards.
3. **Limits** the request: at most 10 conditions, 100 values in one condition, 200 characters in one value; numbers finite; days `YYYY-MM-DD`; `last` a whole number from 1 to 36500; `between` low to high.
4. **Empty and missing:** `empty` matches `NULL` and a blank string. `lacks` and `none` also match a row with no value (`col IS NULL OR …`). Every other relation leaves it out.
5. **Folds text** on both sides as `smart/foldText.ts` does (case, Arabic marks and tatweel, hamza forms, `ى`/`ي`, `ة`/`ه`, Arabic digits, repeated spaces), in a stored or indexed folded column; the search box uses the same.
6. **Days are the reader’s days.** Send the reader’s IANA time zone with the query (`Intl.DateTimeFormat().resolvedOptions().timeZone`), check it against the server’s list, and turn `on`, `before`, `after`, `between` and `last` into instant ranges `[start of day, start of next day)` in that zone. `last: N` is today and the N−1 days before it.
7. Uses the same conditions, the tenant filter and the permission filter for the list, `total`, `countFor`, group totals and `exportRows`.

### Changes on a server: the contract

`onEdit` and `onMove` are untrusted input, and the table’s `can` and disabled handle are only what the reader sees. The server:

1. **Allow-lists** each `column` and checks each `value` against that column’s choices; anything else is refused. At most one page of changes per request.
2. **Checks permission and tenant for every row**, and the same rule as `edit.can`, in the write itself (`UPDATE … WHERE id = ? AND tenant = ? AND <still editable>`).
3. **Answers per row:** `{ ok, failed }`; a row that could not be written is in `failed`, and one bad row does not undo the others. A request that fails as a whole counts as all failed.
4. **Order:** a move names `id`, `after` and `before`. `after` is `null` when the row went to the top of what the table held, which on a later page is not the top of the list: place it just before `before`. When the two are no longer neighbours, trust `after`; if `after` is gone, use `before`; if both are gone, refuse (the row is in `failed`). Store a sort key, check both neighbours belong to the same list and tenant, and do it in one transaction.
5. **Undo** is an ordinary change carrying each row’s old value, or for a move the neighbours it had before; it gets the same checks. The table offers it for 10 seconds after the save answers. For two writers on one row use a version column and put the loser in `failed`.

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
| `DataTable({ columns, rows, isLoading, isRefetching, skeletonRows, getRowKey, onRowClick, canClick, renderExpanded, sortKey, sortDir, onSort, selection, emptyText, minWidthClassName })` | The table under `SmartTable`; use it directly only inside a card. `columns[i] = { id, header, cell(row), sortKey?, skeleton?, headerClassName?, cellClassName? }`. Spread `tableLoading(query, limit)` for the three loading props. |
| `selection = { selected: Set<string>, onChange, isSelectable?(row), label?(row) }` | Adds the checkbox column (select-all for the page with indeterminate state), `aria-selected`, the selected-row tint and drag-to-select with a mouse (`useDragSelect`). Needs `getRowKey`. |
| `BulkActionBar({ count, total?, onSelectAll?, onClear, children })` | Renders only when `count > 0`. Children are `Button size="sm"` (`outline` for safe, `destructive` for delete). `onSelectAll` + `total` for "select all N" across pages when the API supports bulk by filter. |
| `RowActionsMenu({ actions: RowAction[] })` | The `⋯` menu in the last column. `RowAction = { id, label, icon?, onSelect, tone?: 'danger', disabled?, hidden?, separatorBefore? }`. Keyboard and focus via base-ui `Menu`; does not trigger the row click. |
| `TableRegion` | Wrap table + pagination so they fill the remaining height. |
| `Pagination({ page, limit, rowCount, totalCount?, isFetching, isFetched, onPrev, onNext, onPage?, onPageSizeChange?, pageSizeOptions?, hasPagination?, hasPreviousPage?, hasNextPage? })` | Under every server list. |
| `ConnectionBar({ down, checking, onRetry })`, `ConnectionState({ …same })` | Lost connection, over data or filling the page. Drawn by `ConnectionFrame`; do not place them in pages. |
| `ConfirmActionModal({ open, title, description?, confirmText?, destructive?, isPending?, onConfirm, onClose, children? })` | Destructive or irreversible actions, single or bulk. `onClose` may be a new function on every render: focus is taken once, when it opens, so a field in `children` keeps it. |
| `DiffBlock({ lines, label, git?, wrap? })` | A diff, one string per line, always left to right, with hidden characters shown. `git` for a git patch (headers and hunks get their own tone); `wrap` instead of sideways scrolling. Cap the lines you pass: every line is an element. For code only; for text a person wrote use `DiffView`. |
| `DiffView({ lines, label })` | Two versions of a text, compared as a document: headings, lists, table cells, bold and code; an edited line shows once with the removed words struck and the new ones marked; Arabic from the right, lines wrap; “Source” shows the lines as written. `lines` come from `lineDiff(before, after)` (`lib/lineDiff.ts`) or from a server in the same shape. Nothing of a line is dropped, so it is safe where a change is approved. |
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
- `useUnsavedChangesGuard(dirty, onBack, onDiscard?) → { leaveRequested, leave, confirmLeave, cancelLeave }` for editors: call `leave()` from Cancel and from the sheet's `onClose`, and give the other three to a `ConfirmActionModal`. It stops links (inside the app or out of it), closing the tab, and the browser's Back and Forward. `dirty` must turn false once the draft is dropped. Back and Forward need `SmoothRouter`. With two unsaved forms open at once, Back asks for each of them, the newest first; a link asks once and leaves both. `onDiscard` runs when the person agrees to leave by a link, Back or `leaveFirst` (close the sheet, drop the draft). `leaveFirst(run)` is for code that moves the person without a link (a command palette, signing out): it asks first when a form is unsaved, else runs at once. `run` navigates or opens something; it must not call `history.go`, which would be asked about again.
- Motion: `motionOff`, `crossFade`, `useCountUp` (`lib/motion.ts`), `useListSlide`, `useColumnSlide` (`lib/flip.ts`), `revealTheme`, `originOf` (`lib/themeReveal.ts`). See `motion.md`.
- Text: `lineDiff(before, after)`, `readableDiff(lines)`, `directionOf(text)` (right to left from 30% Arabic letters, so a line that starts with an English word still reads from the right).
- Files: `downloadTable(title, head, rows, format?)`, `saveBlob(blob, fileName)`, `toXlsx`, `toCsv` (cells that look like formulas are neutralised).
- Data: `createStore(initial, { name, local }?)` (`lib/store.ts`; a named store is what `live` shares), `newId`, `submit(fn)`, `useNow(step)`, `parseNumber`, `cleanPhone`, `ago`, `formatTime`, `formatNumber`.
- `retryLazy(() => import(…))` (`lib/retryLazy.ts`) instead of `lazy`; it also gives `.load()` and `.ready()`, which a page needs (`ModulePage.Component`); `RouteErrorBoundary area="part"` around it for a part of a page.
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
