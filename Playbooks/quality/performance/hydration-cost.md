# Hydration cost

- **Situation:** the page shows quickly but clicks do nothing for a second or two, "Hydration failed" or "text content does not match" in the console, a big HTML page with a huge inline script payload, a table page that freezes on cheap phones after load, dates or numbers flickering after load, `suppressHydrationWarning` everywhere.
- **Skip when:** a client-only SPA with no server rendering (no hydration happens; see `frontend/web-performance.md`); the JavaScript download itself is the problem (`quality/performance/frontend-bundle-size.md`); which fields may cross to the client for security (`frontend/server-actions-rsc.md` owns the DTO rule; this file only adds its size cost).
- **Decision:** hydrate as little as possible: pages are Server Components, interactivity lives in small client leaves, the server-to-client payload carries only the fields those leaves render (budget 100 KB of RSC payload per page by default), slow or below-the-fold parts sit behind `Suspense` so they hydrate separately, and the server and client render identical output (dates, numbers and random values computed once on the server). Budgets are defaults when the project has none; no secret or other-tenant field in the payload is absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any server-rendered React app: no hydration mismatch warnings, no full rows passed to client components |
| Standard | Public pages and data-heavy dashboards: payload budget checked, `Suspense` boundaries, interactive leaves only |
| Advanced | Low-end device targets, very large pages: payload size in CI, below-the-fold islands hydrated on visibility |

## Rules

### Minimum — always, never cut

- `"use client"` sits on the smallest interactive leaf (a button, a menu, a form), never on a page, layout or table wrapper (`quality/performance/frontend-bundle-size.md`).
- Props to client components are DTOs of the rendered fields; never a database row, never an array of thousands of items. Lists are paged on the server (`backend/api/pagination.md`).
- Server and client render the same text: dates and numbers are formatted on the server in the tenant zone (`backend/data/time-zones.md`) and passed as strings, because the server's ICU data and time zone can differ from the browser's. No `Date.now()`, `Math.random()`, `crypto.randomUUID()` or `typeof window` branches in render output; ids for labels come from `useId`.
- Browser-only values (window size, `localStorage`, "time ago" text) are read after mount (`useEffect`, `useSyncExternalStore` with a server snapshot), never during render (`frontend/client-state.md`).
- `suppressHydrationWarning` only on a single element whose text is expected to differ (a live clock), never on `<body>` or a container to hide real mismatches (except the documented `<html>` attribute case for theme scripts).

### Standard — adds

- RSC payload (the `self.__next_f.push` scripts in the HTML) per page stays under 100 KB uncompressed by default; measure the response size of a client navigation to the route (the request with the `RSC: 1` header in DevTools) or sum the inline `self.__next_f.push(…)` scripts of the HTML.
- Below-the-fold and slow sections (comments, related products, charts) are separate Server Components behind `<Suspense fallback>`: they stream and hydrate on their own, so the header and main action become interactive first.
- Heavy client widgets that are not needed on load (rich editors, maps, charts) are `next/dynamic` with a skeleton, mounted on visibility or on click.
- A hydration mismatch in development is a failing test: the e2e suite fails on any console error containing "Hydration" on the main routes.
- Large static content (terms, article bodies, report tables with no actions) is rendered by Server Components only and never hydrated.

### Advanced — adds

- A CI check stores HTML size and RSC payload size per main route and fails at +20% against the main branch (`quality/performance/perf-regression-guards.md`).
- Interaction readiness measured in the field: input delay of the first interaction (`quality/performance/core-web-vitals-inp.md`) per route pattern.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Server renders "٣ ديسمبر ٢٠٢٦، ١١:٣٠ م" in UTC on the server and the client re-formats in Cairo time | Mismatch avoided: the server formats once with the tenant zone and passes the string; the client never re-formats it during hydration |
| Orders page passes 2,000 full order rows to a client table | Rejected in review: the server pages at 50 and passes `{ Id, Number, StatusLabel, TotalText }`; payload drops from MBs to under 100 KB |
| Attacker reads the page source and RSC payload looking for hidden fields (a `Users` row with `PasswordHash` passed to a client avatar) | Only DTO fields cross (`Name`, `AvatarUrl`); a test with two tenants searches the HTML and payload for `PasswordHash`, tokens and the other tenant's ids and finds none |
| Theme read from `localStorage` during render | Flicker and mismatch; theme is a cookie read on the server, the client store reads storage after mount |
| A third-party script modifies the DOM before hydration (translation extensions, ad injectors) | React reports a mismatch and client-renders that boundary; our own code is not changed for it, the error tracker groups it as an extension issue |
| Clicking "Add to cart" in the first second on a 2 GB Android | The button is a small client leaf hydrated early; reviews and recommendations below it hydrate later behind `Suspense` |
| Data at 100×: a catalogue page grows from 24 to 2,400 products in one category | The page still renders 24 per page server-side; payload per page unchanged; filters are URL parameters, not a client-side filter over all products |
| Twice / parallel: the same `Suspense` section streams while the user navigates away | The stream is abandoned with the navigation; no state update on an unmounted component; the next page starts its own stream |
| `Math.random()` used for a placeholder skeleton width | Server and client widths differ → mismatch; fixed widths or `useId`-based values |
| Arabic digits setting differs between server default and user preference | The preference is read from the session on the server and applied there; the client receives the formatted text |

## Example — Standard, Next.js App Router

```tsx
export default async function OrdersPage({ searchParams }: { searchParams: Promise<{ Cursor?: string }> }) {
  const { Cursor } = await searchParams
  const Session = await RequireSession()
  const Page = await ListOrders(Session.TenantId, ParseCursor(Cursor), 50)
  const DateText = new Intl.DateTimeFormat("ar-EG", { timeZone: Session.TenantTimeZone, dateStyle: "medium", timeStyle: "short" })
  const Rows = Page.Items.map((O) => ({
    Id: O.Id,
    Number: O.Number,
    StatusLabel: StatusLabels[O.Status],
    TotalText: FormatMoney(O.TotalMinor, O.Currency, "ar-EG"),
    CreatedText: DateText.format(O.CreatedAt),
  }))
  return (
    <>
      <OrdersTable Rows={Rows} NextCursor={Page.NextCursor} />
      <Suspense fallback={<ChartSkeleton Height={240} />}>
        <OrdersByDayChart TenantId={Session.TenantId} />
      </Suspense>
    </>
  )
}

function OrdersTable({ Rows, NextCursor }: { Rows: TOrderRowDto[]; NextCursor: string | null }) {
  return (
    <table>
      <tbody>
        {Rows.map((R) => (
          <tr key={R.Id}><td>{R.Number}</td><td>{R.StatusLabel}</td><td>{R.TotalText}</td><td>{R.CreatedText}</td><td><RowActions OrderId={R.Id} /></td></tr>
        ))}
      </tbody>
    </table>
  )
}
```

`OrdersTable` is a Server Component; only `RowActions` (a small menu) is `"use client"`, so hydration work is one small component per row, not the table. `OrdersByDayChart` is a Server Component that queries with the tenant filter and renders a dynamic client chart inside; it streams after the table. `ListOrders` caps the page size and filters by tenant. `FormatMoney` is the cached display formatter of `frontend/rtl-i18n.md` (not `MinorToDecimalString`, which is for providers and files).

Other stacks: Remix and React Router use the same leaf rule with `<Await>`; Astro islands with `client:visible`; Nuxt `<LazyX hydrate-on-visible>` on recent versions.

## Verify

- [ ] `[M]` Hard refresh of each main route in development: no "Hydration" warning in the console.
- [ ] `[M]` `grep -rln '"use client"' app/ | grep -E "(page|layout)\.tsx"` returns nothing.
- [ ] `[S]` RSC payload of the orders and product pages under 100 KB (recorded in the PR).
- [ ] `[S]` Page HTML contains no `PasswordHash`, no token, no other tenant's id (Playwright check with two tenants).
- [ ] `[A]` CI stores HTML and payload size per route and fails at +20%.

## Pitfalls

- **`"use client"` on the table to add one dropdown** → the whole table hydrates and ships → client leaf for the dropdown.
- **Formatting dates in a client component during render** → server/client mismatch and a client re-render → format on the server.
- **`suppressHydrationWarning` on a wrapper** → hides mismatches that re-render whole sections → fix the cause.
- **Passing `select()` results straight to the client** → secrets and bulk in the payload → DTOs.

## Related

`frontend/server-actions-rsc.md` · `frontend/client-state.md` · `frontend/web-performance.md` · `quality/performance/frontend-bundle-size.md` · `quality/performance/core-web-vitals-inp.md` · `backend/data/time-zones.md` · `frontend/rtl-i18n.md`
