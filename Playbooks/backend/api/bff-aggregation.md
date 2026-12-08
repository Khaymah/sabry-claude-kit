# Screen endpoints that aggregate (BFF)

- **Situation:** "the home screen makes 12 requests", a mobile dashboard over 3G, one endpoint that returns everything a screen needs, a backend-for-frontend, a screen that mixes our data with a courier or weather API, "one slow widget blocks the whole page".
- **Skip when:** one resource with its related records (`backend/api/related-resources.md`); KPI numbers and their caching (`backend/reporting/dashboards-kpis.md`); the client is GraphQL (`backend/api/graphql-api.md`). Three or fewer parallel requests over HTTP/2 rarely need a screen endpoint.
- **Decision:** a screen endpoint (`GET /screens/home`) lives in the API's own codebase and composes the same service functions the resource endpoints use (never HTTP calls to ourselves); its parts are declared with a permission, a timeout and whether they are required, run at most 3 at a time, and an optional part that fails or times out becomes `null` with an entry in `Errors` while the response stays `200`; a required part failing fails the request. Parts the user may not see are not computed. Names, limits and codes are defaults when the project has none; per-part authorization, the tenant filter and bounded fan-out are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One busy screen: in-process parts, permissions, bounded lists, partial failure |
| Standard | Mobile in production or third-party parts: per-part timeouts and caches, bounded parallelism, `ETag`, app-version shapes |
| Advanced | A separate frontend team owns the screens: a separate BFF service that calls the API with the user's credentials |

## Rules

### Minimum — always, never cut

- Parts call service functions in-process; `fetch("http://localhost/api/…")` doubles auth, pools and latency.
- Every part goes through the same tenant, scope and permission rules as its own endpoint; a screen endpoint never adds a shortcut query that skips them.
- A part whose permission the user lacks is not run and not present; the client already knows the user's permissions and hides that tile.
- Every list inside a screen is capped (default 5–10 items) with a link to the paginated endpoint; no part returns an unbounded collection.
- Counts for several statuses come from one grouped query (`GROUP BY "Status"`), never one `COUNT` per status.
- Required parts (the user's profile, the current branch) fail the request with their normal error; optional parts become `null` with `Errors: [{ Part, Code }]` and a logged cause.

### Standard — adds

- Each part has a timeout: database parts run with `SET LOCAL statement_timeout` in their own short transaction (default 1 s), outbound parts pass an `AbortSignal.timeout` (default 2 s) and follow `backend/reliability/outbound-calls.md`; the whole screen has a 3 s budget.
- At most 3 parts run at once per request, so 100 screens opening together cannot take the whole connection pool (`quality/performance/connection-pooling.md`).
- Caching is per part and per the key that decides its content (tenant, user, branch, locale), never one cache entry for the whole screen, because parts differ by permission (`backend/reliability/caching.md`); hot parts use single-flight (`quality/performance/cache-stampede.md`).
- The screen response has an `ETag` over its body; an unchanged screen answers `304` (`backend/api/conditional-requests.md`).
- Screen endpoints are internal and shaped for an app version: mobile sends `X-App-Version` and the mapper returns the shape that version expects (`backend/api/versioning.md`).

### Advanced — adds

- A separate BFF service only when a separate team deploys the frontend on its own schedule; it calls the API with the user's own session or token (never a service key with wider rights) and holds no database credentials.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Courier API down while the home screen loads | `200`; `Shipments: null`, `Errors: [{ Part: "Shipments", Code: "UPSTREAM_UNAVAILABLE" }]`; other parts shown |
| Sales part exceeds its 1 s statement timeout | Query cancelled; `Sales: null` with `PART_TIMEOUT`; the rest returned within the budget |
| User without `Reports.View` | The sales part is not computed and not in the response |
| The profile part (required) fails on a database error | `500` with the request id, like any endpoint |
| Session expired | `401` before any part runs |
| Attacker: `GET /screens/home?BranchId=<another tenant's branch>` | `404 BRANCH_NOT_FOUND` before any part runs; parts never see the foreign id |
| Old app version 3.1 expects `Orders` as an array, 3.4 expects `{ Items, More }` | Each version gets its shape from the mapper; parts are shared |
| Counts and the recent-orders list disagree by one order created mid-request | Accepted (separate snapshots); a screen that must match exactly runs its parts in one `REPEATABLE READ READ ONLY` transaction, sequentially |
| Data at 100×: 2,000 home-screen requests/s at 9 a.m. | Per-part caches (30–60 s) absorb most reads; uncached parts are indexed by `("TenantId", …)`; at most 3 connections per request; p95 under 300 ms |
| Twice / parallel: the app opens the home screen twice on focus | Two identical reads; cached parts are computed once through single-flight; nothing is written |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TCtx = { User: TUser; Signal: AbortSignal }
type TPart = { Required: boolean; Permission?: string; TimeoutMs: number; Load: (Ctx: TCtx) => Promise<unknown> }

const HomeParts: Record<string, TPart> = {
  Profile: { Required: true, TimeoutMs: 1000, Load: ({ User }) => ProfileService.Summary(User.TenantId, User.Id) },
  OrderCounts: { Required: false, Permission: "Orders.View", TimeoutMs: 1000, Load: ({ User }) => WithTimeout(1000, (Tx) => OrdersService.CountsByStatus(Tx, User.TenantId)) },
  RecentOrders: { Required: false, Permission: "Orders.View", TimeoutMs: 1000, Load: ({ User }) => WithTimeout(1000, (Tx) => OrdersService.Recent(Tx, User.TenantId, 5)) },
  Shipments: { Required: false, Permission: "Shipments.View", TimeoutMs: 2000, Load: ({ User, Signal }) => CourierService.Recent(User.TenantId, 5, Signal) },
}

export const WithTimeout = <T>(Ms: number, Work: (Tx: TTx) => Promise<T>) =>
  db.transaction(async (Tx) => {
    await Tx.execute(sql.raw(`SET LOCAL statement_timeout = ${Math.trunc(Ms)}`))
    return Work(Tx)
  })

function RunPart(P: TPart, User: TUser) {
  const Signal = AbortSignal.timeout(P.TimeoutMs)
  const Expired = new Promise<never>((_, Reject) => Signal.addEventListener("abort", () => Reject(new AppError("PART_TIMEOUT", 504)), { once: true }))
  return Promise.race([P.Load({ User, Signal }), Expired])
}

export async function HomeScreen(User: TUser, Log: AppEnv["Variables"]["Log"]) {
  const Names = Object.keys(HomeParts).filter((N) => !HomeParts[N].Permission || User.Permissions.has(HomeParts[N].Permission!))
  const Data: Record<string, unknown> = {}
  const Errors: { Part: string; Code: string }[] = []
  await RunLimited(Names, 3, async (N) => {
    try {
      Data[N] = await RunPart(HomeParts[N], User)
    } catch (E) {
      if (HomeParts[N].Required) throw E
      const Code = E instanceof AppError ? E.Code : PgCode(E) === "57014" ? "PART_TIMEOUT" : "PART_FAILED"
      Data[N] = null
      Errors.push({ Part: N, Code })
      Log.warn({ Part: N, Code, DbCode: PgCode(E) }, "screen part failed")
    }
  })
  return { Data, Errors }
}
```

`RunLimited` and `PgCode` (reads `cause.code` first, since Drizzle 0.44+ wraps driver errors) are from `backend/api/search-endpoints.md`. The log carries codes only: a Drizzle error's message holds the SQL and every bound value. `Math.trunc` keeps `sql.raw` to a number we control (`SET` takes no parameters). A database statement cancelled by its timeout (`57014`) becomes `PART_TIMEOUT`, like the outer timer; `CourierService` maps provider failures to `UPSTREAM_UNAVAILABLE` and honours `Signal`. The route returns `c.json({ Success: true, Data: Shape(AppVersion, Data), Errors })`.

Other stacks: the same part table in NestJS or Laravel; a GraphQL gateway gives the same composition with field-level errors.

## Verify

- [ ] `[M]` With the courier stub failing, the home screen returns 200 with `Shipments: null` and one error entry.
- [ ] `[M]` A user without `Orders.View` triggers no order query (query log).
- [ ] `[S]` A part forced to sleep 5 s returns `PART_TIMEOUT` and the response arrives within the 3 s budget.
- [ ] `[S]` Under 100 concurrent screen requests no request holds more than 3 pool connections at once; the rest wait for the pool instead of exhausting it.

## Pitfalls

- **Screen endpoint calling our own REST routes over HTTP** → double auth, double latency, pool starvation → call services in-process.
- **One cache entry for the whole screen** → a manager's numbers served to a cashier → cache per part and per deciding key.
- **`Promise.all` that rejects on any part** → the courier outage blanks the home screen → optional parts degrade to `null`.

## Related

`backend/api/related-resources.md` · `backend/reporting/dashboards-kpis.md` · `backend/reliability/outbound-calls.md` · `quality/performance/round-trips.md` · `quality/reliability/timeouts-retries.md` · `backend/api/versioning.md`
