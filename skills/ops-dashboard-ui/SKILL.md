---
name: ops-dashboard-ui
description: "Working kit + design system for dense, bilingual (Arabic RTL + English) admin and operations dashboards: sidebar shell, portal page header, filter bar over a full-height data table with sort, row selection and bulk actions, row action menus, pagination, stacked side sheets, confirm dialogs, skeleton-first loading, Alexandria type, React 19 + Tailwind v4 + shadcn (base-ui). Ships real source code that builds, plus every rule except the colours: the palette is chosen per project with the 60/30/10 rule and dropped into 13 slots. Use when starting, extending or reviewing a dashboard, admin panel, back-office or internal tool in this style, or when the owner says \"نفس نظام الداشبورد\", \"ops dashboard\", \"داشبورد إدارة\", \"the dashboard design system\"."
---

# Ops Dashboard UI

A back-office language extracted from a production admin dashboard: one dense shell, neutral surfaces, data first, colour only where it means something. This skill is **code, not a description**: `assets/kit/` is a complete Vite app (shell, every component, an example list page with bulk actions and sheets) that passes `tsc -b`, `eslint` and `vite build`. The only thing missing is the colours.

## Files

| Path | What it is |
|---|---|
| `assets/kit/` | The starter app. Copy it whole for a new dashboard, or copy `src/components/**` + `src/index.css` into an existing React/Tailwind v4 project. |
| `assets/kit/src/index.css` | The theme: 13 empty palette slots per mode → semantic tokens → Tailwind `@theme` → shared utilities (table region, sheet stack, skeleton shimmer, refetch bar). The only file a palette touches. |
| `assets/kit/src/pages/overview/` | Reference home page with no dead space: needs-action and month KPI groups side by side, three lazy charts, a split row of two equal-height lists. Copy it for the dashboard home. |
| `assets/kit/src/pages/records/` | Reference list page: KPI strip of derived values, status chips with counts, search, select, date range in "More", active filters, found count, refresh, sortable table, row selection, bulk bar, row menu, pagination, detail sheet, nested edit sheet with validation, confirm delete, toasts, partial-failure handling. Copy it for every new list page. |
| `references/kit-map.md` | Every component in the kit: file, props, when to use it. Read before writing any component, to reuse instead of re-creating. |
| `references/tokens.md` | Slot contract, contrast rules, type scale, spacing, radius, sizes, z-index, motion. |
| `references/components.md` | Exact class strings and behaviour per component (for review, or when porting to another stack). |
| `references/patterns.md` | Page anatomies (list, overview, detail), bulk-action flow, four states, theme, RTL/i18n, accessibility, permissions. |
| `scripts/ratio.mjs` | Renders a page and measures the 60/30/10 split. |

## Workflow

1. **Start from the kit.**
   - New project: `cp -r "<skill>/assets/kit" <target>` → `npm install`. Rename `package.json` name, `index.html` title, `src/app/nav.ts` brand.
   - Existing React + Tailwind v4 project: copy `src/components`, `src/lib`, `src/hooks`, `src/context`, `src/i18n` (merge keys), `src/index.css`, `src/vite-env.d.ts` (lucide deep-import types), and the `@/*` alias. Install the deps from the kit's `package.json` that are missing. Keep what the project already has when it does the same job.
2. **Palette (mandatory, before any screen).** See the next section. Until slots are filled the app renders with no colours, on purpose.
3. **Wire the shell.** `src/app/nav.ts`: brand, nav sections (lucide deep-import icons), route → title/section/description map, route skeleton map. `App.tsx`: pass the real user, logout, nav badges and a permission `guard`.
4. **Build pages by copying `pages/records/` (lists) and `pages/overview/` (home).** Replace `mockApi.ts` with real API calls and keep the shapes: a list returns `{ rows, total, counts, stats }`, a bulk call returns `{ ok, failed }`. Keep the page order: actions → KPIs → filter bar → active filters → bulk bar → error → table region → sheets → confirm.
5. **Strings.** Every visible string through `t()`, in both `en.json` and `ar.json`, with Arabic plural forms (`_zero/_one/_two/_few/_many/_other`) for counts.
6. **Check** with the checklist below, then run `ratio.mjs` on two screens in both modes.

## Palette: 60/30/10

1. **Pick the colours** with the `sabry-kit:color-palette` skill (load it): work-all-day dashboard, dark default + light mode, mood from the brief. Its contrast script must pass.
2. **Fill the slots** in `src/index.css` for `:root` (dark) and `html.light`:

| Bucket | Slots | What it paints |
|---|---|---|
| **60 · base** | `--p60-surface` (+ ink: `--p60-ink`, `--p60-ink-strong`, `--p60-ink-muted`, not counted) | cards, the table, KPI tiles, sheets, popovers, dialogs: the surfaces that hold data |
| **30 · structure** | `--p30-canvas` `--p30-chrome` `--p30-fill` `--p30-hover` `--p30-line` `--p30-line-strong` | page backdrop, sidebar + mobile top bar, inputs, table header, segmented track, neutral chips, hover fills, borders |
| **10 · accent** | `--p10-accent` `--p10-accent-ink` `--p10-on-accent` | solid: the one CTA, current page, brand monogram, switch on. Ink/tint: active nav, active chip, tab underline, selected rows, bulk bar, row action, links, sort arrow, focus ring, refetch bar, chart-1 |
| outside the rule | `--status-*`, `--chart-2…5` | state and data only; danger is never the accent |

3. **Rules for the values.** Canvas and surface must separate clearly (the surface is the 60). Light mode: chrome never equals the surface, or the sidebar counts as 60 and the split breaks. Neutrals tinted toward one hue, never pure grey. The accent usually keeps its hex in both modes; `--p10-accent-ink` shifts to keep 4.5:1 on the surface.
4. **Measure.** `node scripts/ratio.mjs http://localhost:5173/ [--light] [--storage auth.json] [--out shot.png]` (serve over http). Band: 60 = 55–68%, 30 = 25–40%, 10 = 1.5–10%. Dashboards sit low on the 10 by design: it is a ceiling, not a target. Out of band → fix placement or the canvas/surface contrast, then re-run. A page shorter than the viewport counts the empty canvas below it as 30: measure with `--height` set to the content height.

## Rules that make it look like the system

1. **Density.** 4px step at half steps (`gap-1.5`, `gap-0.75`, `p-[11px]`, `gap-[9px]`); page gap 10px, cell `px-2.5 py-2`. No 24px paddings.
2. **Depth by surface + 1px border, no shadow.** Shadows only on floating layers (popover `shadow-xl`, tooltip `shadow-lg`, sheet/dialog `shadow-float`).
3. **Accent budget.** One solid `bg-primary` per screen (header CTA) + the monogram. Everything else selected/active = accent ink + 7–13% tint. Secondary = `outline`, quiet = `ghost`, destructive = tinted `destructive`, never solid red.
4. **Three text levels by colour:** `text-strong` → `text-foreground` → `text-muted-foreground`. Weights 400/500/600.
5. **Shape by role:** containers `rounded-[20px]`, controls `rounded-xl`, compact controls `rounded-[10px]`/`rounded-lg`, chips/badges/switch `rounded-full`.
6. **Two control heights:** `h-11 md:h-10` for primary controls, `h-8` for toolbar/filters, `h-7`–`h-8` for in-row actions.
7. **Skeleton-first, no layout shift;** refetch = 2px bar + dimmed body, data stays.
8. **Logical properties only;** `<bdi dir="ltr">` around phones, ids, money, dates.
9. **Tokens only in components;** no hex, no `red-500`.
10. **Side sheets, not pages,** for detail/edit/create; stacked, Escape closes the top one.
11. **One number, one place.** A value appears once per screen. Counts per status live in the chips (or tabs); the KPI strip above them carries only what the chips can't show: money, age, SLA, today, rates. Nothing left to show → no KPI strip.
12. **Boxes hug their content; rows have no holes.** No `repeat(auto-fit,minmax(…,1fr))` for metric tiles (it stretches 3 tiles to 400px each with the number far from its label). Label sits above the value, never at the opposite edge. Inside a card, tiles use `MetricGrid` (column count fixed by the tile count, so the last row is never half empty); on a list page the `KpiStrip` is content-sized. Cards placed side by side carry the same number of rows (same height); a card whose content can't fill the height goes in its own row.

## Review checklist

- [ ] Reused kit components; no re-implemented table, sheet, chip, pagination or field (`references/kit-map.md`).
- [ ] `grep -rnE "#[0-9a-fA-F]{3,6}\b|(red|amber|green|blue|slate|gray)-[0-9]{2,3}" src --include=*.tsx` is empty.
- [ ] One solid accent per screen; `ratio.mjs` in band on two screens, dark and light.
- [ ] Contrast: ink ≥ 4.5:1 on surface, canvas and fill; accent-ink ≥ 4.5:1 on surface and its tint; on-accent ≥ 4.5:1 on accent; status text ≥ 4.5:1 on its tint.
- [ ] No value shown twice on one screen (KPI strip vs chips/tabs, tile vs chart label, card vs table footer).
- [ ] No dead space: no stretched tile, no half-empty last grid row, no card taller than its content next to a fuller one. Check at 1100, 1440 and 1920 widths.
- [ ] Four states on every data region: skeleton, refetch, empty, error.
- [ ] Bulk: selection clears on any filter change (ids survive paging), keeps failed ids after a partial failure, destructive bulk goes through the confirm dialog with the count.
- [ ] 375px: drawer sidebar, bottom sheets, table scrolls horizontally.
- [ ] Arabic: mirrored layout, LTR numbers in `<bdi>`, flipped chevrons, Arabic plurals.
- [ ] Focus ring on every control; Escape closes only the top layer; reduced motion respected.
- [ ] `npm run build` and `npm run lint` pass.
