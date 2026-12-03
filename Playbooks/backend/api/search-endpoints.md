# Global search endpoint (one box, many types)

- **Situation:** a search box in the app header that finds customers, orders, invoices and products at once; "typing the order number should open the order"; "the cashier sees invoices in search results"; "global search is slow because products are huge"; a phone number pasted into search.
- **Skip when:** search inside one list or entity (matching, Arabic folding, indexes, ranking): `backend/data/search.md`. Typing behaviour on the client: `frontend/search-as-you-type.md`. Pickers in forms: `backend/api/autocomplete-lookups.md`.
- **Decision:** one `POST /search` with `{ Q, Types? }` (the term never goes in the URL, so phones and names stay out of access logs and browser history) first tries exact identifiers (order or invoice number, phone, SKU or barcode) through their indexes and returns only those hits (one order, or the customers sharing a phone); otherwise it runs each entity's own search function, only for the types the caller may view, at most 3 at a time, each in its own transaction with an 800 ms `statement_timeout`, 5 results per type, and returns summaries `{ Type, Id, Label, Sublabel }`; a type that times out is reported in `TimedOut` while the others are returned. Limits, route and shape are defaults when the project has none; the per-type permission, tenant and scope filters and edge validation are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Two or three types: exact identifiers, per-type permission, summaries, limits |
| Standard | Several types or a big table: per-type timeouts, bounded parallelism, `TimedOut`, rate limit |
| Advanced | Millions of rows across types or typo tolerance: one external index with `Type` and `TenantId` per document (`backend/data/search.md` Advanced) |

## Rules

### Minimum — always, never cut

- `Q` is trimmed, 1–100 characters; `Types` is an allow-listed enum list. Longer input is `400 VALIDATION_FAILED`.
- Exact patterns run first and short-circuit: `ORD-2026-000123` → `Orders` by `("TenantId", "Number")`, 8+ digits (Arabic digits included) → `NormalizePhone` and `Customers` by `("TenantId", "Phone")` (`domains/egypt/phone-numbers.md`), a barcode → `Products` by `("TenantId", "Barcode")`.
- Each type is searched by the same function its own list uses, which applies the tenant filter, the user's scope (`backend/auth/scoped-access.md`) and excludes soft-deleted rows; the global endpoint never writes its own looser query.
- Types the user lacks the view permission for are never queried. Without `Types`, the search covers every permitted type; an explicit `Types` naming a forbidden type is `403`.
- Results are summaries built by each type's summary schema; no full rows, no hidden fields (`CostMinor`, national ids).
- The term is never logged: logs carry `routePath(c, -1)` and result counts, not `Q` (`security/personal-data.md`).

### Standard — adds

- At most 3 type queries run at once per request, each in a short transaction with `SET LOCAL statement_timeout = '800ms'`; a cancelled query (`57014`) puts its type in `TimedOut` and the response stays `200` with `Partial: true`.
- 5 hits per type, fetched as 6 to set `More: true`; "see all" opens that type's list with the same term. No `COUNT(*)` per type.
- Labels are resolved in the request locale (`backend/data/i18n-content.md`).
- Rate limit per user (default 30 searches per 10 s) → `429` with `Retry-After` (`backend/reliability/rate-limit.md`).
- Archived rows appear only with `IncludeArchived: true` and the permission the archive screen needs.

### Advanced — adds

- One external index for all types, fed by the outbox; every query filters `TenantId` and the types the caller may view, and the app re-checks the returned ids in Postgres before showing them.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `Q = "ORD-2026-000123"` | One hit from the unique index on `("TenantId", "Number")`; no fuzzy query runs |
| `Q = "٠١٠١٢٣٤٥٦٧٨"` (Arabic digits) | Normalised to `+201012345678`; the customers with that phone (contact phones may repeat) are the only hits, by the index `("TenantId", "Phone")` |
| Attacker: another tenant's order number | No hit, identical to a number that does not exist; timing is one index probe either way |
| Cashier without `Invoices.View`, no `Types` | Invoices are not queried; results cover the permitted types only |
| Cashier sends `Types: ["Invoices"]` | `403 FORBIDDEN`; nothing queried |
| Branch-scoped user searches a customer of another branch | Not returned: the customer search applies the scope |
| `Products` search exceeds 800 ms on a 3M-row table | That query is cancelled; `200` with `Partial: true`, `TimedOut: ["Products"]`, other types listed |
| `Q` of 5,000 characters, or `Q = "%"` | `400 VALIDATION_FAILED` for the length; `%` is escaped by the type's search and matches literally |
| Data at 100×: 50 searches/s over 4 types | At most 3 concurrent queries per request, each `LIMIT 6` on its trigram or btree index; pool use bounded (`quality/performance/connection-pooling.md`); p95 under 300 ms |
| Twice / parallel: five overlapping requests while typing | The client aborts superseded ones (`frontend/search-as-you-type.md`); on the server each is bounded by its timeouts and the rate limit, nothing is shared or written |

## Example — Standard, Bun + Hono + Drizzle

```ts
const SearchTypes = ["Customers", "Orders", "Invoices", "Products"] as const
type TSearchType = (typeof SearchTypes)[number]
type THit = { Type: TSearchType; Id: string; Label: string; Sublabel?: string }

export const SearchBody = z.object({ Q: z.string().trim().min(1).max(100), Types: z.array(z.enum(SearchTypes)).min(1).max(4).optional() })

const Providers: Record<TSearchType, { Permission: string; Fuzzy: (Tx: TTx, TenantId: string, Q: string, Limit: number) => Promise<THit[]> }> = {
  Customers: { Permission: "Customers.View", Fuzzy: SearchCustomerHits },
  Orders: { Permission: "Orders.View", Fuzzy: SearchOrderHits },
  Invoices: { Permission: "Invoices.View", Fuzzy: SearchInvoiceHits },
  Products: { Permission: "Products.View", Fuzzy: SearchProductHits },
}

const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

async function RunLimited<T>(Items: T[], Max: number, Work: (I: T) => Promise<void>) {
  const Queue = [...Items]
  await Promise.all(Array.from({ length: Math.min(Max, Queue.length) }, async () => {
    for (let I = Queue.shift(); I !== undefined; I = Queue.shift()) await Work(I)
  }))
}

export async function GlobalSearch(User: TUser, Q: string, Asked?: TSearchType[]) {
  const Allowed = SearchTypes.filter((T) => User.Permissions.has(Providers[T].Permission))
  if (Asked?.some((T) => !Allowed.includes(T))) throw new AppError("FORBIDDEN", 403)
  const Types = Asked ?? Allowed
  const Exact = await FindExact(User, Q, Types, 6)
  if (Exact.length > 0) return { Groups: [{ Type: Exact[0].Type, Items: Exact.slice(0, 5), More: Exact.length > 5 }], Partial: false, TimedOut: [] }
  const ByType = new Map<TSearchType, THit[]>()
  const TimedOut: TSearchType[] = []
  await RunLimited(Types, 3, async (T) => {
    try {
      ByType.set(T, await db.transaction(async (Tx) => {
        await Tx.execute(sql`SET LOCAL statement_timeout = '800ms'`)
        return Providers[T].Fuzzy(Tx, User.TenantId, Q, 6)
      }))
    } catch (E) {
      if (PgCode(E) !== "57014") throw E
      TimedOut.push(T)
    }
  })
  const Groups = Types.filter((T) => ByType.has(T)).map((T) => ({ Type: T, Items: ByType.get(T)!.slice(0, 5), More: ByType.get(T)!.length > 5 }))
  return { Groups, Partial: TimedOut.length > 0, TimedOut }
}
```

Drizzle 0.44+ wraps driver errors in `DrizzleQueryError` with the Postgres error as `cause`, hence `PgCode`. `FindExact` checks the patterns in order, returns the hits of the first one that matches (at most 6, else `[]`) and runs only the lookups for types in `Types`, each through the same scoped function as the type's detail endpoint. The `Search…Hits` functions are each entity's search from `backend/data/search.md`, returning summaries and taking the transaction so the timeout applies. The route is `SearchRoutes.post("/", Auth, RateLimit("Search", (c) => c.get("User").Id), zValidator("json", SearchBody), …)` with `RateLimit.Search` (30 per 10 s) in `SystemSettings`.

Other stacks: the same shape with Laravel or Prisma; Meilisearch multi-search replaces the fan-out at the Advanced level.

## Verify

- [ ] `[M]` An exact order number returns one hit and the query log shows no trigram query.
- [ ] `[M]` A user without `Invoices.View` never triggers an invoice query; `Types: ["Invoices"]` returns 403.
- [ ] `[M]` Access and application logs of a search request contain no part of `Q`.
- [ ] `[S]` A type forced to sleep past 800 ms is listed in `TimedOut` while the others are returned.

## Pitfalls

- **One `UNION ALL` query over every table with `ILIKE`** → no per-type permission, no index, one slow type blocks all → per-type functions with timeouts.
- **`GET /search?q=01012345678`** → phone numbers in Nginx logs and browser history → `POST` body.
- **`Promise.all` over every type with no limit** → one search takes as many pool connections as there are types → bounded concurrency.

## Related

`backend/data/search.md` · `backend/api/autocomplete-lookups.md` · `backend/auth/scoped-access.md` · `domains/egypt/arabic-text-search.md` · `backend/reliability/rate-limit.md`
