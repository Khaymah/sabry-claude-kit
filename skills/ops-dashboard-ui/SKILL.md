---
name: ops-dashboard-ui
description: "The house dashboard, as working code: builds a new admin dashboard, or converts one that is already running, so it looks and moves exactly like the reference (graphite + gold, dark by default, Arabic RTL + English). Ships the sidebar that folds to icons, top bar, smart table (search, sort, grouping, column order and hiding with motion, Excel, bulk actions, server or browser data), cards instead of tables on phones, stacked side sheets, personal settings (11 accents, font, density, motion, live preview), 26 fixed motions, eleven ready modules (work list with several filters and every kind of sheet, Markdown documents with a readable comparison of versions, calendar, performance, org chart, sign-in and roles, import/export, rules, trash, live presence and edit locks, help), one command that creates the complete example, and scripts that audit every screen, measure the motion and generate the handoff document. React 19 + Tailwind v4 + base-ui. Use when starting, converting, extending or reviewing a dashboard, admin panel, back-office or internal tool, or when the owner says \"ops dashboard\", \"داشبورد\", \"لوحة تحكم\", \"نفس نظام الداشبورد\", \"زي الديمو\", \"حوّل الداشبورد دي\", \"the dashboard design system\"."
---

# Ops Dashboard UI

The result must look and move like the reference, not be inspired by it. So this skill is **code to copy, not a description to follow**: `assets/kit/` is a complete Vite app that passes `tsc -b`, `eslint`, its tests and `vite build`, and is clean under `scripts/audit-ui.mjs`. `assets/modules/` holds the rest of the reference as eleven parts that install with one command. Pictures are in `assets/reference/`.

**Three rules above all others**
1. **Copy the files.** Never rewrite a kit component from memory or from its description. Need something it lacks → add a prop to it.
2. **Change data, words and brand. Nothing else.** A different spacing, radius, size, colour role or duration needs the owner's approval first.
3. **Prove it.** A page is done when the audit is clean, the motion check passes and it matches the reference picture, not when it looks right to you.

## Which job is it?

| The owner has | Do |
|---|---|
| nothing yet, wants a dashboard | **New**, below |
| a dashboard that runs | **Convert**: follow `references/adopt.md` |
| a dashboard built with this skill | Extend: copy the nearest example page, then **Finish** |

## New

1. Create it, then `npm install`:

   ```bash
   node "<skill>/scripts/create.mjs" <target> --all            # the complete example: every page, sheet, filter and setting
   node "<skill>/scripts/create.mjs" <target> requests access  # or only the modules the project needs
   ```

   The owner wants "the same as the demo" → `--all`, then remove what the project does not need. Unsure which modules → ask, with the table in `references/modules.md`. Change the title in `index.html`.
2. `src/app/brand.ts`: the brand. `src/app/nav.ts`: sections, routes. `src/app/directory.ts`: the real people and the signed-in user.
3. **Colour:** keep the house palette. The project has a brand colour → change only the `--p10-*` slots and `--aurora` in `src/index.css`, then run `scripts/ratio.mjs` and the contrast rules in `references/tokens.md`.
4. **Pages:** a new page is a new folder in `src/modules/`, copied from the nearest one (`requests` for a list with filters and sheets, `pages/records` for a list the server sorts and pages, `pages/overview` for the home). Swap `mockApi.ts` for the real API and keep the shapes: a list returns `{ rows, total, counts, stats, groups }`, a bulk call returns `{ ok, failed }`.
5. **Every page has its actions.** A page that shows data also lets the user add, edit and remove it, unless the owner says it is read-only. No page of numbers nobody can enter.
6. **Words** through `t()` in `en.json` and `ar.json`. Arabic is simple Modern Standard Arabic, never dialect, with plural forms (`_zero/_one/_two/_few/_many/_other`) for every count.

## Signing out (both jobs)

**A person is signed out only for a stated reason** (`signedOut` · `idle` · `expired` · `revoked` · `disabled`; `ended` is the kit's own fallback, never sent by a server). A lost connection, a timeout or a server error never signs anyone out: it has its own screen. `references/patterns.md`, “Session and connection”.

**Sign-in is steps:** the email and password first, then the code screen only for an account that has two-step on, then any consent or link screen on its own; never one form holding all of them.

## Finish (both jobs)

```bash
node "<skill>/scripts/audit-ui.mjs" http://localhost:5173 --modes dark,light --out .agents/scratch/audit --shots
node "<skill>/scripts/motion.mjs" http://localhost:5173 --list /records
node "<skill>/scripts/handoff.mjs" . --lang ar --name "<project>" --out HANDOFF.md
```

1. The audit is clean at 1440, 360 and 320, in every language and both modes. Fix the cause, never hide the symptom.
2. Look at the pictures yourself next to `assets/reference/`. The audit finds broken things, not ugly ones.
3. The motion check passes. Every motion comes from `references/motion.md`.
4. `HANDOFF.md` is part of the delivery: generated from the code, gaps marked ✍️ filled in. See `references/handoff.md`.

## Files

| Path | Read it when |
|---|---|
| `assets/kit/` | always: this is what you copy |
| `assets/modules/` | the rest of the reference, installed by `add-module.mjs` |
| `assets/reference/*.png` | comparing a page |
| `references/kit-map.md` | before writing any component, to find the one that exists |
| `references/patterns.md` | building a list, a home or a sheet |
| `references/modules.md` | choosing or wiring a module, connecting it to the API |
| `references/adopt.md` | converting a running dashboard |
| `references/motion.md` | anything moves |
| `references/mobile.md` | any page (phones are half the work) |
| `references/quality.md` | before saying a page is done |
| `references/handoff.md` | delivering, or moving a prototype into production |
| `references/tokens.md`, `references/components.md` | exact values, or porting to another stack |
| `scripts/create.mjs` · `add-module.mjs` | starting, and adding a part later |
| `scripts/audit-ui.mjs` · `motion.mjs` · `handoff.mjs` · `ratio.mjs` | the Finish steps; `ratio` only after a palette change |

Not in the kit: chat inside a record, money and commission screens. Build them from kit parts and say they are new.

## What makes it look right

1. **Density.** 4px step at half steps (`gap-1.5`, `p-[11px]`, `gap-[9px]`). No 24px paddings.
2. **Depth by surface and a 1px border.** Shadows only on floating layers.
3. **One solid accent per screen** (the main action) plus the brand mark and the active nav item. Everything else selected = accent ink on a 7–13% tint.
4. **Three text levels by colour**: `text-strong` → `text-foreground` → `text-muted-foreground`. Weights 400/500/600.
5. **Shape by role:** containers 20px, controls 12px, toolbar controls 10px, chips 12px, avatars and counters round.
6. **One number, one place.** A value appears once per screen. Status counts live in the chips.
7. **Boxes hug their content; rows have no holes.** `MetricGrid` and `KpiStrip`, never `auto-fit`.
8. **Side sheets, not pages,** for detail, edit and create. Escape closes the top one only.
9. **The action names itself.** A confirm button says "Delete" or "Cancel key", never two buttons that both read "Cancel".
10. **Statuses explain themselves:** `StatusHelp` beside any set of statuses, with the meaning and the next step.
11. **Tokens only** in components: no hex, no `red-500`. Logical properties only. `<bdi dir="ltr">` around phones, ids and money.
12. **`dvh`, never `vh`.**
13. **Newest on top, and still.** A list opens with the last edit or activity first, and nothing moves between a placeholder and its data.
