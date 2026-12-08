# Embedding related resources (includes)

- **Situation:** a response that needs related data (an order with its customer and lines, a task with its assignee), `?Include=Customer,Lines`, "the list endpoint makes 101 queries", "the order response is 4 MB", a nested user object that exposes email or password hash, the mobile app asking to cut round trips.
- **Skip when:** GraphQL with dataloaders already serves these reads (`Stacks/GraphQL.md`).
- **Decision:** a response embeds only fixed, bounded summaries of related records (`Customer: { Id, Name }`) by default; heavier relations come through an allow-listed `Include` parameter, depth 1, each loaded by one batched query per relation (never per row) through the same tenant and permission rule as that relation's own endpoint and shaped by its own response schema; unbounded collections are never embedded in lists and are capped on detail routes, with a paginated sub-resource for the rest. Parameter name and caps are defaults when the project has none; the tenant filter on every included query and the per-relation response schema are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Fixed summaries, batched loads, no N+1 |
| Standard | `Include` allow-list, collection caps, per-relation permissions |
| Advanced | Partner API: sparse fields (`Fields[Orders]=Id,Total`), documented include costs |

## Rules

### Minimum — always, never cut

- No query inside a loop over rows: related rows load with one `inArray` query per relation (or a join in the main query) and are stitched in memory (`quality/performance/round-trips.md`).
- Every embedded object is produced by that relation's response schema or column list (`UserSummary: { Id, Name, AvatarUrl }`); never a spread of the joined row, which brings `Email`, `PasswordHash`, `TenantId`.
- Every included query carries the tenant filter itself, even when the parent was already scoped: a foreign key that points across tenants (bad import, bug) must not pull foreign data.
- Lists never embed collections (order lines in an order list); detail routes cap them.

### Standard — adds

- `Include` is a list param validated against an enum per endpoint (`Customer`, `Lines`, `Payments`), max 5 values, no dots (depth 1). Unknown → `400`.
- An include the caller has no permission for (`Payments` without `Payments.View`) → `403 INCLUDE_FORBIDDEN`; it is never silently dropped, so the client does not mistake "hidden" for "none".
- Embedded collections on detail routes are capped (default 200) and report `LinesCount`; the rest via `/orders/:Id/lines` with pagination.
- A related record that is soft-deleted still appears as its summary with `IsDeleted: true` where history needs it (the customer of an old order); the parent is never `404` because of it.
- Columns selected for an include are only what the summary returns; no `SELECT *` on wide tables.

### Advanced — adds

- Sparse fields per type, allow-listed like includes; the selected columns follow the requested fields.
- When parent and includes must be one consistent snapshot (a statement printout), run them in one `REPEATABLE READ READ ONLY` transaction.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `GET /orders?Limit=100&Include=Customer` | Two queries: orders, then customers `WHERE "Id" IN (…) AND "TenantId" = $t`; never 101 |
| `?Include=Customer.Orders.Lines` | `400 VALIDATION_FAILED`: depth 1 only |
| `?Include=Lines` on the list route | `400`: collections are not includable on lists |
| Order with 12,000 lines, `GET /orders/:Id?Include=Lines` | First 200 lines and `LinesCount: 12000`; the client pages `/orders/:Id/lines` |
| Cashier asks `?Include=Payments` without `Payments.View` | `403 INCLUDE_FORBIDDEN`, nothing loaded |
| Attacker: an order row whose `CustomerId` points to another tenant's customer (corrupt import) | The include query's tenant filter returns nothing; `Customer: null`; the mismatch is logged for repair |
| Assignee embedded from `Users` | Only `{ Id, Name, AvatarUrl }`; email, phone and hashes never appear |
| Customer of an old order soft-deleted | Order returned with `Customer: { Id, Name, IsDeleted: true }` |
| Same customer on 60 of 100 orders | Loaded once (ids deduplicated), referenced 60 times |
| Data at 100×: 100 orders × 3 includes at 300 requests/s | 4 queries per request, each by primary key or `("TenantId", "OrderId")` index with narrow columns; p95 under 50 ms |
| Twice / parallel: a customer renamed between the order query and the include query | The response may mix old and new names (read skew), acceptable for screens; printouts use the snapshot transaction |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const OrderIncludes = z.enum(["Customer", "Lines", "Payments"])
const IncludePermission: Partial<Record<z.infer<typeof OrderIncludes>, string>> = { Payments: "Payments.View" }
const LinesCap = 200

export async function GetOrderWithIncludes(Id: string, Include: z.infer<typeof OrderIncludes>[], Perms: Set<string>) {
  for (const I of Include) {
    const Needed = IncludePermission[I]
    if (Needed && !Perms.has(Needed)) throw new AppError("INCLUDE_FORBIDDEN", 403, { Include: I })
  }
  const [Order] = await db.select(OrderColumns).from(Orders).where(and(ForTenant(Orders), eq(Orders.Id, Id), NotDeleted(Orders)))
  if (!Order) throw new AppError("ORDER_NOT_FOUND", 404)
  const [Customer, Lines, LinesCount, Payments] = await Promise.all([
    Include.includes("Customer")
      ? db.select({ Id: Customers.Id, Name: Customers.Name, IsDeleted: Customers.IsDeleted }).from(Customers)
          .where(and(ForTenant(Customers), eq(Customers.Id, Order.CustomerId))).then((R) => R[0] ?? null)
      : undefined,
    Include.includes("Lines")
      ? db.select(LineSummaryColumns).from(OrderLines).where(and(ForTenant(OrderLines), eq(OrderLines.OrderId, Id))).orderBy(asc(OrderLines.Id)).limit(LinesCap)
      : undefined,
    Include.includes("Lines") ? db.$count(OrderLines, and(ForTenant(OrderLines), eq(OrderLines.OrderId, Id))) : undefined,
    Include.includes("Payments")
      ? db.select(PaymentSummaryColumns).from(Payments).where(and(ForTenant(Payments), eq(Payments.OrderId, Id)))
      : undefined,
  ])
  return { ...Order, Customer, Lines, LinesCount, Payments }
}

export async function AttachCustomers<T extends { CustomerId: string }>(Rows: T[]) {
  const Ids = [...new Set(Rows.map((R) => R.CustomerId))]
  const Found = Ids.length
    ? await db.select({ Id: Customers.Id, Name: Customers.Name }).from(Customers).where(and(ForTenant(Customers), inArray(Customers.Id, Ids)))
    : []
  const ById = new Map(Found.map((C) => [C.Id, C]))
  return Rows.map((R) => ({ ...R, Customer: ById.get(R.CustomerId) ?? null }))
}
```

`Promise.all` runs the include queries on separate pooled connections; on a small pool keep them sequential. `undefined` keys are omitted from the JSON.

Other stacks: Prisma `include` with `select` per relation (it batches); Laravel `with(['customer:id,name'])` plus `->limit()` per relation via a subquery, and `preventLazyLoading()` in development.

## Verify

- [ ] `[M]` A list of 100 orders with `Include=Customer` runs at most 2 queries (query log in a test).
- [ ] `[M]` No embedded user object contains `Email` or `PasswordHash` (response schema test).
- [ ] `[S]` `Include=Customer.Orders` returns 400; `Include=Payments` without permission returns 403.
- [ ] `[S]` An order with 1,000 lines returns 200 lines and the true count.

## Pitfalls

- **`for (const O of Orders) O.Customer = await GetCustomer(O.CustomerId)`** → N+1, 101 queries → one `inArray` per relation.
- **`...JoinedUserRow` in the response** → email and hashes leak → summary schema per relation.
- **Include query without its own tenant filter** → a bad foreign key pulls another tenant's data → filter every query.
- **Embedding all lines** → multi-MB responses and timeouts → cap plus a paginated sub-resource.

## Related

`quality/performance/round-trips.md` · `backend/api/pagination.md` · `backend/api/rest-design.md` · `backend/auth/rbac.md` · `backend/data/soft-delete.md`
