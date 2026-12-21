# Tokens

Three layers. Only layer 1 changes per project.

1. **Palette slots** (`--p60-*`, `--p30-*`, `--p10-*`, `--status-*`, `--chart-2…5`): raw colours, filled per project, per mode.
2. **Semantic tokens** (`--background`, `--card`, `--primary-text`, …): fixed mapping from slots. shadcn-compatible names.
3. **Tailwind utilities** (`bg-card`, `text-strong`, `border-input`, …): from `@theme inline`. Components use only these.

## 1. Slot contract (60/30/10)

| Slot | Bucket | Role | Contrast it must hold |
|---|---|---|---|
| `--p60-surface` | 60 | cards, tables, sheets, popovers, dialogs, tooltip | ink, accent-ink, status-text ≥ 4.5:1; the dominant colour of the screen |
| `--p60-ink` | text | body text, table cells | ≥ 4.5:1 on canvas, surface, fill |
| `--p60-ink-strong` | text | titles, names, KPI values, hover text | ≥ 7:1 on surface |
| `--p60-ink-muted` | text | labels, table headers, meta, placeholders | ≥ 4.5:1 on surface and fill |
| `--p30-canvas` | 30 | page backdrop between cards and around the table | ink ≥ 4.5:1; surface must separate from it (~1.1–1.3:1) |
| `--p30-chrome` | 30 | sidebar, mobile top bar | ink ≥ 4.5:1 |
| `--p30-fill` | 30 | inputs, table header, segmented track, neutral badges, empty-state icon tile, skeleton base | ink-muted ≥ 4.5:1 |
| `--p30-hover` | 30 | hover and neutral-selected fill (nav hover, active segment, ghost hover, avatar circle) | ink-strong ≥ 4.5:1 |
| `--p30-line` | 30 | card, table, sheet, divider borders | ≥ 1.2:1 on surface (visible, not loud) |
| `--p30-line-strong` | 30 | control borders (inputs, outline buttons, chips, popovers) | ≥ 1.5:1 on surface |
| `--p10-accent` | 10 | solid fill: primary button, current page, brand monogram, switch on | `on-accent` ≥ 4.5:1 on it; ≥ 3:1 against surface |
| `--p10-accent-ink` | 10 | accent as text/line/tint: active nav, active chip, tab underline, links, ring, sort arrow, refetch bar, chart-1 | ≥ 4.5:1 on surface **and** on its own 13% tint over surface |
| `--p10-on-accent` | 10 | label on solid accent | ≥ 4.5:1 on accent |
| `--status-success / -warning / -danger` | status | dot, delta pill tint base, destructive button tint | the `-text` pair ≥ 4.5:1 on a 12–14% tint over surface |
| `--status-*-text` | status | status text | as above |
| `--status-info` | status | info only | — |
| `--chart-2…5` | data | series 2–5 (chart-1 is accent-ink) | ≥ 3:1 on surface, distinct from each other and from danger |

### Dark vs light

- Dark is the default (`:root`); light is `html.light`. Same slot names, different values.
- Dark: canvas is a tinted near-black; surface one step lighter; chrome between canvas and surface; fill a hair darker than surface.
- Light: canvas a warm or cool off-white; surface pure or near white; chrome a tinted neutral distinct from both (a step darker than canvas). Never chrome = surface: the sidebar then counts as 60 and the 30 drops to ~5%.
- Why canvas is a 30: on a dense dashboard the cards and the table cover ~60% of the viewport; the backdrop around them, the sidebar and the fills make the ~30. Counting the canvas as 60 gives 75/21 and no palette can fix it.
- Measured on the kit's example page with the source palette: dark 60/37/3 (in band), light 74/23/3 (out, because chrome = surface = white). A light palette needs a chrome distinct from the surface.
- Accent usually the same in both; accent-ink lighter in dark, darker in light.
- Neutrals are tinted toward the 60's hue, never pure grey.

### Derived (don't fill)

- `--row-line` = 65% line mixed into surface (inner table rows: quieter than borders).
- `--scrim` = dialog backdrop.
- Tints are computed in components with opacity: `bg-primary-text/13`, `bg-destructive/16`, `bg-success/12`. Never add a slot for a tint.

## 2. Semantic map

| Semantic | ← Slot | Utility examples |
|---|---|---|
| `background` | canvas | `bg-background` |
| `card`, `popover` | surface | `bg-card`, `bg-popover` |
| `foreground`, `card-foreground` | ink | `text-foreground` |
| `strong` | ink-strong | `text-strong` |
| `muted-foreground` | ink-muted | `text-muted-foreground` |
| `sidebar` | chrome | `bg-sidebar` |
| `muted`, `secondary` | fill | `bg-muted` |
| `accent` | hover | `hover:bg-accent` |
| `border`, `input`, `row-line` | line, line-strong | `border-border`, `border-input`, `border-row-line` |
| `primary`, `primary-foreground` | accent, on-accent | `bg-primary text-primary-foreground` |
| `primary-text`, `ring`, `chart-1` | accent-ink | `text-primary-text`, `ring-ring/30` |
| `success`, `warning`, `destructive`, `info` | status | `bg-success/12` |
| `success-text`, `warning-text`, `danger-text` | status-text | `text-danger-text` |
| `scrim` | derived | `bg-scrim` |

Soft-badge helpers in `assets/kit/src/index.css`: `bg-brand-softer` (accent 18%), `bg-neutral-primary-soft` (line 28%), `bg-neutral-secondary-medium` (line 42%), `bg-danger-soft` / `bg-success-soft` (12%), `bg-warning-soft` (14%), with `text-fg-brand-strong`, `text-heading`, `text-fg-danger-strong`, `text-fg-success-strong`, `text-fg-warning`.

## 3. Typography

- Font: **Alexandria Variable** (`@fontsource-variable/alexandria`) for Arabic and Latin, `system-ui` fallback. `font-sans` and `font-heading` are the same. `antialiased`. Monospace only for phone inputs.
- Weights: 400 body, 500 labels/buttons/cells that matter, 600 titles/values/active. 700 only on the brand monogram.

| Size | Use |
|---|---|
| 11px | KPI delta/hint, secondary line in a cell (`#id`, phone 2), chart ticks |
| 12px `text-xs` | badges, counters, table headers, section labels, meta, sidebar role |
| 13px | filter controls, chips, field labels, breadcrumb, description in sheets, pagination |
| 14px `text-sm` | body, table cells, buttons, nav items, inputs |
| 15px | brand title in sidebar |
| 17px | section card title, dialog title |
| 18px | sheet title |
| 19–20px | KPI strip value, compact stat, KPI tile |
| 22 → 30px | stat card value (mobile → desktop), `tracking-[-0.5px]` |
| 26px | page `h1` (hidden on mobile, the top bar shows the title) |

- Numbers: `tabular-nums` everywhere they change or align. Large values get negative tracking (`-0.3px` to `-0.5px`).
- Line height: `leading-tight` for values and titles, `leading-relaxed` for descriptions and textareas.
- Truncate single-line labels (`truncate` + `title=`), never wrap nav or tab labels.

## 4. Spacing

Tailwind v4 default step (4px), used densely at half steps.

| Where | Value |
|---|---|
| page padding | `px-2 pt-2.5` → `md:px-4 md:pt-3.5`, bottom spacer 10px |
| gap between page blocks | `gap-2.5` (10px); inside a page body `gap-1.5` |
| card padding / inner gap | `p-[11px]` / `gap-[9px]` |
| header/footer inside sheets | `px-3 py-2.5` / `px-3 py-2` |
| toolbar / filter bar gap | `gap-1.5` / `gap-1.25` |
| chip group gap | `gap-1` |
| table cell | `px-2.5 py-2`; header `px-2.5 py-1.5` |
| field label → control | `gap-0.75` |
| nav item gap / section gap | `gap-1` / `gap-[9px]` |

## 5. Radius

`--radius: 0.75rem` (12px). Ladder: `sm` 7.2 · `md` 9.6 · `lg` 12 · `xl` 16.8 · `2xl` 21.6 · `3xl` 26.4 · `4xl` 31.2.

| Radius | Elements |
|---|---|
| 6px | skeleton block, tooltip (`rounded-md`), phone icon links |
| 8px `rounded-[8px]` | segment inside a segmented control |
| 10px `rounded-[10px]` | filter controls, chart tooltip |
| 12px `rounded-lg` | nav item, pagination square, sheet close button, row action, error alert |
| 14px | sidebar profile card |
| `rounded-xl` | buttons, inputs, search, popovers, KPI tile/strip, segmented track, choice chips, proof frame |
| 16 → 20px | stat card (mobile `rounded-2xl` → `md:rounded-[20px]`), empty-state icon tile `rounded-2xl` |
| 20px `rounded-[20px]` | section card, table container + footer, sheet (desktop), dialog |
| 22px top | bottom sheet on mobile `rounded-t-[22px]` |
| full | chips, badges, counters, avatars, switch, range pill |

## 6. Sizes

| Element | Size |
|---|---|
| sidebar | `w-[232px]`, `h-dvh` |
| primary control height | `h-11 md:h-10` |
| icon button | `size-11 md:size-10`; small `size-9`; tiny `size-6` |
| filter control / chip / more-filters | `h-8` / `min-h-8` |
| row action / active-filter chip | `h-7` / `min-h-7` |
| nav item | `min-h-9`, icon 18px |
| tabs | `min-h-9`, `px-4`, 2px underline |
| avatar | 38px sidebar, 28px (`size-7`) table cell |
| brand monogram | `size-10 rounded-xl` sidebar, `size-9 rounded-[11px]` top bar |
| icons | 18px nav/close/search, 16px default (`size-4`), 14px in chips and filters (`size-3.5`), 12px tiny |
| sheet widths | `sm` 440 · `md` 560 · `lg` 760 · `xl` 960 (capped at `100vw - 0.75rem`) |
| dialog | `max-w-[400px]` |
| popover | 280px default, `max-w-[calc(100vw-1rem)]` |
| table min width | `min-w-[720px] md:min-w-full` |

## 7. Elevation and z-index

| Layer | z | Shadow |
|---|---|---|
| sticky table header | 10 | — |
| refetch bar | 20 | — |
| mobile sidebar overlay / drawer | 40 / 50 | — |
| popovers (filters, menus) | 200 | `shadow-xl` |
| sheets host | stacked by index | `shadow-float` |
| confirm dialog | 400 | `shadow-float` |
| global tooltip | 1000 | `shadow-lg` |
| toasts (sonner) | 99999 | library |

## 8. Motion

| What | Value |
|---|---|
| colour transitions | `transition-colors` (150ms) |
| button press | `active:translate-y-px` |
| sidebar drawer | 200ms `ease-out` translate |
| sheet in/out + stack depth | 320ms `cubic-bezier(0.2,0.8,0.2,1)`; each level behind: −14px Y / −34px X, scale −4% / −3%, brightness −12%, max depth 3 |
| skeleton shimmer | 1.4s ease-in-out infinite, reversed in RTL |
| refetch bar | 1.1s slide, 38% width, reversed in RTL |
| refetch body | opacity 0.55, `pointer-events: none` |
| reduced motion | all of the above disabled |
