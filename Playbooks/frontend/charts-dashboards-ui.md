# Charts and dashboard screens

- **Situation:** the browser side of a dashboard: KPI tiles, line and bar charts of sales per day, top products, date range picker, "vs last week", Arabic dashboards, "the chart is slow", "the chart is wrong at the end of the month", "the dashboard page is heavy".
- **Skip when:** the numbers themselves are wrong or slow on the server (`backend/reporting/dashboards-kpis.md`), or the dashboard is an embedded BI tool (Metabase, Looker Studio) with its own rendering.
- **Decision:** the server returns ready series (bucketed by day or hour in the tenant's zone, gaps filled, at most 500 points per series, amounts as integer minor units with `AsOf`); the browser only formats and draws them with one chart library loaded lazily on the client. Each tile is its own query with its own four states. The project's chart library, colour tokens and RTL convention win over the defaults below; tenant scope on every tile and no client-side aggregation of raw rows stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few tiles and one chart, formatted numbers, independent tile states |
| Standard | Date ranges and comparisons, Arabic and English, accessible charts, lazy-loaded library |
| Advanced | Many charts per page, drill-down, live updates, export of a chart's data |

## Rules

### Minimum — always, never cut

- Never download raw orders to sum them in the browser. The tile endpoint aggregates on the server under the tenant and scope filter (`backend/reporting/dashboards-kpis.md`).
- Amounts arrive as integer minor units (or the project's existing wire type) and are formatted once with a cached `Intl.NumberFormat("ar-EG" | "en-US", { style: "currency", currency })`; never `toFixed` on floats (`backend/data/money.md`, `rtl-i18n.md`).
- Missing data and zero are different: the server sends `0` for a day with no sales and `null` for a day not computed yet; the chart draws a gap for `null`, never a drop to zero.
- Each tile shows its `AsOf` time and has its own Loading, Error with Retry and Empty state; one failing tile never blanks the page (`four-states.md`).
- Colour is never the only signal: up/down uses an arrow and a sign as well as green/red; series have labels or a legend; contrast meets WCAG AA in both themes.

### Standard — adds

- Date ranges are local dates in `Africa/Cairo` (or the tenant's zone) sent as `From=2026-03-01&To=2026-03-31` (inclusive local days); the server converts to instants. Never send `new Date().toISOString()` midnight from the browser's zone.
- Buckets: hourly up to 2 days, daily up to 92 days, weekly beyond; the server picks or validates them and caps the range at the dashboard limit (default 366 days back, `backend/reporting/dashboards-kpis.md`), else `400 VALIDATION_FAILED` with `Details` on `From`/`To`; longer history is a report or the monthly rollup, not a tile.
- "vs previous period" compares the same length and the same elapsed part of today; the server returns both series so the client never shifts dates itself.
- Load the chart library with `next/dynamic(() => import(…), { ssr: false, loading: () => <ChartSkeleton /> })` and reserve the chart's height so the page does not shift.
- RTL: the value axis sits on the right, the time axis runs right to left (mirrored), legends and tooltips use logical alignment; the owner's stated convention wins. Numbers and dates inside tooltips use the active locale's digits.
- Every chart has a text alternative: a summary sentence ("Sales rose 12% vs last week") and a "View as table" toggle with the same data.
- Tooltips work with keyboard focus and touch, not only hover.
- KPI tiles show the formatted value, the comparison with sign and arrow, and a period label; large numbers use compact notation (`١٫٢ مليون`) with the exact value in the tooltip.

### Advanced — adds

- Drill-down navigates to a filtered report URL (`tables-large-data.md`), never a second client-side aggregation.
- Live tiles refresh by SSE invalidation (`realtime-ui.md`), coalesced; charts animate only on first draw (`prefers-reduced-motion` turns it off).
- Chart data export calls the same endpoint with `Format=csv`, permission-checked like the tile.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker changes `BranchId` in the tile request to a branch outside their scope or tenant | Branch scope comes from the session (`backend/auth/scoped-access.md`); a branch outside it gets `404` like an unknown branch; the tile shows "not available", no numbers leak |
| Range `From=2020-01-01&To=2030-12-31` or `To` before `From` | `400 VALIDATION_FAILED` with `Details` on `From`/`To` (more than 366 days back, in the future, or reversed); the picker blocks it before sending |
| Day with no sales vs a day not yet computed by the summary job | `0` draws on the axis; `null` draws a gap with "data pending" in the tooltip |
| Order at 23:30 Cairo on the 31st, viewer's laptop set to UTC | Counted on the 31st: buckets are computed on the server in the tenant zone, labels come from the server's local dates |
| DST change in Cairo (late April, late October) | Hourly chart shows 23 or 25 hourly buckets that day; no duplicated or missing day in daily charts |
| Product name with `<script>` in a top-products bar label | Rendered as text by the chart's SVG text node; a custom tooltip is a React component, never an HTML string (`security/xss-user-content.md`) |
| Total reaches 2^53 piasters on a multi-year chart | Values arrive as strings or `bigint`-safe numbers per the project's wire type; converted to major units for the axis only, never summed in JS floats |
| Data at 100×: a full year requested with hourly buckets (8,784 points) | Server switches to weekly buckets (53 points) and never returns more than 500 points per series; tiles read the daily summary table and a 60 s tile cache; the chart draws in under 100 ms |
| Twice / parallel: user changes the range three times quickly | Range is in the query key; earlier requests are cancelled; only the last range renders |
| Twelve tiles on one page | Twelve independent queries; above-the-fold tiles (about 4–6) load first, the rest when scrolled near (`IntersectionObserver` sets `enabled`); one slow tile never delays another |

## Example — Standard, Next.js + TanStack Query + Recharts

```tsx
const SalesChart = dynamic(() => import("./SalesChartInner"), { ssr: false, loading: () => <ChartSkeleton Height={280} /> })

const Formatters = new Map<string, Intl.NumberFormat>()
export function Money(Minor: string | number, Currency: string, Locale: string) {
  const Key = `${Locale}:${Currency}`
  if (!Formatters.has(Key)) Formatters.set(Key, new Intl.NumberFormat(Locale, { style: "currency", currency: Currency, maximumFractionDigits: 2 }))
  return Formatters.get(Key)!.format(Number(Minor) / 100)
}

export function SalesTile({ Range }: { Range: { From: string; To: string } }) {
  const Scope = useScope()
  const { locale } = useLocale()
  const Query = useQuery({
    queryKey: [...DashboardKeys.All(Scope), "Sales", Range],
    queryFn: ({ signal }) => GetJson<SalesSeries>(`/api/dashboard/sales?${new URLSearchParams(Range)}`, signal),
    staleTime: 60_000,
  })
  if (Query.isPending) return <ChartSkeleton Height={280} />
  if (Query.isError) return <TileError OnRetry={() => Query.refetch()} />
  const S = Query.data
  return (
    <section aria-labelledby="SalesTitle">
      <h2 id="SalesTitle">{T("Sales")}</h2>
      <p>{Money(S.TotalMinor, S.Currency, locale)} <Delta Value={S.ChangeBps} /></p>
      <p className="sr-only">{T("SalesSummary", { Change: S.ChangeBps / 100 })}</p>
      <SalesChart Points={S.Points} Currency={S.Currency} Rtl={locale.startsWith("ar")} />
      <small>{T("AsOf", { Time: new Intl.DateTimeFormat(locale, { timeStyle: "short", timeZone: S.TimeZone }).format(new Date(S.AsOf)) })}</small>
      <ViewAsTable Points={S.Points} />
    </section>
  )
}
```

`SalesChartInner` passes `reversed={Rtl}` to `XAxis`, `orientation={Rtl ? "right" : "left"}` to `YAxis`, `connectNulls={false}` to the line, and formats ticks with `Money`. `Number(Minor) / 100` is display-only and safe while one value is under 2^53; the exponent comes from the currency table for non-2-decimal currencies. `S.TimeZone` is the tenant's zone sent by the server (`Africa/Cairo` by default). Other stacks: ECharts and Chart.js have the same `inverse` axis and lazy-load rules.

## Verify

- [ ] `[M]` Network tab: no endpoint returns raw order rows to the dashboard.
- [ ] `[M]` Fail one tile's endpoint: the other tiles render; the failed one shows Retry.
- [ ] `[S]` Set the laptop to UTC, view yesterday's chart: the totals match the Cairo-day report.
- [ ] `[S]` Switch to Arabic: axis on the right, time mirrored, Arabic digits in tooltips.
- [ ] `[S]` Bundle analyser: the chart library is not in the first-load JS of the route.
- [ ] `[S]` Screen reader reads the summary sentence; "View as table" shows the same numbers.
- [ ] `[A]` Drill-down from a bar opens the report with the same filters and the same total.

## Pitfalls

- **Summing raw rows in the browser** → slow and wrong across scopes → server aggregates.
- **Null drawn as zero** → fake drops at the end of the chart → gaps for missing data.
- **Date range built from the browser's midnight** → off-by-one day for users abroad → local dates, server converts.
- **Chart library in the main bundle** → slow first load on every page → dynamic import.
- **`new Intl.NumberFormat` per tick** → janky charts → cached formatter.

## Related

`backend/reporting/dashboards-kpis.md` · `backend/reporting/report-definitions.md` · `backend/data/time-zones.md` · `frontend/four-states.md` · `frontend/rtl-i18n.md` · `frontend/accessibility.md` · `frontend/web-performance.md`
