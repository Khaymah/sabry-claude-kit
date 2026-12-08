# Dashboard widgets layout

- **Situation:** a home dashboard made of cards and widgets that users can add, remove, reorder and resize; "each user wants their own dashboard", "reset to default", the branch manager sees widgets the cashier must not, "the dashboard opens slowly with 20 widgets", the layout breaks on mobile or in Arabic, "my layout disappeared after the update".
- **Skip when:** a fixed dashboard nobody customises (one page, `frontend/charts-dashboards-ui.md` covers the tiles), or an embedded BI tool. Tile numbers and charts: `frontend/charts-dashboards-ui.md` and `backend/reporting/dashboards-kpis.md`; where the layout is stored: `backend/workflows/user-preferences-settings.md`.
- **Decision:** the layout is an ordered list of `{ WidgetId, Size }` from a widget catalog in code, saved as one user preference and validated by the same Zod schema on the server; the page renders it on a CSS grid whose flow handles RTL and small screens, so there are no x/y coordinates. On load the saved list is reconciled with the catalog and the user's current permissions, each widget is code-split, mounted near the viewport, and owns its query, error boundary and four states. Sizes, caps and the preference key are defaults when the project has none; the project's grid and widget components win. Permission checks on every widget endpoint and server-side validation of the saved layout stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Fixed order per role, widgets can only be hidden or shown |
| Standard | Per-user order and size, edit mode with keyboard reordering, reset to the tenant default, lazy widgets |
| Advanced | Several named dashboards per user, tenant admins publishing default layouts per role, widget settings (range, branch) |

## Rules

### Minimum — always, never cut

- Each widget has its own data endpoint checked by permission and tenant on the server; hiding a widget in the layout is never the protection.
- Unknown or no-longer-permitted `WidgetId`s in a saved layout are dropped at render time without an error, and the stored preference is not rewritten by the client.
- Each widget is wrapped in its own error boundary and four states (`frontend/error-boundaries.md`, `frontend/four-states.md`); one crash or slow endpoint never blanks the grid.
- Reserve each widget's height by its size class before data arrives, so lazy widgets do not shift the page.

### Standard — adds

- Catalog in code: `WidgetId` → component (via `next/dynamic` with `ssr: false` for chart widgets), allowed sizes, required permission, default size. The server validates layouts against the same ids.
- Layout schema: array of 1–24 unique `WidgetId`s with `Size` in `S | M | L`; saved via `PATCH /me/preferences` under `Dashboard.Layout`; an invalid body gets `400 VALIDATION_FAILED`.
- Grid: `grid-cols-1 md:grid-cols-6 xl:grid-cols-12`; `S` = 3 columns, `M` = 6, `L` = 12 on wide screens, full width on phones. Grid order follows the document direction, so RTL needs no mirroring code.
- Edit mode is explicit ("تخصيص"): drag handles appear, data refreshing pauses, Save sends the whole list once, Cancel restores the saved list. No save on every drag.
- Reordering works without a mouse: each widget's menu has "تحريك للأمام" / "تحريك للخلف" and the drag library's keyboard sensor; moves are announced in a polite live region ("المبيعات اليوم: الموضع ٣ من ٨").
- Widgets below the fold mount when within 300 px of the viewport (IntersectionObserver) and only then fetch; above-the-fold widgets fetch immediately.
- "إعادة الضبط": removes the user's override so the tenant default (or catalog default) applies again; confirm first.
- New widgets released in the catalog do not appear in a customised layout by themselves; they show in the "إضافة عنصر" list with a "جديد" tag.
- Query keys include the scope (`frontend/data-fetching.md`), so a branch switch reloads every widget for the new branch.

### Advanced — adds

- Named dashboards (`Dashboard.Layouts` with up to 5 entries) with a selector in the URL (`?Board=sales`).
- Tenant admins publish a default per role through a permissioned, audited route; users still override.
- Widget settings (date range token, branch) live inside the layout item, validated against the widget's own schema and the user's scope on the server.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Saved layout has `ProfitMargin`, and the user's role lost the permission | Widget not rendered; its endpoint would return `403`/`404` anyway; the rest render in order |
| Saved layout references a widget removed from the catalog after a release | Skipped silently; the layout still loads; the next Save drops it |
| Attacker saves a layout with `{ WidgetId: "AdminRevenue" }` or 500 items | Server: unknown id or over 24 items → `400 VALIDATION_FAILED`; a permitted-only check happens when the widget's data is requested, not by trusting the layout |
| Data at 100×: 24 widgets on a slow 3G phone | 4–6 above-the-fold widgets fetch first; the rest mount on scroll; chart code loads per widget; initial JS stays within the page budget (`frontend/web-performance.md`) |
| Same user edits the layout on laptop and phone (Twice / parallel) | One preference key: the later Save wins as a whole list, never a merge into duplicates; the other device picks it up on next load |
| Save clicked twice quickly | Button disabled while pending; both bodies are identical, so a repeat is harmless |
| Arabic UI on a 360 px phone | Every widget spans the full width in saved order; drag handles hidden; reorder through the menu |
| One widget's endpoint returns `503 OVERLOADED` | That card shows its error with Retry after `Retry-After`; the others are unaffected |
| User switches branch during edit mode | Edit mode stays; widgets refetch with the new scope; the unsaved order is kept |
| Old saved layout from before sizes existed (`["Sales","Orders"]`) | The client migrates it in memory (default size per widget) and saves the new shape only when the user saves |

## Example — Standard, Next.js + Zod

```tsx
import { z } from "zod"

export const Sizes = ["S", "M", "L"] as const
export const LayoutSchema = z.array(z.object({ WidgetId: z.string().max(40), Size: z.enum(Sizes) })).min(1).max(24)
  .refine((Items) => new Set(Items.map((I) => I.WidgetId)).size === Items.length, { message: "duplicate" })
export type Layout = z.infer<typeof LayoutSchema>

type CatalogEntry = { Component: React.ComponentType; Permission: string; Sizes: readonly (typeof Sizes)[number][]; DefaultSize: (typeof Sizes)[number] }

export function ResolveLayout(Saved: unknown, Fallback: Layout, Catalog: Record<string, CatalogEntry>, Permissions: ReadonlySet<string>) {
  const Raw = Array.isArray(Saved) ? Saved.map((Item) => (typeof Item === "string" ? { WidgetId: Item, Size: Catalog[Item]?.DefaultSize ?? "M" } : Item)) : Saved
  const Parsed = LayoutSchema.safeParse(Raw)
  const Items = Parsed.success ? Parsed.data : Fallback
  return Items.flatMap((Item) => {
    const Entry = Object.hasOwn(Catalog, Item.WidgetId) ? Catalog[Item.WidgetId] : undefined
    if (!Entry || !Permissions.has(Entry.Permission)) return []
    return [{ WidgetId: Item.WidgetId, Size: Entry.Sizes.includes(Item.Size) ? Item.Size : Entry.DefaultSize }]
  })
}

const SpanClass = { S: "md:col-span-3", M: "md:col-span-6", L: "md:col-span-6 xl:col-span-12" } as const
const HeightClass = { S: "min-h-32", M: "min-h-72", L: "min-h-72" } as const

export function DashboardGrid({ Items, Catalog }: { Items: Layout; Catalog: Record<string, CatalogEntry> }) {
  return (
    <ul className="grid grid-cols-1 gap-4 md:grid-cols-6 xl:grid-cols-12">
      {Items.map(({ WidgetId, Size }) => {
        const Widget = Catalog[WidgetId].Component
        return (
          <li key={WidgetId} className={`${SpanClass[Size]} ${HeightClass[Size]}`}>
            <WidgetBoundary Title={WidgetId}>
              <MountWhenNear>
                <Widget />
              </MountWhenNear>
            </WidgetBoundary>
          </li>
        )
      })}
    </ul>
  )
}
```

`ResolveLayout` accepts the old string-array shape, falls back to the tenant default when the saved value does not parse, keeps only catalog entries the user may see (`Object.hasOwn` stops ids like `constructor`), and resets a size the widget no longer allows to its default. `WidgetBoundary` is from `frontend/error-boundaries.md`; `MountWhenNear` renders its children once an IntersectionObserver with `rootMargin: "300px"` fires. Other stacks: react-grid-layout when free placement is a real requirement, with its layout validated the same way and `isDraggable` off on phones; dnd-kit `SortableContext` with `rectSortingStrategy` for the ordered list.

## Verify

- [ ] `[M]` Remove a permission: its widget disappears and its endpoint answers `403` or `404` when called directly.
- [ ] `[M]` Make one widget endpoint fail: the others render.
- [ ] `[S]` Reorder with the keyboard only; the live region announces the new position; Save persists it.
- [ ] `[S]` With 20 widgets, the network shows only the visible ones fetching on load.
- [ ] `[S]` Arabic layout: first widget at the top right on desktop, full width on a phone, no horizontal scroll.
- [ ] `[A]` A tenant admin's new role default applies to users without an override.

## Pitfalls

- **Pixel x/y coordinates** → overlap and broken RTL on other screens → ordered list on a grid.
- **Saving on every drag event** → request storm and half-saved layouts → explicit Save.
- **One page-level query for all widgets** → slowest widget blocks all → a query per widget.
- **Trusting the saved layout for access** → hidden widget still reachable by URL → permission on each endpoint.

## Related

`frontend/charts-dashboards-ui.md` · `backend/workflows/user-preferences-settings.md` · `frontend/error-boundaries.md` · `frontend/four-states.md` · `frontend/web-performance.md` · `frontend/permission-aware-ui.md` · `frontend/accessibility.md`
