# Lookup endpoints for pickers and dropdowns

- **Situation:** a customer, product or user picker in a form, "the dropdown loads 20,000 customers", "the saved invoice shows the customer as an id", "the picker offers deleted products", "assign to" listing users from another branch, governorates, units and payment methods in select boxes.
- **Skip when:** the client-side combobox behaviour (debounce, abort, ARIA): `frontend/search-as-you-type.md`; ranked full search pages: `backend/data/search.md`; the header search over many types: `backend/api/search-endpoints.md`; catalogues a POS keeps offline: `backend/api/delta-sync-endpoints.md`.
- **Decision:** each picker calls a lookup endpoint for its entity (`GET /lookups/customers?Q=&Limit=10`) that returns only `{ Id, Label, Sublabel?, IsActive }`, matches by prefix from the first character and by trigram from the third, and filters by the same tenant, scope and "selectable" rule the save endpoint enforces; a second form of the same endpoint, `?Ids=…`, returns labels for already-saved ids even when they are inactive or deleted, so old records never show raw ids. Small fixed lists (under 500 rows) are returned whole with an `ETag`. The save endpoint re-checks selectability; the lookup is convenience, not a guard. Paths, limits and shapes are defaults when the project has none; the tenant and scope filters and the server-side re-check are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Pickers over tables that grow: searched lookups, `Ids` hydration, re-check on save |
| Standard | Several pickers and reference lists: cached fixed lists, dependent lookups, assignable-user rules, localised labels |
| Advanced | Very large catalogues or heavy use: recent picks per user, ranking boosts |

## Rules

### Minimum — always, never cut

- No endpoint returns a growing table whole for a dropdown; lookups take `Q` (0–100 characters) and `Limit` (1–20, default 10).
- The response holds summary fields only; never email, cost, national id or anything the picker does not display.
- Matching uses the folded search column (`NameKeyV2`, `domains/egypt/arabic-text-search.md`): prefix `LIKE 'key%'` on a btree over `"SearchText" COLLATE "C"` from 1 character (the query uses the same `COLLATE "C"` in the `LIKE` and the `ORDER BY`), trigram contains from 3 characters; `%`, `_` and `\` in the input are escaped.
- "Selectable" (active, not deleted, inside the user's scope, the right role for assignees) is one function used by both the lookup query and the save validation.
- The save endpoint validates every referenced id with that function in the same transaction: missing, foreign tenant or out of scope → `400 VALIDATION_FAILED` with `{ Field: "CustomerId", Code: "not_found" }`; inactive → `Code: "inactive"`.
- `?Ids=` takes up to 50 ids of the project's id type, filtered by tenant and scope only (not by selectable), and returns `IsActive` and `IsDeleted` flags; ids that do not resolve are simply absent.

### Standard — adds

- Fixed reference lists (governorates, units, payment methods, tax codes) are returned whole, localised, with an `ETag` and `Cache-Control: private, max-age=300`; the `ETag` includes the locale (`backend/api/conditional-requests.md`).
- Dependent lookups take the parent id (`/lookups/cities?GovernorateId=`) loaded through the tenant filter, and the save checks the child belongs to the parent.
- "Assign to" lists only active members of the tenant who hold the permission the task needs and are inside the record's scope (`backend/auth/scoped-access.md`).
- Labels resolve in the request locale with the usual fallback (`backend/data/i18n-content.md`); a `Sublabel` with a phone is masked for roles without the contact permission.
- Ordering: prefix matches first, then the folded label, then `Id`; a pure prefix query orders by `"SearchText" COLLATE "C"`, the index's own order, so `LIMIT 10` stops after about 10 index entries instead of sorting every match (a `text_pattern_ops` index serves the `LIKE` but not an `ORDER BY` under a non-C database collation).
- Lookups share the user's rate limit for typing endpoints (`backend/reliability/rate-limit.md`).

### Advanced — adds

- A `RecentPicks(UserId, Entity, EntityId, PickedAt)` table, capped at 20 per user and entity, served for an empty `Q` and boosted in ranking.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Picker over 20,000 customers opened with empty `Q` | 10 rows (recent picks or the first by label); never the whole table |
| `Q = "م"` (one Arabic letter) | Prefix range scan on `IdxCustomersPrefix` in index order, stopping after 10 rows; no contains scan, no sort of all matches |
| Customer deactivated after a draft invoice selected it | `?Ids=` returns the name with `IsActive: false`; saving the draft → `400` with `Code: "inactive"` on `CustomerId` |
| Product soft-deleted; an old order shows it | `?Ids=` returns its label with `IsDeleted: true`; it is never offered in a new search |
| Attacker: posts a `CustomerId` from another tenant or another branch | `400` with `Code: "not_found"`, the same as a random id |
| `?Ids=` with 50 ids, 3 from another tenant | 47 labels returned; no error, nothing about the 3 |
| "Assign to" for a task in branch A | Only active users of branch A with `Tasks.Work`; posting another user's id → `400 not_found` |
| `Limit=1000` or `Ids` with 51 entries | `400 VALIDATION_FAILED` |
| Admin renames a governorate while forms are open | The next fetch gets a new `ETag` and the new label; saved values are ids, so nothing breaks |
| Data at 100×: 2M products, 200 lookups/s | `("TenantId", "SearchText" COLLATE "C")` btree for prefixes and a trigram GIN for contains, `LIMIT 10`, summary columns only; p95 under 50 ms |
| Twice / parallel: fast typing sends 6 lookups whose responses arrive out of order | The server is stateless; the client keeps only the response for the current term (`frontend/search-as-you-type.md`) |

## Example — Standard, Bun + Hono + Drizzle

```sql
CREATE INDEX CONCURRENTLY "IdxCustomersPrefix" ON "Customers" ("TenantId", "SearchText" COLLATE "C");
```

The index is built by its own script outside `drizzle-kit migrate` (which runs pending files in one transaction, where `CONCURRENTLY` fails), and `pg_index.indisvalid` is checked afterwards: an invalid index is dropped and rebuilt.

```ts
const EscapeLike = (S: string) => S.replace(/[\\%_]/g, "\\$&")

export const SelectableCustomers = (TenantId: string, Scope: SQL | undefined) =>
  and(eq(Customers.TenantId, TenantId), eq(Customers.IsActive, true), eq(Customers.IsDeleted, false), Scope)

export const CustomerLookupQuery = z.object({
  Q: z.string().trim().max(100).default(""),
  Ids: z.string().max(2000).transform((S) => S.split(",")).pipe(z.array(z.uuid()).min(1).max(50)).optional(),
  Limit: z.coerce.number().int().min(1).max(20).default(10),
})

export async function LookupCustomers(TenantId: string, Scope: SQL | undefined, P: z.infer<typeof CustomerLookupQuery>) {
  const Summary = { Id: Customers.Id, Label: Customers.Name, Sublabel: Customers.Phone, IsActive: Customers.IsActive, IsDeleted: Customers.IsDeleted }
  if (P.Ids) {
    return db.select(Summary).from(Customers).where(and(eq(Customers.TenantId, TenantId), Scope, inArray(Customers.Id, P.Ids)))
  }
  const Key = NameKeyV2(P.Q)
  const Prefix = `${EscapeLike(Key)}%`
  const Contains = Key.length >= 3
  const Match = Key.length === 0 ? undefined
    : Contains ? sql`${Customers.SearchText} LIKE ${`%${EscapeLike(Key)}%`}` : sql`${Customers.SearchText} COLLATE "C" LIKE ${Prefix}`
  const Query = db.select(Summary).from(Customers).where(and(SelectableCustomers(TenantId, Scope), Match))
  return Contains
    ? Query.orderBy(sql`${Customers.SearchText} LIKE ${Prefix} DESC`, asc(Customers.SearchText), asc(Customers.Id)).limit(P.Limit)
    : Query.orderBy(sql`${Customers.SearchText} COLLATE "C"`, asc(Customers.Id)).limit(P.Limit)
}

export async function AssertSelectableCustomer(Tx: TTx, TenantId: string, Scope: SQL | undefined, Id: string) {
  const [Row] = await Tx.select({ IsActive: Customers.IsActive, IsDeleted: Customers.IsDeleted }).from(Customers)
    .where(and(eq(Customers.TenantId, TenantId), Scope, eq(Customers.Id, Id)))
  if (!Row || Row.IsDeleted) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "CustomerId", Code: "not_found" }])
  if (!Row.IsActive) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "CustomerId", Code: "inactive" }])
}
```

`SearchText` is the generated `NameKeyV2("Name")` column of `backend/data/search.md`, already folded and lowercase, so plain `LIKE` matches and the prefix form walks the `COLLATE "C"` btree in order (checked with `EXPLAIN` under an ICU `ar` database collation: index scan, no full sort). The trigram GIN from that file serves the contains form. `Scope` is the branch condition from `backend/auth/scoped-access.md` (or `undefined` for tenant-wide roles). The `Sublabel` phone is masked by the response mapper for roles without `Customers.ViewContact`.

Other stacks: the same two query forms with Prisma `$queryRaw` or Laravel `whereRaw`; Select2 and similar widgets call the `Ids` form to show the initial value.

## Verify

- [ ] `[M]` No lookup endpoint returns more than 20 rows; a table of 20,000 rows answers with 10.
- [ ] `[M]` Saving with an inactive, deleted, foreign-tenant or out-of-scope id returns 400 with the field code.
- [ ] `[M]` `?Ids=` returns labels for deleted and inactive records of the tenant only.
- [ ] `[S]` `EXPLAIN` for a one-letter `Q` uses `IdxCustomersPrefix`; for three letters, the trigram index.
- [ ] `[S]` A fixed list returns 304 for an unchanged `ETag` and differs between `ar` and `en`.

## Pitfalls

- **`GET /customers?Limit=100000` feeding a select box** → megabytes per form open → searched lookup with a limit.
- **Lookup filters inactive rows but the save does not** → a stale tab or a script saves a blocked customer → one selectable rule, checked on save.
- **Hydrating saved values from the search endpoint** → deactivated records show as raw ids → `?Ids=` ignores the selectable rule.

## Related

`backend/data/search.md` · `frontend/search-as-you-type.md` · `backend/auth/scoped-access.md` · `backend/data/soft-delete.md` · `backend/data/i18n-content.md` · `backend/api/request-validation.md`
