# Responsive layouts

- **Situation:** making screens work from a 360 px phone to a wide monitor: "the page scrolls sideways on mobile", tables on phones, a sidebar that should become a drawer, "the bottom button hides behind the browser bar", cards that look wrong in a narrow column, "the layout jumps after load", "the form lost what I typed when I rotated the phone", Arabic text overflowing.
- **Skip when:** the screen is only ever shown on one known device (a kiosk, a kitchen display) with a fixed resolution.
- **Decision:** mobile-first CSS does all layout: Tailwind breakpoints for page structure, container queries (`@container`) for components that sit in columns of different widths, and one DOM per component at every width; JavaScript never decides layout from `window.innerWidth`. Every action exists at every width (overflow menus, not removed features), content reflows at 320 CSS px without sideways scrolling except inside tables, maps and code, and pinch zoom is never disabled. The project's breakpoints and layout components win over the defaults below; reflow, zoom and touch-target sizes stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Pages readable and usable on a phone and a laptop |
| Standard | Data-heavy screens, forms, dashboards used on phones and tablets |
| Advanced | Several layouts per screen (master-detail), foldables, kiosk and TV sizes |

## Rules

### Minimum — always, never cut

- Write base classes for the phone and add `md:`/`lg:` for wider screens; test at 360, 768 and 1280 px in Arabic and English.
- No sideways page scroll at 320 CSS px (WCAG 1.4.10 Reflow); wide tables, maps and code scroll inside their own container.
- Never `maximum-scale=1` or `user-scalable=no` in the viewport; text works at 200 % zoom (WCAG 1.4.4).
- Touch targets at least 24 × 24 px and 44 × 44 px for primary actions on phones (`frontend/touch-mobile-web.md`).
- Hiding something with `hidden md:block` is layout, not access control: data the user may not see is not sent (`frontend/permission-aware-ui.md`).

### Standard — adds

- Layout decisions in CSS only. When behaviour must differ (drawer vs dialog), render one neutral version on the server and switch after mount with `matchMedia`, never with a server guess from the user agent (hydration mismatch, layout shift).
- One DOM per component: never render a mobile and a desktop copy and hide one with CSS (duplicate ids, double forms, double requests); a rotation or resize never remounts a form.
- Container queries for reusable components: the parent gets `@container`, children use `@md:grid-cols-2`, so a card adapts to its column, not the window.
- Tables under `md`: keep the table, scroll inside its wrapper (`overflow-x-auto`), first column `sticky start-0` with a surface background; lists read mostly on phones (driver's orders) use a card list at every width instead.
- Sidebar becomes a drawer under `lg` (`frontend/navigation-shell.md`); sticky action bars sit at the bottom on phones with `pb-[env(safe-area-inset-bottom)]` and `viewportFit: "cover"`.
- Full-height layouts use `h-dvh`, not `h-screen` (`100vh` hides content behind mobile browser bars).
- Flex children that hold text get `min-w-0` so long Arabic names truncate instead of pushing the layout; user text uses `break-words` (`overflow-wrap: anywhere` for long URLs and codes).
- Images use `next/image` with a `sizes` that matches the layout and fixed aspect ratios, so nothing shifts on load (`frontend/web-performance.md`).
- Logical properties only (`ps-4`, `start-0`), so RTL needs no separate responsive rules (`frontend/rtl-i18n.md`).

### Advanced — adds

- Master-detail: list and detail side by side at `lg`, detail as its own route on phones, both from the same URL (`/orders/123`), so links work at every width.
- Large screens cap line length (`max-w-prose` for text) and use extra space for more columns, not wider paragraphs.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User rotates the phone in the middle of a long form | Same DOM, no remount, input kept; only CSS changes |
| 360 px phone opens a 12-column invoice table | Table scrolls inside its wrapper with the item column sticky; the page itself does not scroll sideways |
| User zooms to 200 % on a laptop | Content reflows into one column; nothing clipped; no overlapping fixed headers |
| Customer name of 60 Arabic characters in a card header | Truncated with ellipsis via `min-w-0 truncate`; full name in the detail and in the accessible name |
| A pasted URL of 300 characters in a comment | Wraps with `overflow-wrap: anywhere`; layout width unchanged |
| iPhone with the home bar, sticky "Pay" button | Button sits above the home indicator through `env(safe-area-inset-bottom)` |
| Server rendered a desktop layout from the user agent, phone hydrates | Not done: layout is CSS, so the first paint is already right; no shift |
| Cashier removes `hidden md:block` in devtools to reveal the admin-only cost column | Nothing to reveal: the cost data is not in the cashier's response at all; CSS hiding never protects data |
| Data at 100×: 1,000 order cards on a phone list | Paginated or virtualised (`frontend/infinite-lists.md`); never 1,000 cards plus a hidden 1,000-row table in the DOM |
| Twice / parallel: window resized repeatedly on a dashboard | Container queries restyle without re-rendering React; no resize listeners refetching data |
| Card used in a 300 px sidebar and in a 900 px main column | Container query gives the stacked layout in the sidebar and two columns in the main area |

## Example — Standard, Next.js + Tailwind v4

```tsx
import type { Viewport } from "next"

export const viewport: Viewport = { width: "device-width", initialScale: 1, viewportFit: "cover" }

export function OrdersLayout({ Filters, Table, Summary }: TOrdersLayoutProps) {
  return (
    <div className="grid min-h-dvh grid-cols-1 gap-4 p-4 lg:grid-cols-[18rem_minmax(0,1fr)]">
      <aside className="min-w-0">{Filters}</aside>
      <main className="min-w-0 space-y-4">
        <section className="@container">
          <div className="grid gap-3 @md:grid-cols-2 @3xl:grid-cols-4">{Summary}</div>
        </section>
        <div className="overflow-x-auto rounded-card border border-border">{Table}</div>
      </main>
      <div className="sticky bottom-0 border-t border-border bg-surface p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] lg:hidden">
        <Button className="w-full">{Labels.NewOrder}</Button>
      </div>
    </div>
  )
}

export function StickyFirstCell({ children }: { children: React.ReactNode }) {
  return <th scope="row" className="sticky start-0 z-10 bg-surface text-start">{children}</th>
}
```

`minmax(0,1fr)` stops a wide table from stretching the grid; the summary cards respond to their container. Other stacks: plain CSS uses `@container` and `@media (width >= 48rem)` the same way.

## Verify

- [ ] `[M]` At 320 px wide, no page-level horizontal scroll on every main screen (Arabic and English).
- [ ] `[M]` Pinch zoom works; the viewport meta has no `maximum-scale`.
- [ ] `[S]` Rotating a phone mid-form keeps the input.
- [ ] `[S]` No component renders twice for mobile and desktop (search for `md:hidden` siblings with the same content).
- [ ] `[S]` Lighthouse CLS under 0.1 on phone emulation.
- [ ] `[A]` Master-detail links open the same record at every width.

## Pitfalls

- **`useMediaQuery` deciding layout on first render** → hydration mismatch and a visible jump → CSS breakpoints.
- **Mobile and desktop copies of a component** → double ids, forms and requests → one DOM.
- **`h-screen` on phones** → bottom buttons hidden behind the browser bar → `h-dvh`.
- **Missing `min-w-0`** → one long name breaks the whole grid → allow shrinking.
- **Disabling zoom** → low-vision users cannot read → never.

## Related

`frontend/touch-mobile-web.md` · `frontend/navigation-shell.md` · `frontend/tables-large-data.md` · `frontend/rtl-i18n.md` · `frontend/web-performance.md` · `frontend/accessibility.md`
