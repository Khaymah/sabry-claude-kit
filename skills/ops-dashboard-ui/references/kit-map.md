# Kit map

Everything in `assets/kit/src`. Import through the folder barrels (`@/components/shared`, `@/components/filters`, …). Before writing any UI piece, find it here; extend the kit component (new prop or variant) instead of writing a second one.

## Shell — `components/layout`

| Export | Use |
|---|---|
| `DashboardLayout({ sidebar, resolveMeta, skeletons?, topBarEnd?, guard? })` | Route element wrapping all dashboard routes. Owns the sheet stack, focus rescue, mobile top bar, page header and the actions portal. `resolveMeta(pathname) → { titleKey, sectionKey?, descriptionKey? }`. `guard(children)` wraps the page for auth/permissions. |
| `Sidebar` props: `brand { monogram, titleKey, subtitleKey? }`, `sections NavSectionDef[]`, `user { name, role?, avatarUrl?, profilePath? }`, `onLogout`, `ready?`, `badges? { [itemId]: number }`, `badgesLoading? itemId[]` | Filter `sections` by permission before passing them. `NavItemDef.match` keeps an item active on child routes. |
| `src/app/nav.ts` | The project's brand, nav, route meta and route skeletons. The only shell file a project edits. |

## Page frame — `components/page`

| Export | Use |
|---|---|
| `PageActions` | Portal into the header's action slot: search, export, the single CTA. |
| `usePageDescription(text)` | Dynamic subtitle (greeting, counts). |
| `PageHeader` | Rendered by the layout; use directly only outside it. |
| `HubTabs({ tabs, label, before?, canView? })` | Sibling lists of one domain; active tab in `?tab=`; hidden when one tab. |
| `useUrlTab(allowed, fallback, param?)` | URL-backed tab state for custom tab UIs. |
| `SectionCard({ title?, aside?, as? })` | Every card block (charts, details, settings groups). |
| `KpiTile({ label, value, change?, hint?, tone?, to?, loading? })` | A metric on the overview, optionally a link to its filtered list. |
| `MetricGrid({ count, kind?: 'tile' \| 'card', label?, className? })`, `metricCols(count, kind)` | Grid for KPI tiles or chart cards whose columns follow the item count, so no stretched tiles and no half-empty last row. |
| `StatCard`, `EmptyState`, `SearchField`, `FilterChip`, `FilterPopover` | See `components.md`. |
| `Field({ label, hint? })`, `ChoiceChips`, `FIELD_CLASS`, `TEXTAREA_CLASS` | All forms. Native `input/select/textarea` get `FIELD_CLASS`. |

## Filters — `components/filters`

`FilterBar`, `FilterBarSpacer`, `SearchFilter` (debounced, Enter commits), `SelectFilter`, `DateRangeFilter`, `ChipGroup`, `MoreFilters` (popover for rare filters, shows active count), `ActiveFilters` (removable pills + clear all), `FoundCount`, `FILTER_CONTROL` (class for any extra toolbar control, e.g. Refresh). Keep filter values in the URL with `useUrlFilters()` (`lib/useUrlFilters.ts`: `get(key)`, `patch({ key: value | '' })`).

## Data — `components/shared`

| Export | Use |
|---|---|
| `DataTable({ columns, rows, isLoading, isRefetching, skeletonRows, getRowKey, onRowClick, renderExpanded, sortKey, sortDir, onSort, selection, emptyText, minWidthClassName })` | Every list. `columns[i] = { id, header, cell(row), sortKey?, skeleton?, headerClassName?, cellClassName? }`. Spread `tableLoading(query, limit)` for the three loading props. |
| `selection = { selected: Set<string>, onChange, isSelectable?(row) }` | Adds the checkbox column (select-all for the page with indeterminate state), `aria-selected` and the selected-row tint. Needs `getRowKey`. |
| `BulkActionBar({ count, total?, onSelectAll?, onClear, children })` | Renders only when `count > 0`. Children are `Button size="sm"` (`outline` for safe, `destructive` for delete). `onSelectAll` + `total` for "select all N" across pages when the API supports bulk by filter. |
| `RowActionsMenu({ actions: RowAction[] })` | The `⋯` menu in the last column. `RowAction = { id, label, icon?, onSelect, tone?: 'danger', disabled?, hidden?, separatorBefore? }`. Keyboard and focus via base-ui `Menu`; does not trigger the row click. |
| `TableRegion` | Wrap table + pagination so they fill the remaining height. |
| `Pagination({ page, limit, rowCount, totalCount?, isFetching, isFetched, onPrev, onNext, onPage?, onPageSizeChange?, pageSizeOptions?, hasPagination?, hasPreviousPage?, hasNextPage? })` | Under every server list. |
| `ConfirmActionModal({ open, title, description?, confirmText?, destructive?, isPending?, onConfirm, onClose, children? })` | Destructive or irreversible actions, single or bulk. |
| `PageTabs`, `Badge`, `ErrorAlert({ error, requestId? })`, `getErrorMessage(err, fallback?)`, `RequestIdBadge`, `RouteErrorBoundary`, `GlobalTooltip` (mount once), `ThemeToggle`, `LanguageSwitcher`, `PasswordInput`, `SelectCheckbox`, `EdgeArrows` | See `components.md`. |

## Ops pieces — `components/ops`

`KpiStrip({ items: { label, value?, tone? }[], label, loading? })`, `StatusChips` (single-select chips with counts), `StatusBadge({ tone })` with `StatusTone = success | warning | danger | info | gray | brand` (map each domain status to one tone in a `status.ts`), `DetailRows`/`DetailRow`, `Timeline({ items })`, `PhoneLinks({ phone })`, `Toolbar` + `ROW_ACTION` (inline row button class).

## Sheets — `components/sheet`

| Export | Use |
|---|---|
| `Sheet({ open, onClose, title, description?, size?: sm/md/lg/xl, footer?, onSubmit?, dismissible?, headerExtra?, leading?, headerContent?, tabs?, bodyClassName?, fixedHeight? })` | Detail, edit, create. Render a second `Sheet` from inside the first to stack it. `onSubmit` makes the whole panel a form. |
| `useSheetStack()` → `{ depth, show({ key, title, content, footer?, size? }), back, closeAll }` | Open a sheet imperatively (from a table cell or a toast action) without local state. |
| `useLayerEscape(open, onClose, ref)` | Any custom overlay that must join the Escape/Tab layer stack. |

## Loading — `components/skeleton`

`Skeleton`, `SkeletonLine`, `SkeletonPill`, `SkeletonStack`, `SkeletonBlock`, `CardSkeleton`, `KpiSkeleton`, `ChartSkeleton`, `ChartCardSkeleton`, `TableSkeleton`, `TableBodySkeleton`, `SheetSkeleton` family (`SheetBodySkeleton`, `FormSkeleton`, `DetailSectionSkeleton`, …), `PageSkeleton({ tabs?, toolbar?, body?: table|home|form|cards|blocks, columns?, rows?, blocks? })`, `routePageSkeleton(pathname, map)`, `RefetchBar`, helpers `tableLoading`, `isRefetching`, `keepPreviousFor`.

## Base — `components/ui`, `context`, `hooks`, `lib`, `i18n`

- `Button` (`variant`: default · outline · secondary · ghost · destructive · link; `size`: default · xs · sm · lg · icon · icon-xs · icon-sm · icon-lg), `buttonVariants` for links styled as buttons; `Switch`.
- `ThemeProvider` / `useTheme()` → `{ mode, setMode, toggle }`; the pre-paint script in `index.html`.
- `useFocusRescue` (layout), `useEdgeScroll` (scrollable tabs), `useUnsavedChangesGuard` (editors).
- `cn`, `intlLocale()` (`ar-EG-u-nu-latn` / `en-GB`), `formatCompact`, `useDebouncedValue`, `useUrlFilters`.
- `i18n/index.ts`: en + ar, detection, `<html lang dir>` sync. `SUPPORTED_LANGUAGES`, `isRtl`.

## Reference page — `pages/records`

`index.tsx` (list page with every piece above), `RecordSheets.tsx` (detail sheet + nested edit form), `status.ts` (status → tone), `mockApi.ts` (replace with the real API; keep the return shapes: `{ rows, total, counts, stats }`).

## Reference page — `pages/overview`

`index.tsx` (needs-action + month groups, charts, split row), `Charts.tsx` (lazy recharts: area, line, bar with the shared axis/tooltip config), `mockApi.ts` (one `getOverview()` call returning every number the page shows).
