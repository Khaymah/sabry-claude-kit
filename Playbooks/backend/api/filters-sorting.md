# List filters and sorting

- **Situation:** a list endpoint with filters (status, date range, customer, amount range, "contains"), sortable table columns, "the list is slow with this filter", "sorting by cost leaks it to cashiers", a frontend that wants to send any field name.
- **Skip when:** free-text relevance search (`backend/data/search.md`); paging mechanics (`backend/api/pagination.md`).
- **Decision:** each list endpoint declares its filters and sorts in its query schema: every filter is a named, typed parameter mapped to one Drizzle condition in code, every sort is an enum value mapped to columns ending in `Id`, and both are allow-listed per permission; nothing from the request ever names a column, an operator or SQL. Parameter names and sort syntax (`Sort=-CreatedAt`) are defaults when the project has none; the allow-list, the server-added tenant filter and bounds on every value are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any list: named filters, enum sort, tenant filter added by the server |
| Standard | Admin tables: ranges, multi-value filters, permission-gated fields, an index per allowed sort |
| Advanced | Power users or partners: an `OR`/grammar filter parsed into the same map, saved views |

## Rules

### Minimum — always, never cut

- Never `sql.raw(Q.Sort)`, `Orders[Q.Field]`, or a column name built from input. The request picks a key from a map; the map holds the columns.
- The tenant and ownership conditions are added by the server; a `TenantId` or `OwnerId` query parameter is not in the schema.
- `LIKE`/`ILIKE` input escapes `\`, `%` and `_`, has a minimum of 3 characters (a trigram index cannot serve fewer, `backend/data/search.md`) and a maximum of 50; a lone `%` must not become a full scan.
- Every multi-value filter is capped (default 20 values) and uses `inArray`; an empty value (`?Status=`) means "no filter", never "match nothing".
- Every sort ends with `Id` so ties are stable (`backend/api/pagination.md`).

### Standard — adds

- A field the caller cannot see cannot be sorted or filtered on either: sorting by `CostMinor` reveals the order of costs even when the column is hidden. The schema for a role without `Products.ViewCost` has no such keys, so they are `400`.
- Instant ranges are half-open (`>= From`, `< To`); day filters use the tenant's day boundaries (`backend/data/time-zones.md`); `From >= To` is `400`; heavy lists cap the range (default 366 days).
- Amount filters take minor-unit strings → `BigInt` (`backend/data/money.md`).
- Each allowed sort, combined with the common filters, has a composite index with the tenant first: `("TenantId", "Status", "CreatedAt" DESC, "Id" DESC)`. A sort that needs an aggregate (orders per customer) is served from a stored column or not offered.
- Arabic text sorts use an ICU collation column or expression (`backend/data/i18n-content.md`), with `NULLS LAST`.
- The pagination cursor binds the sort and a hash of the filters; changed filters with an old cursor → `400 INVALID_CURSOR`.

### Advanced — adds

- A filter grammar (`?Filter=Status:in:Paid,Shipped;Total:gte:10000`) is parsed by a small parser into the same field map, limited in clauses (10) and depth (no nesting); unknown fields or operators → `400`.
- Saved views store the validated query object, re-validated on load against today's schema and permissions.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `?Sort=PasswordHash` or `?Sort=CreatedAt;DROP TABLE` | `400 VALIDATION_FAILED`; nothing reaches SQL |
| Attacker: cashier sends `?Sort=-CostMinor` to infer costs | `400` (the key is not in the cashier's schema), same as an unknown key |
| `?TenantId=<other tenant>` | Stripped; results stay the session's tenant |
| `?Q=50%` or `?Q=A_1` | `%` and `_` escaped to literals, so only numbers containing `50%` match; `?Q=%` or any `Q` under 3 characters → `400`, never a full scan |
| `?Status=` (empty) | No status filter applied |
| `?CreatedFrom=2026-03-01&CreatedTo=2026-03-31` as days | `>= 2026-03-01 00:00 Cairo` and `< 2026-04-01 00:00 Cairo`, the 31st included |
| `CreatedFrom` after `CreatedTo`, or a 5-year range on orders | `400` naming the field |
| `?MinTotal=9007199254740993` | Parsed as `BigInt`, exact; `?MinTotal=1.5` → `400` |
| Filter changed while paging with an old cursor | `400 INVALID_CURSOR`; the client restarts from page one |
| Data at 100×: 20M orders, filter `Status=Pending` sorted `-CreatedAt` | Index `("TenantId", "Status", "CreatedAt" DESC, "Id" DESC) WHERE "IsDeleted" = false` (the predicate `NotDeleted` adds) gives an index scan that stops after `Limit + 1` rows (max 101), no sort node; an unindexed combination is not offered |
| Twice / parallel: the same filter sent by 50 users at once | Read-only and stateless; identical requests may share a 10-second cache keyed with tenant and permission view (`backend/reliability/caching.md`) |

## Example — Standard, Bun + Hono + Drizzle

```ts
const SortMap = {
  "-CreatedAt": [desc(Orders.CreatedAt), desc(Orders.Id)],
  CreatedAt: [asc(Orders.CreatedAt), asc(Orders.Id)],
  "-TotalMinor": [desc(Orders.TotalMinor), desc(Orders.Id)],
  TotalMinor: [asc(Orders.TotalMinor), asc(Orders.Id)],
} as const

const EscapeLike = (V: string) => V.replace(/[\\%_]/g, (C) => `\\${C}`)
const MinorString = z.string().regex(/^\d{1,18}$/).transform((V) => BigInt(V))

export const ListOrdersQuery = z.object({
  Status: QueryList(z.enum(["Pending", "Paid", "Shipped", "Cancelled"]), 20),
  CustomerId: z.string().uuid().optional(),
  CreatedFrom: z.string().date().optional(),
  CreatedTo: z.string().date().optional(),
  MinTotal: MinorString.optional(),
  MaxTotal: MinorString.optional(),
  Q: z.string().trim().min(3).max(50).optional(),
  Sort: z.enum(Object.keys(SortMap) as [keyof typeof SortMap, ...(keyof typeof SortMap)[]]).default("-CreatedAt"),
  Limit: QueryInt(1, 100, 20),
}).refine((Q) => !Q.CreatedFrom || !Q.CreatedTo || Q.CreatedFrom <= Q.CreatedTo, { path: ["CreatedTo"] })
  .refine((Q) => !Q.CreatedFrom || !Q.CreatedTo || Date.parse(Q.CreatedTo) - Date.parse(Q.CreatedFrom) < 366 * 86_400_000, { path: ["CreatedTo"] })
  .refine((Q) => Q.MinTotal === undefined || Q.MaxTotal === undefined || Q.MinTotal <= Q.MaxTotal, { path: ["MaxTotal"] })

export function OrdersWhere(Q: z.infer<typeof ListOrdersQuery>, Zone: string) {
  return and(
    ForTenant(Orders),
    NotDeleted(Orders),
    Q.Status ? inArray(Orders.Status, Q.Status) : undefined,
    Q.CustomerId ? eq(Orders.CustomerId, Q.CustomerId) : undefined,
    Q.CreatedFrom ? gte(Orders.CreatedAt, DayBounds(Q.CreatedFrom, Zone).Start) : undefined,
    Q.CreatedTo ? lt(Orders.CreatedAt, DayBounds(Q.CreatedTo, Zone).End) : undefined,
    Q.MinTotal !== undefined ? gte(Orders.TotalMinor, Q.MinTotal) : undefined,
    Q.MaxTotal !== undefined ? lte(Orders.TotalMinor, Q.MaxTotal) : undefined,
    Q.Q ? ilike(Orders.Number, `%${EscapeLike(Q.Q)}%`) : undefined,
  )
}

export const ListOrders = (Q: z.infer<typeof ListOrdersQuery>, Zone: string) =>
  db.select({ Id: Orders.Id, Number: Orders.Number, Status: Orders.Status, TotalMinor: Orders.TotalMinor, CreatedAt: Orders.CreatedAt })
    .from(Orders).where(OrdersWhere(Q, Zone)).orderBy(...SortMap[Q.Sort]).limit(Q.Limit + 1)
```

`DayBounds` is from `backend/data/time-zones.md` (inclusive `CreatedTo`: its `End` is the next day's start); `QueryList` and `QueryInt` from `backend/api/request-validation.md`. Range bounds are tenant-local days turned into a half-open UTC instant range by `DayBounds`; the cap is 366 days. A `%…%` search on `Number` needs a trigram index (`backend/data/search.md`).

## Verify

- [ ] `[M]` `grep -rn "sql.raw" src/` finds no use with request data.
- [ ] `[M]` `?Sort=Anything` outside the enum returns 400.
- [ ] `[M]` `?Q=50%` returns only rows containing a literal `50%`; `?Q=%` returns 400.
- [ ] `[S]` A cashier's request sorting or filtering by cost returns 400.
- [ ] `[S]` `EXPLAIN` for every allowed sort with the default filters shows an index scan, no sort node.
- [ ] `[S]` `CreatedTo=2026-03-31` includes an order at 23:30 Cairo on the 31st.

## Pitfalls

- **`orderBy(sql.raw(Q.Sort))`** → SQL injection or sort by a secret column → enum mapped to columns.
- **Hidden column still sortable** → its order leaks (who earns most) → sort keys follow field visibility.
- **`BETWEEN '2026-03-01' AND '2026-03-31'` on `timestamptz`** → the 31st is cut at midnight UTC → half-open, tenant zone.
- **Every column sortable "for flexibility"** → sequential scans on big tables → only indexed sorts.

## Related

`backend/api/pagination.md` · `backend/api/request-validation.md` · `backend/data/search.md` · `backend/data/time-zones.md` · `backend/reporting/report-permissions.md` · `security/injection.md`
