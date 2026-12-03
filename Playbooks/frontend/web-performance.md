# Web app performance

- **Situation:** the logged-in app feels slow: heavy first load, typing or clicking lags (INP), big JavaScript bundle, slow route changes, a dashboard that freezes on cheap Android phones, "the site is heavy on mobile data", "after deploy users get a blank page".
- **Skip when:** the problem is a public page's ranking and Core Web Vitals targets for SEO (`seo-technical.md` holds those targets and image rules), budgets and bundle tooling alone (`quality/performance/frontend-bundle-size.md` owns the numbers; this file uses them), or the server response itself is slow (`quality/performance/round-trips.md`).
- **Decision:** measure first with real-user Core Web Vitals from the field (`useReportWebVitals`, sampled) and a bundle budget in CI, then fix in this order: server-render and stream instead of client fetch waterfalls, keep heavy libraries out of the first load with dynamic imports or server components, keep the main thread free during input (`useTransition`, virtualisation, no work per keystroke), and only then memoise. The project's budgets, monitoring tool and framework version win over the defaults below; no personal data or tokens in performance beacons stays absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any production app: bundle analysed once, obvious heavy imports removed |
| Standard | Real-user vitals collected, budgets in CI, INP fixed on the main screens |
| Advanced | Low-end device targets, many routes and teams, per-route budgets with alerts |

## Rules

### Minimum — always, never cut

- Target on a mid-range Android over 4G: first-load JS per route within the budgets of `quality/performance/frontend-bundle-size.md` (defaults 170 KB gzipped for public pages, 300 KB for logged-in dashboards), INP under 200 ms, LCP under 2.5 s.
- Heavy client libraries (charts, rich text editors, maps, PDF viewers, date pickers with locales, spreadsheets) load with `next/dynamic` or `import()` where they are used, never in the root layout.
- Keep data loading on the server for the first render (`server-actions-rsc.md`); a client component that fetches in `useEffect` after mount, then its child fetches again, is a waterfall. Fetch in parallel with `Promise.all` or one endpoint per screen.
- Import per function (`date-fns/format`, `lodash-es/debounce`) or use the platform (`Intl`, `structuredClone`, `Array.prototype` methods); never import a whole utility or icon library into a client component. `moment` is not added to new code.
- Lists that can pass about 100 rows are paginated or virtualised (`tables-large-data.md`, `infinite-lists.md`).
- Arabic web fonts through `next/font` with the `arabic` subset, two weights at most, `display: swap`; self-hosted, never a blocking third-party CSS link.

### Standard — adds

- Collect web vitals with `useReportWebVitals` sending `navigator.sendBeacon` to our endpoint, sampled (default 10%), tagged with route pattern (`/orders/[Id]`, never the real URL with ids or query strings), device class and release.
- Bundle budget in CI (`size-limit`, analyzer report on dependency PRs) as set in `quality/performance/frontend-bundle-size.md`: a pull request that pushes a route's first-load JS past its budget fails until the import moves behind `dynamic` or the owner approves a new budget.
- Expensive state updates triggered by input (filtering a big list, recalculating a chart) run inside `startTransition` or read a `useDeferredValue`; the input stays responsive.
- Break long tasks over 50 ms: chunk loops over thousands of items with `scheduler.yield()` where available or `setTimeout(0)` batches; move parsing of large files (CSV, Excel) to a Web Worker.
- Third-party scripts (analytics, chat widgets, pixels) load with `next/script` `strategy="lazyOnload"` or after consent; each one has an owner and a measured cost.
- Prefetch likely next routes with `<Link>` (default in the App Router) but not hundreds of links in a table: `prefetch={false}` for rows.
- `optimizePackageImports` for icon and UI libraries the project uses.
- Version skew after deploy: on `ChunkLoadError` or a failed dynamic import, reload the page once (guard with a `sessionStorage` flag) instead of showing a blank screen.

### Advanced — adds

- Per-route alerts on the field p75 of INP and LCP per release; a regression of 20% blocks the next release (`quality/performance/frontend-bundle-size.md`).
- React Compiler or targeted `memo` only after a profiler trace shows the re-render cost; never blanket `useMemo`.
- Service worker caching of static assets only (`offline-pwa-web.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker floods the vitals endpoint with fake beacons or 1 MB payloads | Endpoint accepts `text/plain` up to 4 KB, validates the schema (metric name enum, numeric value bounds), rate-limits per IP, and never stores raw URLs or user agents with ids |
| Vitals beacon includes `?Token=…` or a customer id in the URL | Client reports the route pattern only; the server also strips query strings before storing |
| User on a 2 GB RAM Android types in the order search with 5,000 rows on screen | List is virtualised; filtering runs in a transition; input INP stays under 200 ms |
| A new release removes a chunk an open tab still references | Dynamic import fails, the app reloads once and gets the new build; a second failure shows the error page with Reload |
| Chart library (~100 KB gzipped) imported in a shared layout component | Caught by the CI budget: a public route passes 170 KB (or a dashboard 300 KB), the PR fails until it is a dynamic import |
| Arabic font file of 600 KB with all weights | Subset to Arabic and Latin, two weights, `woff2`; under 100 KB per weight |
| 3 MB CSV import parsed on the main thread | Parsing in a Web Worker with progress; the page stays interactive |
| Data at 100×: dashboard with 20 widgets and 15 third-party tags | Widgets below the fold load on visibility; tags deferred to `lazyOnload` or removed; first-load JS stays under the 300 KB dashboard budget; lists past 100 rows virtualised (about 30 DOM rows) |
| Twice / parallel: user double-clicks a nav link while the route is loading | One navigation; the router dedupes; no second fetch of the same server component payload |
| Old Safari without `scheduler.yield` | Falls back to `setTimeout(0)` batches; feature-detected, never a crash |

## Example — Standard, Next.js

```tsx
"use client"

const VitalsSchema = { Allowed: new Set(["LCP", "INP", "CLS", "TTFB", "FCP"]) }

export function WebVitals({ RoutePattern, Release, InpWithAttribution }: { RoutePattern: string; Release: string; InpWithAttribution: boolean }) {
  useReportWebVitals((Metric) => {
    if (!VitalsSchema.Allowed.has(Metric.name) || (InpWithAttribution && Metric.name === "INP") || Math.random() > 0.1) return
    const Body = JSON.stringify({ Name: Metric.name, Value: Math.round(Metric.value * 1000) / 1000, Rating: Metric.rating, Route: RoutePattern, Release })
    navigator.sendBeacon("/api/vitals", Body)
  })
  return null
}

const OrdersChart = dynamic(() => import("./OrdersChart"), { ssr: false, loading: () => <ChartSkeleton Height={280} /> })

export function OrderFilterList({ Orders }: { Orders: OrderRow[] }) {
  const [Text, SetText] = useState("")
  const Deferred = useDeferredValue(Text)
  const Visible = useMemo(() => {
    const Needle = Deferred.trim().toLowerCase()
    return Needle ? Orders.filter((O) => O.SearchText.includes(Needle)) : Orders
  }, [Orders, Deferred])
  return (
    <>
      <input value={Text} onChange={(E) => SetText(E.target.value)} maxLength={100} />
      <VirtualOrderList Rows={Visible} Stale={Deferred !== Text} />
      <OrdersChart Orders={Visible} />
    </>
  )
}

export function ReloadOnChunkError() {
  useEffect(() => {
    const Handler = (Event: PromiseRejectionEvent | ErrorEvent) => {
      const Message = String("reason" in Event ? Event.reason?.message : Event.message)
      if (!/ChunkLoadError|Loading chunk|dynamically imported module/.test(Message)) return
      if (sessionStorage.getItem("ChunkReloaded")) return
      sessionStorage.setItem("ChunkReloaded", "1")
      location.reload()
    }
    window.addEventListener("unhandledrejection", Handler)
    window.addEventListener("error", Handler)
    return () => { window.removeEventListener("unhandledrejection", Handler); window.removeEventListener("error", Handler) }
  }, [])
  return null
}
```

`InpWithAttribution` is true when `StartInpReporting` of `quality/performance/core-web-vitals-inp.md` runs, so INP is sent once, with its attribution. `RoutePattern` comes from the server layout (the segment pattern, not `usePathname()`), so ids never reach the beacon. `SearchText` is precomputed once per row on the server or when data arrives. The `ChunkReloaded` flag is cleared after a successful load of the new build. Other stacks: Vite apps use `web-vitals` directly and `React.lazy`; the budget and transition rules are the same.

## Verify

- [ ] `[M]` `ANALYZE=true next build`: no chart, editor or map library in a route's first-load JS where it is not shown.
- [ ] `[M]` Chrome Performance panel, 4× CPU throttle: typing in the main search shows no long task over 200 ms.
- [ ] `[S]` `npx size-limit` in CI fails a PR that pushes a route past its budget (170 KB public, 300 KB dashboard by default).
- [ ] `[S]` Vitals rows in storage contain route patterns, no ids, tokens or query strings.
- [ ] `[S]` Deploy while a tab is open, then navigate: one reload, then the new build works.
- [ ] `[A]` Field p75 INP per release is on a dashboard with an alert.

## Pitfalls

- **Memoising everything first** → complexity without gain → measure, then fix the real long task.
- **`useEffect` fetch chains** → waterfalls on every load → server render or one parallel fetch.
- **Whole icon or utility library in a client component** → hundreds of KB → per-import or `optimizePackageImports`.
- **Full URL in analytics beacons** → ids and tokens in a third-party store → route pattern.
- **No chunk-error handling** → blank page after every deploy → reload once.

## Related

`quality/performance/frontend-bundle-size.md` · `frontend/seo-technical.md` · `frontend/server-actions-rsc.md` · `frontend/tables-large-data.md` · `frontend/infinite-lists.md` · `frontend/charts-dashboards-ui.md` · `quality/performance/round-trips.md` · `quality/performance/memory.md`
