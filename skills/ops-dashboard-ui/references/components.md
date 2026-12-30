# Components

Exact class strings, for review or for porting to another stack. In a React project copy the files instead. `cn()` = `clsx` + `tailwind-merge`. Icons are lucide, deep-imported (`lucide-react/dist/esm/icons/x.mjs`) to keep bundles small. Every component takes `className` last so callers can extend it.

## Button (shadcn `base-nova`, `@base-ui/react/button`, cva)

Base:
```
group/button inline-flex shrink-0 items-center justify-center rounded-xl border border-transparent bg-clip-padding
text-sm font-medium whitespace-nowrap transition-all outline-none select-none
focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 active:not-aria-[haspopup]:translate-y-px
disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20
[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4
```

| Variant | Bucket | Classes | Use |
|---|---|---|---|
| `default` | 10 solid | `bg-primary text-primary-foreground hover:bg-primary/90` | the one CTA per screen, dialog confirm |
| `outline` | 30 | `border-input bg-muted text-foreground hover:bg-accent aria-expanded:bg-accent` | cancel, secondary, theme/lang toggles |
| `secondary` | 30 | `bg-secondary text-secondary-foreground hover:bg-secondary/80` | quiet filled |
| `ghost` | — | `hover:bg-accent hover:text-foreground` | toolbar icons, menus |
| `destructive` | status | `bg-destructive/15 text-destructive hover:bg-destructive/25` | delete, ban. Tinted, never solid red |
| `link` | 10 ink | `text-primary-text underline-offset-4 hover:underline` | inline actions |

| Size | Classes |
|---|---|
| `default` / `lg` | `h-11 gap-2 px-3 md:h-10` |
| `sm` | `h-7 gap-1 px-2.5 text-[0.8rem]`, svg 14px |
| `xs` | `h-6 gap-1 px-2 text-xs`, svg 12px |
| `icon` / `icon-lg` | `size-11 md:size-10` |
| `icon-sm` | `size-9 rounded-lg` |
| `icon-xs` | `size-6` |

Pending state: replace the label with `<LoaderCircle className="size-4 animate-spin" />`, keep the width (`flex-1` in dialogs).

## Form fields

```ts
FIELD_CLASS = 'h-11 w-full rounded-xl border border-input bg-muted px-3 md:h-10 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 disabled:opacity-60'
TEXTAREA_CLASS = cn(FIELD_CLASS, 'h-auto min-h-24 py-2.5 leading-relaxed')
```

- `Field`: `<label class="flex flex-col gap-0.75 text-start">` + label `text-[13px] font-medium text-muted-foreground` + control + hint `text-xs text-muted-foreground/80` (`role="alert"` with the `alert` prop). The label wraps the control (no `htmlFor` bookkeeping).
- `ChoiceChips` (radio group as chips): `role="radiogroup"`, each `role="radio" aria-checked`, `min-h-11 rounded-xl border px-[18px] text-sm`; on → `border-primary-text bg-primary-text/13 font-semibold text-primary-text`; off → `border-input text-foreground/80 hover:bg-accent`. A disabled option shows its `reason` as `title` and a hint line.
- `SearchField` (header search): label with `sr-only` text, icon `absolute start-3.5 size-[18px] text-muted-foreground`, input = field class + `ps-[38px] pe-3`, `type="search"`.
- `Switch` (base-ui): `h-5 w-9 rounded-full`, unchecked `bg-border` (dark `bg-white/20`), checked `bg-primary`; thumb `size-4 bg-white`, `translate-x-0.5 → 4`, mirrored with `rtl:`.
- Password input with show/hide eye; phone input with searchable country select (`.phone-number-field` wrapper, same height, border and focus ring as fields).
- Dates: native `<input type="date" lang={locale}>`, `[color-scheme:light] dark:[color-scheme:dark]`.
- Bilingual content forms: one `BilingualField` per value with AR + EN side by side; unsaved-changes guard on close.

## Filter controls (toolbar size)

```ts
FILTER_CONTROL = 'h-8 rounded-[10px] border border-input bg-muted px-2.5 text-[13px] text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 [color-scheme:light] dark:[color-scheme:dark]'
```

- `FilterBar`: `role="group" aria-label`, `flex flex-wrap items-center gap-1.25`; `FilterBarSpacer` = `<span class="ms-auto">` to push refresh/export to the end.
- `SearchFilter`: debounced 350ms, Enter commits now and calls `onEnter`, trims; icon `start-2.5 size-4`, input `ps-8`, `min-w-[140px] flex-[1_1_160px]`.
- `SelectFilter`: native select with `FILTER_CONTROL max-w-[170px]`.
- `DateRangeFilter`: two dates `w-[136px] px-2`, en dash between, `max`/`min` cross-linked.
- `FilterChip`: `inline-flex min-h-8 items-center gap-1.5 rounded-lg border px-3.5 text-[13px]`; active `border-primary-text bg-primary-text/12 text-primary-text`; idle `border-input text-foreground/80 hover:bg-accent`; dashed (add-filter) `border-dashed border-input text-muted-foreground hover:text-foreground`. `aria-pressed`.
- `ChipGroup` / `StatusChips`: single-select chips with an optional count `min-w-[4ch] text-center tabular-nums opacity-70`; while counts load show a `h-2.5 w-[3.5ch]` skeleton in the same slot; missing count `—` at 40%.
- `FilterPopover` / `MoreFilters`: dashed chip trigger with `Plus` / `SlidersHorizontal` icon; active (has values) switches to the active chip style with the count; popup `rounded-xl border border-input bg-popover p-2.5 shadow-xl`, z 200, `sideOffset 6`, `align="start"`.
- `ActiveFilters`: removable pills `min-h-7 rounded-full border border-primary-text/40 bg-primary-text/10 ps-2.5 pe-1 text-xs text-primary-text`, label `max-w-[220px] truncate`, remove button `size-6 rounded-full hover:bg-primary-text/20` with `aria-label="Remove {filter}"`, then a "Clear all" text button.
- `FoundCount`: `h-8 w-32 text-[13px] text-muted-foreground` (fixed width so the bar doesn't jump), skeleton until known.
- Segmented control (period picker): track `inline-flex gap-1 rounded-xl border border-border bg-muted p-1`; segment `min-h-7 rounded-[8px] px-3 text-[13px]`; active `bg-accent font-semibold text-strong` (30, not accent); `aria-pressed`.
- Range / info pill: `min-h-[25px] rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground`, or `bg-muted` without border.

## Tabs

- `PageTabs`: `role="tablist"`, `flex gap-1 border-b border-border`; tab `-mb-px inline-flex min-h-9 items-center gap-2 border-b-2 px-4 text-sm`; selected `border-primary-text font-semibold text-strong` (accent only as the underline); idle `border-transparent text-muted-foreground hover:text-foreground`.
- Count pill in a tab: `min-w-[3.5ch] rounded-full px-1 py-px text-xs tabular-nums`; selected `bg-accent text-primary-text`; idle `bg-muted text-muted-foreground`; `tone="danger"` `bg-destructive/16 text-danger-text`.
- `scroll` mode for many tabs: no wrap, hidden scrollbar, edge arrows, selected scrolled into view.
- `HubTabs`: tabs filtered by permission, active tab in the URL (`?tab=`), hidden when only one tab is visible.

## Cards and metrics

- `SectionCard`: `flex min-w-0 flex-col gap-[9px] rounded-[20px] border border-border bg-card p-[11px] text-start`; title row `h2 text-[17px] font-semibold text-strong` + optional `aside` at the end.
- `.dashboard-card` utility = `bg-card` + 1px `border`; used by skeletons.
- `StatCard`: label `text-xs md:text-[13px] text-muted-foreground`; value `font-semibold tracking-[-0.5px] text-[22px] md:text-[30px] text-strong`; delta pill `rounded-full px-1.25 py-[1.5px] text-xs font-medium` up `bg-success/12 text-success-text`, down `bg-destructive/12 text-danger-text`, neutral `bg-muted text-muted-foreground`. Padding `p-1.75 md:p-2.5`, radius `rounded-2xl md:rounded-[20px]`. `compact`: `rounded-[18px] px-2.5 py-[9px]`, value 20px. Optional value `tone` (danger/warning/success) colours the number.
- `KpiStrip` (list pages): mobile `grid gap-1.5` + `metricCols(n)`; from `sm` `flex flex-wrap`, tiles content-sized with `sm:min-w-[136px]`, never stretched. Tile `flex flex-col gap-0.5 rounded-xl border border-border bg-card px-2.5 py-1.5`; label `text-xs text-muted-foreground truncate` above value `text-[19px] font-semibold leading-tight tabular-nums`; `—` when unknown. Returns nothing for an empty list. Items are derived values only (amounts, ages, rates), never the counts the status chips already show.
- `KpiTile` (overview): `flex min-w-0 flex-col gap-0.5 rounded-xl border border-border bg-card px-2.5 py-1.5`; label xs truncate; value `text-[20px] font-semibold leading-tight tracking-[-0.3px] tabular-nums`, optional `tone` danger/warning; third line `min-h-4 text-[11px]`: change (up success, down danger, flat muted) then hint (muted). As a link (`to`): `hover:bg-accent/50` + focus outline. Pass `change`/`hint` as `''` while loading to keep the third line's height. Give every tile in a group a third line (a real hint: "oldest 12 days", "of 87 active"), so rows line up without padding.
- `MetricGrid({ count, kind })`: `grid` + `metricCols(count, kind)` from `metric-cols.ts`. Tiles (`gap-1.5`): 1→1, 2→2, 3→3, 4→2/md:4, 5→2/md:5 (last spans 2 on mobile), 6→2/sm:3/xl:6. Cards (`gap-2`): 2→1/md:2, 3→1/md:2/xl:3 with the third spanning 2 at md, 4→1/md:2/2xl:4. More than 6 tiles → split into two groups. Override one breakpoint with `className` (e.g. `xl:grid-cols-2` when the group sits in half a row); add `flex-1 auto-rows-fr` when two groups share a row.

## Badges and status

- `Badge`: `inline-flex items-center whitespace-nowrap rounded-md px-1.5 py-1 text-xs font-medium` + variant: `brand` (accent 18% + accent-ink), `alternative` / `gray` (line 28% / 42% + strong), `danger`, `success`, `warning` (12–14% tint + `-text`).
- `StatusBadge` maps domain tones → badge variants: `success · warning · danger · info(→alternative) · gray · brand`, `!py-0.5`. One status = one tone across the product.
- Nav / attention counter: `h-[22px] min-w-[22px] rounded-full bg-destructive/16 px-[3.5px] text-xs font-semibold text-danger-text`.
- Avatar initial: `rounded-full bg-accent text-primary-text font-semibold` (32px bar, 28px cells, `text-xs`).
- `RequestIdBadge`: shows the API request id under errors, copyable.

## Data table

Container (`.data-table-container`): `overflow-hidden border border-border rounded-[20px] bg-card`, header row `bg-muted text-muted-foreground`, body rows `bg-card`, inner lines `--row-line`, last row no line, hover `5% accent-ink over card`. With a footer attached, the container's bottom corners square off and `.table-footer` takes `rounded-b-[20px]` with `-mt-px`.

- `th`: `sticky top-0 z-10 bg-muted px-2.5 py-1.5 text-xs font-medium text-start whitespace-nowrap select-none`; sortable: `cursor-pointer hover:bg-accent`, `tabIndex 0`, Enter/Space sorts, `aria-sort`, two 8px chevrons stacked, the active one `opacity-100 text-primary-text`, other `opacity-40`.
- `td`: `px-2.5 py-2 whitespace-nowrap text-start text-sm`.
- Clickable row (all rows, or those `canClick` allows): `tabIndex 0` on the row, which stays a table row for a screen reader (no `role="button"`), Enter/Space opens, `focus-visible:ring-2 ring-inset ring-primary/50`; controls inside a cell carry `data-prevent-row-click`.
- Expanded row: full-width `td` `bg-muted/40 px-2.5 py-2`.
- First column and row actions are pinned (`pin`): sticky, with a 1px line, z 5 in rows and 12 in the header. Group rows: `groupBefore`. `steady` keeps column widths and height while pages turn.
- Cell idioms: name cell = 28px avatar + name (strong, medium) + `#id` 11px muted LTR + state chips below; phone cell = LTR phone + call/WhatsApp icon links (`size-6 rounded-md border border-input hover:text-primary-text`); two-line cell = main + 11px muted secondary; empty value = `—`.
- Selection column (`selection` prop): first column `w-10`, native checkbox `size-4` (follows `accent-color`), header checkbox selects the page and shows indeterminate; selected rows get `.row-selected` (10% accent ink) and `aria-selected`; checkboxes carry `data-prevent-row-click` and take their name from `selection.label(row)`.
- Row action: `inline-flex h-7 items-center gap-1 rounded-lg border border-primary-text/40 bg-primary-text/10 px-2.5 text-xs font-medium text-primary-text hover:bg-primary-text/20`. More actions go in `RowActionsMenu`: trigger `size-8 rounded-lg border border-input`, popup `min-w-[220px] rounded-xl border border-input bg-popover p-1 shadow-xl` z 300, items `min-h-9 rounded-lg px-2 text-sm`, highlighted `bg-accent`, danger items `text-danger-text` after a separator.
- States: loading → skeleton rows (default 10, cap 30) using each column's `skeleton` shape; refetch → refetch bar + `.refetch-body`; empty → centered 48px icon tile `rounded-2xl bg-muted text-primary-text` + text; the wrapper remembers its tallest height so the page doesn't collapse between pages.

## Bulk action bar

`role="toolbar"`, `flex min-h-11 flex-wrap items-center gap-1.5 rounded-xl border border-primary-text/40 bg-primary-text/10 px-2.5 py-1.5 text-[13px]`: count (`font-semibold text-primary-text`, `role="status"`), optional "select all N" link, spacer, actions (`Button size="sm"`: `outline` / `destructive`), clear button `size-8 rounded-lg hover:bg-primary-text/20`. Sits between the filter bar and the table so the table doesn't move when it appears (it pushes content down once; no overlay). Accent tint, not solid: it stays inside the 10 budget.

## Pagination (`.table-footer`)

`flex flex-wrap items-center justify-between gap-1.5 px-2.5 py-1.75 text-[13px] text-muted-foreground`.
Start side: range text (`1–100 of 2,340`, locale numbers) + page-size select (`h-8 rounded-lg border-input bg-muted`). End side: prev/next squares `size-8 rounded-lg border border-input hover:bg-accent disabled:opacity-40` (chevrons flip with `ltr:rotate-180`), page numbers on `sm+` with ellipsis (≤ 7 shown); current page `bg-primary text-primary-foreground border-transparent`. Skeletons for the text and numbers before the first fetch.

## Sheet (side panel, stackable)

- Desktop: floats `inset-y-1.5 end-1.5`, `rounded-[20px] border`, widths 440/560/760/960/full. Mobile: bottom sheet `inset-x-0 bottom-0 max-h-[92dvh] rounded-t-[22px] border-t`. Always `bg-card border-input shadow-float`.
- Header `flex items-start gap-1.5 border-b border-border px-3 py-2.5`: optional `leading`, title `text-[18px] font-semibold text-strong`, wrapping, description `mt-1 text-[13px] text-muted-foreground`, `headerExtra`, close button `size-9 rounded-lg border border-input` (X; in a nested sheet it becomes a back arrow).
- Optional `tabs` row `px-3 pt-1`. Body `scroll-mobile flex-1 overflow-y-auto overscroll-contain px-3 py-2.5`. Footer `flex justify-end gap-1 border-t border-border bg-card px-3 py-2`.
- `onSubmit` wraps the panel in a `<form noValidate>` so the footer button submits.
- Stack: opening a sheet from a sheet pushes it; the one behind recedes (depth transform), becomes `inert`. Only the top layer gets Escape and Tab. Max visual depth 3. `dismissible={false}` while saving.
- Detail content: `DetailRows` = `<dl>` of rows `flex justify-between gap-2 border-b border-row-line py-1.5 text-sm`, label `text-muted-foreground`, value `text-end text-strong`; `Timeline` = 9px accent-ink dots on a 1px `bg-border` rail, label strong, time xs muted, note 13px muted; time and note are text or nodes.

## Code and diff

- `CodeBlock`: `flex min-w-0 flex-col gap-1.5`; `<pre dir="ltr" tabindex="0" aria-label>` `max-h-[40dvh] overflow-auto rounded-xl border border-border bg-surface p-3 font-mono text-xs leading-5 break-all whitespace-pre-wrap select-all`; under it a copy button `outline sm self-start`.
- `DiffBlock`: `<pre dir="ltr" tabindex="0" aria-label>` `max-h-[60dvh] overflow-auto rounded-xl border border-border bg-surface py-2 font-mono text-xs leading-5`; each line `block px-3 min-w-max whitespace-pre` (`wrap`: `whitespace-pre-wrap [overflow-wrap:anywhere]`). Tones: added `bg-success/10 text-success-text`, removed `bg-destructive/10 text-danger-text`, same `text-foreground`, hunk `text-info`, header `text-muted-foreground`. Hidden characters show as `⟨U+202E⟩`.

## Confirm dialog

`role="alertdialog"`, portalled to `body`, `fixed inset-0 z-[400] flex items-center justify-center bg-scrim p-2 backdrop-blur-[2px]`; panel `w-full max-w-[400px] max-h-[90dvh] overflow-y-auto rounded-[20px] border border-input bg-card p-3 shadow-float`; title `text-[17px] font-semibold text-strong mb-1`; description `text-sm leading-relaxed text-muted-foreground`; actions `flex gap-1.5`: cancel `outline flex-1`, confirm `default` or `destructive` `flex-1`. Closing is blocked while pending. Backdrop click closes. The dialog takes focus once, when it opens.

## Popover, tooltip, toast

- Popover: base-ui `Popover`, `rounded-xl border border-input bg-popover p-2.5 shadow-xl`, z 200.
- Global tooltip (one instance reading `title`/data attributes): `fixed z-[1000] max-w-[16rem] rounded-md border border-input bg-card px-2 py-1 text-xs font-medium text-strong shadow-lg`.
- Toasts: sonner, `richColors`, bottom corner on the menu's side, top centre on a phone, `theme` follows the app mode. Success after mutations, error with the API message. A new version of the app: `toast.info` that stays, with Reload. Its stylesheet is imported in `main.tsx`, not injected.

## Empty, error, loading

- `EmptyState`: `flex flex-col items-center gap-1.5 px-3 py-5 text-center`; icon tile `size-12 rounded-2xl bg-muted text-primary-text` (Inbox by default); title `text-sm font-medium text-strong`; description `max-w-sm text-[13px] text-muted-foreground`; optional action.
- `ErrorAlert`: `role="alert" rounded-lg border border-destructive/25 bg-danger-soft px-2 py-1.5 text-sm text-danger-text` + request id. One per failed query, above the content it belongs to.
- Inline validation: `role="alert" text-sm text-danger-text`.
- Skeleton primitives: `Skeleton` (`.skeleton`: 17% muted-foreground + shimmer), `SkeletonLine` (h-5 row, h-3 bar), `SkeletonPill` (h-5 w-14 full), `SkeletonStack` (two lines), `CardSkeleton`, `KpiSkeleton`, `TableSkeleton`, `SheetSkeleton`, `ChartSkeleton`, route-level `PageSkeleton`. Wrap in `role="status" aria-busy="true"`; individual bars `aria-hidden`.
- `RefetchBar`: 2px bar at the top of the container, 16% accent-ink track + sliding accent-ink thumb.

## Charts (recharts)

```ts
TOOLTIP.contentStyle = { background: 'var(--card)', border: '1px solid var(--border)', borderRadius: 10, fontSize: 12, padding: '6px 8px' }
AXIS = { tick: { fill: 'var(--muted-foreground)', fontSize: 11 }, axisLine: { stroke: 'var(--border)' }, tickLine: false }
grid = <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
```
- Series colours only from `var(--chart-1…5)`; chart-1 (accent-ink) is the primary series. Lines `strokeWidth 2 dot={false}`, areas `fillOpacity 0.18`, bars `radius [3,3,0,0]`, donuts `innerRadius 62% outerRadius 88% paddingAngle 2 stroke="none"`.
- RTL: `XAxis reversed={isRtl}`, `YAxis orientation={isRtl ? 'right' : 'left'} width 40`, compact number ticks.
- Charts are lazy-loaded with a `ChartSkeleton` fallback; each chart sits in a `SectionCard`; a set of charts goes in `MetricGrid kind="card"` so an odd count never leaves a hole. Height 190px. `isAnimationActive={false}` (the dashboard reloads data often), bars `maxBarSize={28}`. Y axis ticks: `textAnchor: 'end'` in both directions, `width 56` in RTL (SVG `start` flips under `dir=rtl`, so the labels would land on the plot).
