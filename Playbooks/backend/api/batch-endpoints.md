# Batch create and upsert endpoints

- **Situation:** an ERP, POS or store sync pushes hundreds of products, customers or prices per call; a device uploads many readings at once; "create 500 records in one request"; "the integration created duplicates after a timeout"; "should we add a generic `/batch` endpoint like Facebook's".
- **Skip when:** the UI acts on selected existing rows (`backend/workflows/bulk-operations.md`); all lines of one document must succeed together (`backend/data/batch-edits.md`); the input is a file (`backend/files/import-export.md`); an offline mutation queue (`mobile/offline-sync.md`).
- **Decision:** one typed batch endpoint per resource (`POST /products/batch-upsert`) takes up to 500 items keyed by the caller's `ExternalId`; each item is validated and checked by the same rules as the single endpoint, independently, and the valid ones are written with set-based statements (one lookup per reference type, one upsert) in one transaction; the answer is `200` with one result per item in input order (`Created`, `Updated`, `Unchanged` or `Failed` with a code). The unique key `("TenantId", "Source", "ExternalId")` makes a retried batch a no-op. No generic multi-request `/batch` envelope. Limits, codes and shape are defaults when the project has none; the tenant filter, per-item rules and edge validation are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One integration pushes records: typed endpoint, item cap, per-item results, upsert key |
| Standard | Several integrations or large catalogues: field ownership, outbox per changed item, item-based rate limit |
| Advanced | Hundreds of thousands of items per run: asynchronous batches with a job and a result file |

## Rules

### Minimum — always, never cut

- The envelope is validated first: `Items` is an array of 1–500 entries and the raw body is under 2 MB. A bad envelope fails the whole request (`400 VALIDATION_FAILED`, `413` only for the raw body); nothing is written.
- Each item is parsed on its own (`safeParse`); an invalid item becomes `Failed` with `VALIDATION_FAILED` and field paths, and never blocks the others.
- Each item passes the same business rules as the single create (tenant-owned references, permissions, limits); rules that need the database are checked for all items with one `inArray` query per reference type, never a query per item.
- The same `ExternalId` twice in one batch: the second is `Failed` with `DUPLICATE_IN_BATCH`; the server never guesses which wins.
- Writes are one `INSERT … ON CONFLICT ("TenantId", "Source", "ExternalId") DO UPDATE … WHERE (columns) IS DISTINCT FROM (excluded columns)`; unchanged rows are not rewritten.
- The response is `200 { Results: [{ Index, ExternalId, Status, Id?, Code?, Details? }] }` in input order, even when every item failed; `207` is not used.
- References to another tenant's rows fail exactly like missing ones (`CATEGORY_NOT_FOUND`).

### Standard — adds

- The upsert sets only fields the integration owns (`Name`, `PriceMinor`, `Barcode`); fields people edit in the app (`Notes`, images) are never overwritten by a sync.
- Side effects (search index, webhooks) are queued with `EnqueueMany(Tx, TenantId, Jobs)` in the same transaction, one job per created or updated item, none for `Unchanged` (`backend/reliability/background-jobs.md`).
- The rate limit counts items, not requests: 500 items cost 500 units, and `429` carries `Retry-After` (`backend/reliability/rate-limit.md`).
- Create-only resources without a natural key (readings, events) require a client `ClientId` UUID per item, unique per tenant, so a retry returns `Unchanged`.
- One audit entry per batch with counts, not one per item (`backend/data/audit-log.md`).

### Advanced — adds

- Above 500 items or when the per-item work is slow, the client uploads the batch and gets `202` with an operation id; the result is a downloadable per-item report (`backend/api/long-running-operations.md`).

A generic envelope that wraps many HTTP calls in one request (`POST /batch` with `{ Method, Path, Body }[]`) bypasses per-route middleware, rate limits and status codes; HTTP/2 already removes the round-trip cost of separate calls.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 501 items | `400 VALIDATION_FAILED` with `Details: [{ Field: "Items", Code: "too_big", Params: { Max: 500 } }]`; nothing written |
| Raw body of 30 MB | `413` before the body is parsed |
| Item 37 has `PriceMinor: "-5"`, the other 499 are valid | 499 written; item 37 `Failed` with `VALIDATION_FAILED` and `Details: [{ Field: "PriceMinor", … }]` |
| The same `ExternalId` at index 3 and 90 | Index 3 is applied; index 90 is `Failed` with `DUPLICATE_IN_BATCH` |
| The integration retries the whole batch after a timeout | Every item comes back `Unchanged` (or `Updated` if data changed); no duplicate rows, no duplicate jobs |
| Attacker: item references a `CategoryId` of another tenant | That item `Failed` with `CATEGORY_NOT_FOUND`, identical to an unknown id |
| `ExternalId` already used by another tenant | Separate key space (`TenantId` is in the unique key); created in the caller's tenant, nothing revealed |
| `ExternalId` matches a product soft-deleted in our app | `Failed` with `PRODUCT_DELETED`; restoring is a deliberate action, not a side effect of a sync |
| Twice / parallel: two syncs send overlapping `ExternalId`s at the same moment, in different orders | Both upserts write in `ExternalId` order, so the second waits on the first's row locks (no deadlock); one inserts, the other updates or is `Unchanged`; never two rows |
| Data at 100×: an ERP pushes 200,000 products | 400 requests of 500; each is three statements plus the outbox insert, about 100 ms; the item-based rate limit paces the run without starving app users |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Item = z.object({
  ExternalId: z.string().trim().min(1).max(100),
  Name: z.string().trim().min(1).max(200),
  PriceMinor: z.string().regex(/^\d{1,15}$/),
  CategoryId: z.uuid(),
})
type TItem = z.infer<typeof Item>
type TResult = { Index: number; ExternalId?: string; Status: "Created" | "Updated" | "Unchanged" | "Failed"; Id?: string; Code?: string; Details?: unknown }

export async function BatchUpsertProducts(TenantId: string, Source: string, Raw: unknown[]) {
  const Results: TResult[] = []
  const Valid: { Index: number; Item: TItem }[] = []
  const Seen = new Set<string>()
  Raw.forEach((R, Index) => {
    const P = Item.safeParse(R)
    if (!P.success) Results[Index] = { Index, Status: "Failed", Code: "VALIDATION_FAILED", Details: P.error.issues.slice(0, 20).map((I) => ({ Field: I.path.join("."), Code: I.code })) }
    else if (Seen.has(P.data.ExternalId)) Results[Index] = { Index, ExternalId: P.data.ExternalId, Status: "Failed", Code: "DUPLICATE_IN_BATCH" }
    else { Seen.add(P.data.ExternalId); Valid.push({ Index, Item: P.data }) }
  })
  if (Valid.length === 0) return Results
  await db.transaction(async (Tx) => {
    const Fail = (V: { Index: number; Item: TItem }, Code: string) => { Results[V.Index] = { Index: V.Index, ExternalId: V.Item.ExternalId, Status: "Failed", Code } }
    const Cats = new Set((await Tx.select({ Id: Categories.Id }).from(Categories)
      .where(and(eq(Categories.TenantId, TenantId), inArray(Categories.Id, [...new Set(Valid.map((V) => V.Item.CategoryId))])))).map((C) => C.Id))
    const Existing = new Map((await Tx.select({ ExternalId: Products.ExternalId, Id: Products.Id, IsDeleted: Products.IsDeleted }).from(Products)
      .where(and(eq(Products.TenantId, TenantId), eq(Products.Source, Source), inArray(Products.ExternalId, Valid.map((V) => V.Item.ExternalId))))).map((P) => [P.ExternalId, P]))
    const Ok = Valid.filter((V) => {
      if (!Cats.has(V.Item.CategoryId)) return Fail(V, "CATEGORY_NOT_FOUND"), false
      if (Existing.get(V.Item.ExternalId)?.IsDeleted) return Fail(V, "PRODUCT_DELETED"), false
      return true
    }).sort((A, B) => (A.Item.ExternalId < B.Item.ExternalId ? -1 : A.Item.ExternalId > B.Item.ExternalId ? 1 : 0))
    if (Ok.length === 0) return
    const Written = await Tx.insert(Products)
      .values(Ok.map(({ Item: I }) => ({ TenantId, Source, ExternalId: I.ExternalId, Name: I.Name, PriceMinor: BigInt(I.PriceMinor), CategoryId: I.CategoryId })))
      .onConflictDoUpdate({
        target: [Products.TenantId, Products.Source, Products.ExternalId],
        set: { Name: sql`excluded."Name"`, PriceMinor: sql`excluded."PriceMinor"`, CategoryId: sql`excluded."CategoryId"`, UpdatedAt: sql`now()` },
        setWhere: sql`(${Products.Name}, ${Products.PriceMinor}, ${Products.CategoryId}) IS DISTINCT FROM (excluded."Name", excluded."PriceMinor", excluded."CategoryId")`,
      })
      .returning({ Id: Products.Id, ExternalId: Products.ExternalId })
    const ById = new Map(Written.map((W) => [W.ExternalId, W.Id]))
    for (const V of Ok) {
      const Id = ById.get(V.Item.ExternalId) ?? Existing.get(V.Item.ExternalId)?.Id
      const Status = !ById.has(V.Item.ExternalId) ? "Unchanged" : Existing.has(V.Item.ExternalId) ? "Updated" : "Created"
      Results[V.Index] = { Index: V.Index, ExternalId: V.Item.ExternalId, Status, Id }
    }
    await EnqueueMany(Tx, TenantId, Written.map((W) => ({ Name: "Search.IndexProduct", Data: { ProductId: W.Id } })))
  })
  return Results
}
```

The route validates the envelope with `z.object({ Source: z.enum(["Erp", "Pos"]), Items: z.array(z.unknown()).min(1).max(500) })` behind `bodyLimit({ maxSize: 2 * 1024 * 1024 })` and takes `TenantId` from the API key. Items are written sorted by `ExternalId`, so two overlapping batches take row locks in the same order and wait instead of deadlocking. A row inserted by a concurrent sync between the lookup and the upsert is reported as `Created` though it was an update; the data is still correct. `EnqueueMany` writes nothing for an empty list.

Other stacks: Prisma has no conditional upsert for many rows; use `$executeRaw` with the same statement. Laravel `upsert()` rewrites unchanged rows; add the `IS DISTINCT FROM` condition in raw SQL when side effects depend on it.

## Verify

- [ ] `[M]` Sending the same 500-item batch twice leaves 500 rows and the second response is all `Unchanged`.
- [ ] `[M]` A batch with one invalid item and one foreign `CategoryId` applies the rest and reports both failures by index.
- [ ] `[M]` The query log for a 500-item batch shows a constant number of statements (no per-item query).
- [ ] `[S]` A field edited in the app (`Notes`) survives a sync of the same product.
- [ ] `[S]` Only created or updated items produce outbox rows.

## Pitfalls

- **Calling the single-create service in a loop** → 500 × N queries and a 30 s request → set-based lookups and one upsert.
- **Plain `INSERT` without the external key** → duplicates on every retry → unique `("TenantId", "Source", "ExternalId")` and upsert.
- **One failing item rolls back the batch** → integrations stall on one bad row → per-item validation before the write, per-item results.

## Related

`backend/workflows/bulk-operations.md` · `backend/data/unique-business-keys.md` · `backend/reliability/idempotency.md` · `backend/auth/api-keys.md` · `quality/performance/round-trips.md`
