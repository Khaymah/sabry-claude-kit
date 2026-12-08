# Field selection (`Fields=`)

- **Situation:** "the mobile list only needs the name and total but gets 60 fields", a partner asks for sparse fields, `?Fields=Id,Name,Total`, a response too big for weak 3G, "can the client choose the columns", a cached response served with the wrong fields.
- **Skip when:** the endpoint has fewer than about 15 fields or one client: a fixed, narrow response schema is simpler. Embedding related records (`?Include=Customer`) is `backend/api/related-resources.md`; GraphQL selects fields natively (`backend/api/graphql-api.md`).
- **Decision:** a client may narrow a response with `Fields=` listing names from a per-endpoint allow-list; the server maps each name to the columns it needs, selects only those plus `Id`, and shapes the output with the same response schema picked to those fields. An unknown name or a list of more than 30 names is `400`, a field the caller may not see is `403 FIELD_FORBIDDEN`, and without `Fields` the response is exactly what it was, so adding the parameter is additive. Names, caps and codes are defaults when the project has none; the allow-list, per-field permissions and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Wide list read by mobile: allow-listed fields mapped to columns |
| Standard | Several clients or partners: per-field permissions, cache and `ETag` per projection, fields on includes |
| Advanced | Public API: documented field costs, default projections per client version |

## Rules

### Minimum — always, never cut

- Field names come only from the allow-list object of that endpoint; a client string never reaches `select`, `ORDER BY` or `sql.raw`.
- Each allowed field declares the columns it needs (`DisplayName` → `FirstName`, `LastName`) and how it is shaped; the query selects the union of those columns plus `Id`.
- `Fields` is parsed once at the edge: comma-separated, trimmed, deduplicated, 1–30 names, each 1–50 characters; empty `Fields=` is `400`.
- An unknown name is `400 VALIDATION_FAILED` with `Details: [{ Field: "Fields", Code: "unknown_field", Params: { Index } }]`.
- Internal columns (`TenantId`, `PasswordHash`, `IsDeleted`, `CostMinor` for unprivileged roles) are never in the allow-list of a role that cannot read them.
- Selecting fewer fields never changes filtering, sorting, pagination or the tenant filter.

### Standard — adds

- Fields that need a permission declare it; asking for one without it is `403 FIELD_FORBIDDEN { Field }`, never a silent omission the client mistakes for "empty".
- Any cache key and `ETag` include the normalised field list (sorted, joined), so a narrow response is never served to a full request (`backend/reliability/caching.md`, `backend/api/conditional-requests.md`).
- Included relations take their own list: `Include=Customer&Fields[Customer]=Id,Name`, allow-listed per relation the same way.
- A projected response is read-only: clients update with `PATCH` of the fields they change, never by sending a partial object back to `PUT` (`backend/api/partial-updates.md`).
- Common projections for list screens get a covering index when the list is hot (`quality/performance/indexing-strategy.md`).

### Advanced — adds

- Old mobile versions without `Fields` keep their full response; new versions send `Fields`, and the field list per version is logged to know when a field is unused.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `Fields=Id,Number,TotalMinor` on a 60-column order list | Only those columns selected; payload drops from about 40 KB to 4 KB per page |
| Attacker: `Fields=PasswordHash` or `Fields=Name);DROP TABLE` | `400 VALIDATION_FAILED` with `unknown_field`; nothing reaches SQL |
| `Fields=CostMinor` from a cashier without `Orders.ViewCost` | `403 FIELD_FORBIDDEN { Field: "CostMinor" }`; nothing loaded |
| `Fields=` (empty) or 31 names | `400 VALIDATION_FAILED` |
| `Fields=Name,Name,name` | Deduplicated after trim; `name` is unknown (names are case-sensitive) → `400` |
| `Fields=DisplayName` | Selects `FirstName` and `LastName`, returns only `Id` and `DisplayName` |
| A narrow response cached, then a full request for the same URL path | Different cache key and `ETag`; the full request gets the full body |
| Another tenant's order id with `Fields=Id` | `404 ORDER_NOT_FOUND`, the same as without `Fields` |
| Client fetched `Fields=Id,Name` then `PUT` the object back | `PUT` is not offered for this resource; `PATCH` changes only `Name`; no other column is wiped |
| Data at 100×: 500 list requests/s, 100 rows each, wide table | Narrow selections read fewer pages and, with a covering index on `("TenantId", "CreatedAt", "Id") INCLUDE ("Number", "TotalMinor")`, avoid the heap; response size and serialisation time fall in proportion |
| Twice / parallel: the same projection requested with fields in a different order | Normalised to one sorted list; one cache entry, one `ETag` |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TOrderRow = { Id: string; Number?: string; Status?: string; TotalMinor?: bigint; CostMinor?: bigint; FirstName?: string; LastName?: string }

const OrderFields = {
  Number: { Columns: { Number: Orders.Number }, Out: (R: TOrderRow) => R.Number },
  Status: { Columns: { Status: Orders.Status }, Out: (R: TOrderRow) => R.Status },
  TotalMinor: { Columns: { TotalMinor: Orders.TotalMinor }, Out: (R: TOrderRow) => String(R.TotalMinor) },
  CostMinor: { Columns: { CostMinor: Orders.CostMinor }, Out: (R: TOrderRow) => String(R.CostMinor), Permission: "Orders.ViewCost" },
  DisplayName: { Columns: { FirstName: Orders.CustomerFirstName, LastName: Orders.CustomerLastName }, Out: (R: TOrderRow) => `${R.FirstName} ${R.LastName}`.trim() },
} as const
type TOrderField = keyof typeof OrderFields

export function ParseFields(Raw: string | undefined, Perms: Set<string>): TOrderField[] {
  if (Raw === undefined) return (Object.keys(OrderFields) as TOrderField[]).filter((F) => { const S = OrderFields[F]; return !("Permission" in S) || Perms.has(S.Permission) })
  const Names = Raw.length > 2000 ? [] : [...new Set(Raw.split(",").map((N) => N.trim()))]
  if (Names.length === 0 || Names.length > 30 || Names.some((N) => N.length === 0 || N.length > 50)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Fields", Code: "invalid" }])
  Names.forEach((N, Index) => {
    if (!Object.hasOwn(OrderFields, N)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Fields", Code: "unknown_field", Params: { Index } }])
    const Spec = OrderFields[N as TOrderField]
    if ("Permission" in Spec && !Perms.has(Spec.Permission)) throw new AppError("FIELD_FORBIDDEN", 403, { Field: N })
  })
  return (Names as TOrderField[]).sort()
}

export async function ListOrdersProjected(Fields: TOrderField[], Limit: number) {
  const Columns = Object.assign({ Id: Orders.Id }, ...Fields.map((F) => OrderFields[F].Columns))
  const Rows = (await db.select(Columns).from(Orders)
    .where(and(ForTenant(Orders), eq(Orders.IsDeleted, false)))
    .orderBy(desc(Orders.CreatedAt), desc(Orders.Id)).limit(Math.min(Limit, 100))) as TOrderRow[]
  return Rows.map((R) => Object.fromEntries([["Id", R.Id], ...Fields.map((F) => [F, OrderFields[F].Out(R)])]))
}
```

`Object.hasOwn` keeps `__proto__` and `constructor` out. The default projection (no `Fields`) is every field the caller could see before the parameter existed, permission-gated ones included when the caller holds the permission. A `Fields` value over 2,000 characters is `400`, never truncated. The cache key and `ETag` use `Fields.join(",")` after the sort. Cursor pagination is left out for brevity (`backend/api/pagination.md`).

Other stacks: JSON:API `fields[type]=` is the same idea; Prisma builds `select` from the same allow-list.

## Verify

- [ ] `[M]` `Fields=PasswordHash` and `Fields=__proto__` return 400.
- [ ] `[M]` The SQL for `Fields=Number` selects only `Id` and `Number`.
- [ ] `[S]` `Fields=CostMinor` without the permission returns 403; with it, the value is returned.
- [ ] `[S]` Requests with `Fields=A,B` and `Fields=B,A` share one cache entry; a request without `Fields` does not hit it.

## Pitfalls

- **`db.select(Object.fromEntries(Fields.map((F) => [F, Orders[F]])))`** → any column, including hashes, is selectable → allow-list object per endpoint.
- **Cache key without the field list** → the next client gets a narrow body and breaks → normalised fields in the key.
- **Silently dropping forbidden fields** → the client shows "no cost" as zero → `403 FIELD_FORBIDDEN`.

## Related

`backend/api/related-resources.md` · `backend/api/request-validation.md` · `backend/api/pagination.md` · `backend/auth/rbac.md` · `security/mass-assignment.md` · `quality/performance/payload-size-compression.md`
