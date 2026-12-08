# Counts and totals on big lists

- **Situation:** "Showing 1–20 of 1,234,567", the list got slow because of its total, `SELECT count(*)` on every page view, page numbers on a big table, a "results" badge on search, "how many customers do we have" tiles, `count(*)` taking seconds on a table with an index.
- **Skip when:** the table stays under ~100k rows per tenant and the count's filter is indexed: an exact `count(*)` is fine. A count shown on every row of a parent list (`OrdersCount` per customer): `backend/data/denormalised-counters.md`. Daily KPI tiles: `backend/reporting/dashboards-kpis.md`.
- **Decision:** a list on a growing table never runs an exact, unbounded `count(*)` per request: it answers `HasMore` from `Limit + 1`, and when a number must be shown it is a capped count (`count(*)` over a `LIMIT Cap + 1` subquery, shown as "1,000+") under a short `statement_timeout`; exact totals come from a stored counter or a scheduled snapshot with its `AsOf`; planner estimates (`pg_class.reltuples`) are for operators only, never shown to a tenant. The cap, timeout and field names are defaults when the project has none; the tenant filter on the counted query is absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | `HasMore` from `Limit + 1`; no total on growing lists |
| Standard | Users need a sense of size: capped count on the first page only, timeout falls back to "unknown" |
| Advanced | Exact totals on huge sets: stored counters or snapshots, cached counts per filter, operator estimates |

## Rules

### Minimum — always, never cut

- Postgres has no stored row count: `count(*)` visits every matching row (or index entry), so its cost grows with the data. Never put it on a path that runs per page view without a cap.
- Lists return `HasMore` by fetching `Limit + 1` rows (`backend/api/pagination.md`); keyset lists carry no `Total`.
- The counted query uses the same filter builder as the list, tenant first; a count is never computed in JS from loaded rows.
- `WithCount` and every filter are validated at the edge; a count endpoint accepts no table or column names from the client.

### Standard — adds

- Capped count: `SELECT count(*) FROM (SELECT 1 FROM … WHERE <filter> LIMIT 1001) S`; return `Count: 1000, CountIsCapped: true` past the cap. The UI shows "1,000+".
- Count only the first page (`Cursor` absent) and only when asked (`WithCount=true`); later pages reuse the client's number.
- The count runs under `SET LOCAL statement_timeout = '2s'`; a timeout (`57014`) returns `Count: null`, never fails the list.
- The cap only helps when the filter is served by an index: a rare match on an unindexed column scans the table looking for 1,001 rows. Index the filters the count accepts (`quality/performance/indexing-strategy.md`).
- Page-number UIs (small admin tables) cap the page number from the capped count; a page beyond it is `400 VALIDATION_FAILED`.

### Advanced — adds

- Exact totals that users rely on (invoices this year, active customers) come from a stored counter updated in the write transaction (`backend/data/denormalised-counters.md`) or a nightly snapshot row, returned with `AsOf`.
- Hot filtered counts are cached per tenant and normalised filter for 60 s through `Cached` (`quality/performance/cache-stampede.md`), key `v1:t:<TenantId>:count:<Entity>:<hash(Filter)>`.
- Operator dashboards read `pg_class.reltuples` (updated by `ANALYZE`/autovacuum; `-1` means never analysed) summed over leaf partitions; it covers every tenant, so it never reaches a tenant-facing screen.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Tenant with 3 orders and tenant with 2M orders call the same list with `WithCount=true` | First gets `Count: 3, CountIsCapped: false`; second gets `Count: 1000, CountIsCapped: true` after reading 1,001 index entries |
| `WithCount=false` sent as a string | Parsed by an enum, so `"false"` is false; `z.coerce.boolean()` would turn it into `true` |
| Filter on a column with no index and almost no matches, 10M rows | The capped count would scan; the 2 s timeout cancels it and the list returns with `Count: null`; the filter gets an index or is removed |
| Attacker: a tenant user calls the list with `WithCount=true` 50 times a second | Each call reads at most 1,001 index entries under a 2 s timeout, and the per-tenant rate limit (`backend/reliability/tenant-fairness-noisy-neighbour.md`) answers `429` past its budget |
| Attacker: `?CustomerId=<another tenant's customer>` with a count | The count uses the list's tenant-filtered builder: `Count: 0` with an empty page, or the list's own `404` when it validates filter ids; the same answer as any unknown id, never the other tenant's number |
| An operator estimate (`reltuples`) requested through a tenant API | Not exposed: it is the size of every tenant's data together, a business leak; only the internal ops role reads it |
| Rows inserted between the count and the page | Small drift is accepted and the number is labelled approximate; screens that must match exactly read both in one `REPEATABLE READ` transaction |
| Table never analysed (`reltuples = -1`) or freshly bulk-loaded | The ops estimate shows "unknown" (null), not -1 or 0; `ANALYZE` runs after loads (`backend/data/bulk-upsert-copy.md`) |
| `Page=5000` on an offset admin list whose capped count is 1,000 with `Limit` 20 | `400 VALIDATION_FAILED` (`Page` above 50); the UI offers filters instead of deep pages |
| Data at 100×: 50M orders, one tenant with 5M | The capped count reads 1,001 index entries (measured on PostgreSQL 16: 0.4 ms for a 2M-row tenant, where the exact `count(*)` took 360 ms with every page in memory); an unfiltered list needs its own `(TenantId, CreatedAt, Id)` index or the page itself sorts the whole tenant (measured 290 ms) |
| Twice / parallel: 200 users open the same list at once | 200 capped counts, each bounded by the cap; with the Advanced cache, one count per tenant and filter per 60 s, the rest served from Redis |

## Example — Standard, Bun + Hono + Drizzle

```ts
const CountCap = 1_000

const ListOrdersQuery = z.object({
  Status: z.enum(["Pending", "Paid", "Cancelled"]).optional(),
  Limit: z.coerce.number().int().min(1).max(100).default(20),
  Cursor: z.string().max(200).optional(),
  WithCount: z.enum(["true", "false"]).default("false").transform((V) => V === "true"),
})

export async function CappedCount(Filter: SQL | undefined) {
  try {
    return await db.transaction(async (Tx) => {
      await Tx.execute(sql`SET LOCAL statement_timeout = '2s'`)
      const Capped = Tx.select({ One: sql`1`.as("One") }).from(Orders).where(Filter).limit(CountCap + 1).as("Capped")
      const [Row] = await Tx.select({ N: sql<number>`count(*)::int` }).from(Capped)
      return { Count: Math.min(Row.N, CountCap), CountIsCapped: Row.N > CountCap }
    })
  } catch (Err) {
    if (PgCode(Err) === "57014") return { Count: null, CountIsCapped: false }
    throw Err
  }
}

OrdersRoutes.get("/orders", Auth, zValidator("query", ListOrdersQuery, ValidationHook), async (c) => {
  const Q = c.req.valid("query")
  const After = Q.Cursor ? Decode(Q.Cursor, "-CreatedAt") : null
  const Filter = and(eq(Orders.TenantId, c.get("User").TenantId), Q.Status ? eq(Orders.Status, Q.Status) : undefined)
  const Rows = await db.select(OrderListColumns).from(Orders)
    .where(and(Filter, After ? sql`(${Orders.CreatedAt}, ${Orders.Id}) < (${After[0]}::timestamptz, ${After[1]}::uuid)` : undefined))
    .orderBy(desc(Orders.CreatedAt), desc(Orders.Id))
    .limit(Q.Limit + 1)
  const HasMore = Rows.length > Q.Limit
  const Page = HasMore ? Rows.slice(0, Q.Limit) : Rows
  const Counted = Q.WithCount && !Q.Cursor ? await CappedCount(Filter) : {}
  return c.json({ Data: Page, Meta: { Limit: Q.Limit, HasMore, NextCursor: HasMore ? Encode({ Sort: "-CreatedAt", Values: [Page[Page.length - 1].CreatedAt.toISOString(), Page[Page.length - 1].Id] }) : null, ...Counted } })
})

export async function LeafRowEstimate(Table: "Orders" | "Events" | "AuditLog") {
  const [Row] = await db.execute<{ N: string | null }>(sql`
    SELECT CASE WHEN bool_or(C.reltuples < 0) THEN NULL ELSE sum(C.reltuples)::bigint::text END AS "N"
    FROM pg_class C
    WHERE C.relkind <> 'p' AND (C.oid = to_regclass(${`"${Table}"`})
      OR C.oid IN (SELECT inhrelid FROM pg_inherits WHERE inhparent = to_regclass(${`"${Table}"`})))`)
  return Row.N === null ? null : BigInt(Row.N)
}
```

`Encode` and `Decode` are the cursor helpers of `backend/api/pagination.md` (`CreatedAt` is `timestamptz(3)`); a malformed cursor is `400 INVALID_CURSOR`. `PgCode` is the shared helper of `backend/data/advisory-locks.md` (`cause.errno ?? cause.code ?? code`: Drizzle 0.44+ wraps driver errors, Bun SQL puts the SQLSTATE on `errno`); ran on PostgreSQL 16 + Drizzle 0.45: 1,500+ matches → `Count: 1000, CountIsCapped: true`, a filter forced past the timeout → `Count: null`. The count reuses `Filter` without the cursor, so it counts the whole result, not what is left after the cursor. `LeafRowEstimate` takes only names from a fixed union, passed as a bound parameter, and sums one level of partitions; it lives behind the internal ops role. Indexes: `("TenantId", "Status", "CreatedAt" DESC, "Id" DESC)` serves the page and the capped count when `Status` is given; `("TenantId", "CreatedAt" DESC, "Id" DESC)` serves the list without it.

Other stacks: Prisma `count` has no cap; use `$queryRaw` with the `LIMIT` subquery. Laravel `simplePaginate()` gives "has more" without a count; `paginate()` runs an exact count.

## Verify

- [ ] `[M]` No list endpoint on a growing table runs `count(*)` without a `LIMIT` subquery (`grep -rn "count(" src/` on list routes).
- [ ] `[S]` Test: 1,500 seeded rows → `Count: 1000, CountIsCapped: true`; 3 rows → `Count: 3`.
- [ ] `[S]` Test: a count forced past the timeout (`pg_sleep` in the filter) returns the page with `Count: null`.
- [ ] `[S]` `EXPLAIN (ANALYZE, BUFFERS)` of the capped count on a 5M-row tenant shows an index scan reading about 1,001 rows.
- [ ] `[A]` The stored counter and the reconcile job agree after a concurrent create/delete test.

## Pitfalls

- **`count(*)` next to every paged query** → each page view scans the tenant's whole history → `HasMore`, capped count on page one only.
- **`reltuples` shown to tenants** → a meaningless number that leaks the size of the whole business → ops only.
- **`z.coerce.boolean()` for query flags** → `"false"` becomes `true` and every request counts → enum then transform.
- **Capped count on an unindexed filter** → the `LIMIT` never stops early when matches are rare → index the filter, keep the timeout.

## Related

`backend/api/pagination.md` · `backend/data/denormalised-counters.md` · `quality/performance/query-performance.md` · `quality/performance/indexing-strategy.md` · `quality/performance/cache-stampede.md` · `frontend/tables-large-data.md`
