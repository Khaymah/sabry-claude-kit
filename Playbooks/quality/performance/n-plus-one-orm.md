# N+1 in ORMs and hidden loops

- **Situation:** Drizzle relational queries (`db.query.X.findMany({ with })`), nested relations in list or detail endpoints, serializers and formatters per row, permission checks per item, Redis lookups per item, audit or event writes per item in a bulk action, GraphQL resolvers.
- **Skip when:** the code path handles exactly one record and calls nothing per child. The general N+1 rule and query-count test live in `quality/performance/query-performance.md`; this file covers where N+1 hides after that rule is followed.
- **Decision:** the number of round trips of a request is fixed by its code path, not by its row count: relations load in one Drizzle relational query (every level with `columns`, and `limit` on every to-many) or one `inArray` query per level, and every helper called per item (permission, formatter, cache, audit) has a batch form that takes the list. The project's data-access layer and query budget win when it has them; a fixed round-trip count per request is absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Every endpoint that returns more than one record |
| Standard | Production; list endpoints, serializers, bulk actions |
| Advanced | GraphQL, deep relation trees, endpoints above ~100 req/s |

## Rules

### Minimum — always, never cut

- Relations come from `with:` (one SQL statement) or one `inArray` query per relation level, grouped with a `Map`. Never a query inside `map`, `for`, a serializer or `Promise.all(Items.map(...))`.
- Every level of `with` lists `columns`; every to-many relation in a list endpoint has `limit` and `orderBy`. A list never embeds an unbounded child array.
- The root `where` carries the tenant filter; a relation to a table that is not reached through a tenant-consistent foreign key carries its own `TenantId` condition.
- Helpers used per item have a batch form (`CanViewMany(User, Orders)`, `FormatMany`, `GetCachedMany`); the single form calls the batch form with one id.
- Settings and reference data used by formatters come from the in-memory snapshot (`quality/performance/round-trips.md`), never a query per row.
- `Limit` is validated at the edge (`1..100`) → `400 VALIDATION_FAILED` otherwise.

### Standard — adds

- Child counts come from one grouped query (`GROUP BY "OrderId"`), never from loading every child and reading `.length`.
- Cache reads for many keys are one `MGET`; audit rows for a bulk action are one multi-row insert; events for a bulk action are one batch event or one outbox insert.
- A development and test guard counts queries per request (`AsyncLocalStorage` + Drizzle `logger`) and warns above a budget (default 20).
- Detail endpoints with nested relations get the same 1-row vs 50-children query-count test as lists.
- Drizzle `with` builds one statement with lateral subqueries; when `EXPLAIN` shows it slower than separate queries (3+ levels, wide fan-out), split into one `inArray` query per level, still a fixed count.

### Advanced — adds

- GraphQL: one DataLoader per request per relation, keyed by tenant and id; never a module-level loader shared across requests or tenants.
- Endpoints above ~100 req/s have a query-count budget in CI (fails when it grows).

## Edge cases

| Case | Expected behaviour |
|---|---|
| List of 50 orders with customer and lines | 2 queries (`with` + grouped counts) for 1 row and for 50 rows; the test compares both counts |
| One order in the list has 5,000 lines | The list returns at most 20 lines per order plus `LinesCount`; all lines only through the detail endpoint, paginated |
| Permission check per row loads the branch each time | Branches for the page loaded once with `inArray`, checked in memory: 50 rows add 1 query, not 50 |
| Serializer formats prices with a currency setting per row | Read from the settings snapshot: 0 queries per row |
| Cart of 100 items reads prices from Redis one by one | One `MGET` of 100 keys: 1 round trip, ~1 ms instead of ~100 ms |
| Bulk archive of 1,000 orders writes an audit row per order | One multi-row insert of 1,000 audit rows inside the same transaction |
| `?Limit=100000` | `400 VALIDATION_FAILED`; nothing is queried |
| Cross-tenant: create an order with tenant B's `CustomerId` from tenant A | Customer loaded with `TenantId` of the session → `404`; a composite FK `(TenantId, CustomerId)` makes a wrong pair impossible to store |
| Empty page (no orders) | 1 query (the list); the count query is skipped; response `[]` |
| Data at 100×: the list endpoint at 200 req/s with 50 rows | 2 queries per request = 400 queries/s; the N+1 version would be 10,200 queries/s and exhaust a pool of 15 |
| Twice / parallel: the same page requested by two users at once | Each request runs its own fixed queries; DataLoader and query counters are per request, nothing leaks between users |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ListOrders(TenantId: string, Limit: number) {
  const Rows = await db.query.Orders.findMany({
    columns: { Id: true, Status: true, TotalMinor: true, CreatedAt: true },
    where: and(eq(Orders.TenantId, TenantId), isNull(Orders.DeletedAt)),
    orderBy: [desc(Orders.CreatedAt), desc(Orders.Id)],
    limit: Limit,
    with: {
      Customer: { columns: { Id: true, Name: true } },
      Lines: { columns: { ProductId: true, Quantity: true }, orderBy: [asc(OrderLines.Id)], limit: 20 },
    },
  })
  if (!Rows.length) return []
  const Counts = await db.select({ OrderId: OrderLines.OrderId, Count: count() })
    .from(OrderLines)
    .where(and(eq(OrderLines.TenantId, TenantId), inArray(OrderLines.OrderId, Rows.map((R) => R.Id))))
    .groupBy(OrderLines.OrderId)
  const ById = new Map(Counts.map((C) => [C.OrderId, C.Count]))
  return Rows.map((R) => ({ ...R, TotalMinor: R.TotalMinor.toString(), LinesCount: ById.get(R.Id) ?? 0 }))
}

export const QueryCounter = new AsyncLocalStorage<{ Count: number }>()

export const db = drizzle(Client, {
  schema,
  logger: { logQuery: () => { const Store = QueryCounter.getStore(); if (Store) Store.Count++ } },
})

export const QueryBudget = (Max: number): MiddlewareHandler => async (c, next) => {
  const Store = { Count: 0 }
  await QueryCounter.run(Store, next)
  if (Store.Count > Max) Logger.warn({ Path: routePath(c, -1), Queries: Store.Count }, "query budget exceeded")
}
```

`QueryBudget(20)` is mounted in development and test (`routePath` from `hono/route`); tests read `Store.Count` directly. Other stacks: Prisma `relationLoadStrategy: "join"` and `_count`; Laravel `with()` + `withCount()` + `Model::preventLazyLoading()`; Rails `includes` + `strict_loading`; GraphQL `dataloader` created in the request context.

## Verify

- [ ] `[M]` Query count of each list endpoint is equal for 1 and 50 rows (counter above), and for 1 and 50 children on detail endpoints.
- [ ] `[M]` `grep -nE "\.map\(async|for .* of .*\) *\{" src/` near `db.` or `Redis.` finds no per-item call on request paths.
- [ ] `[M]` Every to-many `with:` in a list has `limit`.
- [ ] `[S]` The query-budget warning never fires in the e2e suite.
- [ ] `[S]` A bulk action of 1,000 items issues a fixed number of statements (≤ 5) in the query log.
- [ ] `[A]` k6 at 200 req/s on the top list endpoint: `pg_stat_statements` calls per request stay at the budget.

## Pitfalls

- **`CanView(User, Order)` that loads the branch inside** → hidden N+1 in every list → batch permission helper.
- **`with` without `columns`** → wide rows and large JSON per child → list the columns.
- **Module-level DataLoader** → cache shared across requests and tenants → per request.

## Related

`quality/performance/query-performance.md` · `quality/performance/round-trips.md` · `backend/auth/rbac.md` · `backend/data/multi-tenancy.md` · `backend/api/pagination.md`
