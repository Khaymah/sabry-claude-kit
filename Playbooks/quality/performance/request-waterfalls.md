# Request waterfalls

- **Situation:** the page loads in steps (header, then the list, then the totals), the Network panel shows requests starting one after another, a server component that awaits three queries in a row, an endpoint that calls the database and two providers sequentially, "each query is fast but the page takes 2 seconds", a dashboard with many widgets.
- **Skip when:** many items of the same kind (one query per row, bulk writes): `quality/performance/round-trips.md` and `quality/performance/n-plus-one-orm.md`; a single slow query: `quality/performance/slow-query-triage.md`. The client-side baseline ("no `useEffect` fetch chains") is in `frontend/web-performance.md`; this file is how to remove waterfalls across the browser, the server render and the API.
- **Decision:** work that does not depend on each other starts at the same time: the route (or handler) resolves the session and permission first, then starts every independent read together and awaits them together, with at most 4 concurrent database queries per request and never inside one transaction; dependent chains are collapsed into one query (join, `IN`) or one endpoint per screen. The concurrency cap is a default when the project has none; the permission check before any data leaves, and the tenant filter on every parallel query, are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any screen: no sequential awaits of independent reads, no client fetch chains |
| Standard | Dashboards and detail pages with several sources: `Suspense` streaming, per-request dedupe, partial failure handled, traces checked |
| Advanced | Many services or providers per request: deadlines shared across parallel calls, prefetch of the next screen, per-route critical-path budget |

## Rules

### Minimum — always, never cut

- Resolve the session, tenant and permission first; only then start data reads. A read that started before the permission check is never returned to a caller who fails it, and no write ever runs in parallel with the check.
- Independent reads are started together and awaited with `Promise.all` (required data) or `Promise.allSettled` (optional widgets); never `await A; await B;` when B does not use A.
- Every parallel query carries the tenant filter; parallelism never changes the query, only when it starts.
- A child that needs its parent's data gets it as a prop or a promise; a component never fetches the same data its parent already loaded.
- On the client, the screen's data comes from the server render or one endpoint per screen; no component fetches in `useEffect` after another component's fetch finished.
- At most 4 concurrent database queries per request by default, so one page cannot take a quarter of the pool (`quality/performance/connection-pooling.md`); larger fan-outs use a limiter.

### Standard — adds

- Statements inside one transaction run on one connection, one at a time (measured: 4 × 50 ms queries take 200 ms in a transaction with `Promise.all`, 50 ms on the pool); `Promise.all` inside `db.transaction` gains nothing but the network round trip. Keep reads that need no transaction outside it, and keep transactions short.
- Slow, non-critical sections are separate async Server Components inside `<Suspense>`: the critical content streams first and the slow part does not hold it back.
- Shared per-request loaders are wrapped in React `cache()` (or a per-request DataLoader on the API), so two components asking for the current user or tenant settings cause one query.
- Outbound provider calls that do not depend on each other run in parallel, each with its own timeout (`quality/reliability/timeouts-retries.md`); if a required one fails, the others are aborted with a shared `AbortController`.
- Traces of the slowest routes are checked for staircase spans (`quality/observability/tracing.md`): any two sequential spans with no data dependency are a defect.
- Client navigations prefetch the next screen's data on intent (hover, focus, visible link) with the same query keys the screen uses.

### Advanced — adds

- A per-request deadline is split across parallel calls: each gets the remaining budget, not a fixed timeout (`quality/performance/api-latency-budgets.md`).
- `103 Early Hints` or `preconnect` for a separate API or asset origin used on the first paint.
- Screens that still need 3+ dependent round trips get a dedicated backend-for-frontend endpoint that does the joins server-side.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Order page awaits order (40 ms), then customer (30 ms), then payments (35 ms), then shipments (45 ms) | Order first (needed for the customer id), then customer, payments and shipments together: about 85 ms instead of 150 ms, or one query with joins |
| Optional "recommended products" provider times out | `Promise.allSettled`: the page renders without the section and logs the timeout; the order data is not delayed beyond the section's own timeout |
| Required provider call fails while two others are in flight | Shared `AbortController` aborts the others; the request fails once with the project's error, no orphan calls continue |
| Attacker requests `/orders/<other tenant's id>` | Permission and tenant resolved first; every parallel read filters by the session's tenant; response `404`, and no parallel read returned another tenant's row to any code path |
| `Promise.all` of 6 reads inside `db.transaction` | No speed-up: the server runs them one after another on the transaction's connection; reads that need no snapshot move outside the transaction, the rest stay sequential on purpose |
| Two components both call `GetTenantSettings()` during one render | `cache()` dedupes: one query per request, never shared across requests or tenants |
| Data at 100×: dashboard grows from 4 to 40 widgets | Not 40 parallel queries: grouped into a few aggregate queries or a materialized summary (`quality/performance/materialized-views.md`), fan-out capped at 4, below-the-fold widgets in `Suspense` |
| Twice / parallel: user opens the same detail page in two tabs | Two independent requests, each with its own parallel reads; no shared mutable per-request cache between them |
| Child component fetches its own data after the parent awaited something unrelated | The parent starts the child's promise early (`const P = LoadX()`) and passes it down, or both are siblings under `Suspense` |
| Client screen: list loads, then a second request for "counts" starts after it | Counts come in the same endpoint response or a parallel query keyed separately; the Network panel shows both starting together |

## Example — Standard, Next.js + Drizzle

```tsx
export const GetTenantSettings = cache(async (TenantId: string) =>
  db.select({ Currency: TenantSettings.Currency, TimeZone: TenantSettings.TimeZone }).from(TenantSettings).where(eq(TenantSettings.TenantId, TenantId)).then((R) => R[0]))

export default async function OrderPage({ params }: { params: Promise<{ Id: string }> }) {
  const { Id } = await params
  const Session = await RequirePermission("Orders.View")
  const OrderId = ParseUuidOr404(Id)
  const Order = await GetOrderHeader(Session.TenantId, OrderId)
  if (!Order) notFound()
  const [Customer, Payments, Shipments, Settings] = await Promise.all([
    GetCustomerSummary(Session.TenantId, Order.CustomerId),
    ListPayments(Session.TenantId, Order.Id),
    ListShipments(Session.TenantId, Order.Id),
    GetTenantSettings(Session.TenantId),
  ])
  return (
    <>
      <OrderHeader Order={Order} Customer={Customer} Settings={Settings} />
      <PaymentsList Rows={Payments} />
      <ShipmentsList Rows={Shipments} />
      <Suspense fallback={<SectionSkeleton />}>
        <Recommendations TenantId={Session.TenantId} OrderId={Order.Id} />
      </Suspense>
    </>
  )
}
```

```ts
export async function GetShippingQuotes(TenantId: string, Parcel: TParcel) {
  const Controller = new AbortController()
  const Calls = Carriers.map((C) => C.Quote(TenantId, Parcel, AbortSignal.any([Controller.signal, AbortSignal.timeout(3_000)])))
  const Results = await Promise.allSettled(Calls)
  Controller.abort()
  return Results.flatMap((R, I) => (R.status === "fulfilled" ? [{ Carrier: Carriers[I].Name, ...R.value }] : []))
}
```

Four reads after one dependency; each takes `TenantId` from the session. `Recommendations` streams after the main content. The carrier quotes are all optional, so `allSettled`; each call has a 3 s timeout and the shared controller cancels stragglers. `Carriers` is a short fixed list, so the fan-out is bounded; with a longer list use a limiter (`quality/performance/round-trips.md`).

Other stacks: React Router loaders return promises with `defer`/`Await`; Laravel uses `Http::pool` for parallel calls; Go uses `errgroup` with a context.

## Verify

- [ ] `[M]` Network panel on the main screens: no request starts only after another one of the same screen finished, unless it needs its result.
- [ ] `[M]` `grep -nE "^\s*const \w+ = await " app/**/page.tsx`: consecutive awaits are each justified by a data dependency.
- [ ] `[S]` Trace of the order page shows the four reads overlapping.
- [ ] `[S]` Optional section failing (mock timeout) still renders the page within its budget.
- [ ] `[A]` Parallel calls share the request deadline; none outlives the response.

## Pitfalls

- **`Promise.all` over 30 queries per request** → pool exhausted under load → group queries, cap at 4.
- **Parallel reads inside a transaction** → still serial, longer lock time → move them out.
- **Starting reads before the permission check and returning them on failure paths** → data leak → check first.
- **Each widget a client component with its own fetch** → staircase after hydration → server render or one screen endpoint.

## Related

`frontend/web-performance.md` · `frontend/data-fetching.md` · `frontend/server-actions-rsc.md` · `quality/performance/round-trips.md` · `quality/performance/connection-pooling.md` · `quality/reliability/timeouts-retries.md` · `quality/observability/tracing.md`
