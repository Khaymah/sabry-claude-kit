# JSON columns performance

- **Situation:** `jsonb` columns for product attributes, custom fields, settings per tenant, provider webhook payloads, snapshots; "filter by a key inside the JSON", "the JSON column got slow", GIN indexes, updating one key of a document, big payloads in hot tables.
- **Skip when:** the data has fixed, known fields that are filtered or joined: use real columns from the start. What belongs in `jsonb`, schema versions, `null` handling, safe keys and concurrent key updates: `backend/data/jsonb-columns.md` owns them; this file covers indexes, size and query cost. Audit snapshots: `backend/data/audit-log.md`. Drafts: `backend/workflows/drafts-autosave.md`.
- **Decision:** `jsonb` holds data that is read and written as a whole; any key used in a `WHERE`, `JOIN`, `ORDER BY`, unique rule or report is promoted to a real column with a normal index; open-ended attribute filters use `@>` on a `jsonb_path_ops` GIN index next to the tenant filter; documents are shape- and size-capped at the edge, and large payloads live in a side table, not in hot rows. Caps and codes are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any `jsonb` column |
| Standard | Filtering on JSON keys, tables past ~100k rows, payloads over a few KB |
| Advanced | Tens of millions of rows, documents updated often, many dynamic filters |

## Rules

### Minimum — always, never cut

- `jsonb`, never `json` (no indexing, re-parsed on every read).
- Validated at the edge with Zod: known shape or a flat record, keys through `SafeKey` (`backend/data/jsonb-columns.md`: letters and digits, ≤ 40, no `__proto__`/`constructor`/`prototype`), max 30 keys, value length ≤ 200, serialized size ≤ 16 KB counted in bytes (Arabic is 2 bytes per letter) → `400 VALIDATION_FAILED` (default code when the project has none).
- Key names used in filters come from an allow-list; values are bound parameters; a key is never interpolated into a `->>` path or raw SQL.
- Money, ids and large integers inside JSON are strings: `JSON.parse` turns numbers above 2^53 into wrong floats.
- Lists never select the whole document; they select the extracted fields they show.
- Updating one key is one SQL statement (`"Attributes" || $1::jsonb` or `jsonb_set`), never read-modify-write in JS, which loses concurrent edits.

### Standard — adds

- A key filtered or sorted on a hot path becomes a column written by the app on save (or a generated column on a new table); adding a `STORED` generated column to a big existing table rewrites it, so big tables get a normal column plus a batched backfill (`backend/data/migrations.md`).
- Containment filters (`"Attributes" @> '{"Size":"XL"}'`) use a GIN index with `jsonb_path_ops` (smaller, faster for `@>`); it does not support `?` key-exists, which needs the default `jsonb_ops`.
- One known key filtered often: expression index `(("Attributes"->>'Color'))`, which also gives the planner statistics for that expression.
- Webhook and provider payloads (5–50 KB) go to a side table (`PaymentEvents`) keyed by the parent id; the hot table keeps a few extracted columns.
- Arrays of ids inside JSON (`TagIds`) that are filtered or joined become a join table.

### Advanced — adds

- Documents above ~2 KB are TOASTed: updating one key rewrites the whole value and its WAL; keys updated often move out to columns or a narrow table.
- GIN on very write-heavy tables: watch the pending list (`gin_pending_list_limit`) and insert latency; partial GIN on the live subset.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Filter `"Attributes"->>'Color' = 'red'` on 2M products, no index | `Seq Scan` ~1–2 s; promoted `Color` column with `(TenantId, Color)` index → `Index Scan` under 5 ms |
| Arbitrary attribute filters from a storefront facet panel | `@>` with a `jsonb_path_ops` GIN index plus `TenantId = $1`; `Bitmap Index Scan` in the plan |
| Query uses `?` (key exists) on a `jsonb_path_ops` index | Index unusable → rewritten as `@>` with the expected value, or a `jsonb_ops` index if key-exists is really needed |
| 2 MB JSON body for `Attributes`, or repeated calls each adding 30 new keys | Body limit or the 16 KB schema cap → `400 VALIDATION_FAILED`; the merged-document check in the `UPDATE` (≤ 30 keys, ≤ 16 KB) rejects the call that would pass either cap |
| Filter key `__proto__` or `Color') OR 1=1 --` | Not in the allow-list → 400; values are always bound parameters |
| Amount `12345678901234567` stored as a JSON number | Rejected by the schema (strings only for money and ids); never round-tripped through a float |
| Two admins edit different keys of the same product's attributes at once | Each runs `"Attributes" || $1::jsonb` in one `UPDATE`; both keys survive |
| Cross-tenant: containment search without the tenant filter | Every query adds `"TenantId" = $1`; tenant B's product id from tenant A's session → `404` |
| Sort by a JSON key that has no column | `400 VALIDATION_FAILED` until the key is promoted and indexed |
| Data at 100×: `Payments` with 1M rows × 50 KB payloads | Payloads in `PaymentEvents`; the `Payments` heap stays small and list queries read a few MB, not 50 GB |
| Twice / parallel: the same webhook payload stored twice | Unique `(TenantId, Provider, EventId)` on `PaymentEvents`; the second insert does nothing (`backend/reliability/idempotency.md`) |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Products = pgTable("Products", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull().references(() => Tenants.Id),
  Name: text("Name").notNull(),
  Color: text("Color"),
  Attributes: jsonb("Attributes").$type<Record<string, string>>().notNull().default({}),
}, (T) => [
  index("ProductsTenantColorIdx").on(T.TenantId, T.Color),
  index("ProductsAttributesGin").using("gin", T.Attributes.op("jsonb_path_ops")),
])

const FILTER_KEYS = ["Color", "Size", "Material"] as const
export const AttributesSchema = z.record(SafeKey, z.string().max(200))
  .refine((O) => Object.keys(O).length <= 30, "TOO_MANY_KEYS")
  .refine((O) => Buffer.byteLength(JSON.stringify(O)) <= 16_384, "TOO_LARGE")
export const FilterSchema = z.object({ Key: z.enum(FILTER_KEYS), Value: z.string().min(1).max(200) })

export const FindByAttribute = (TenantId: string, Key: (typeof FILTER_KEYS)[number], Value: string) =>
  db.select({ Id: Products.Id, Name: Products.Name })
    .from(Products)
    .where(and(eq(Products.TenantId, TenantId), sql`${Products.Attributes} @> ${JSON.stringify({ [Key]: Value })}::jsonb`))
    .orderBy(asc(Products.Id))
    .limit(50)

export async function SetAttributes(TenantId: string, ProductId: string, Changes: Record<string, string>) {
  const Valid = AttributesSchema.parse(Changes)
  const Merged = sql`(${Products.Attributes} || ${JSON.stringify(Valid)}::jsonb)`
  const [Row] = await db.update(Products)
    .set({ Attributes: Merged, ...("Color" in Valid ? { Color: Valid.Color } : {}) })
    .where(and(eq(Products.TenantId, TenantId), eq(Products.Id, ProductId),
      sql`(SELECT count(*) FROM jsonb_object_keys(${Merged})) <= 30 AND octet_length(${Merged}::text) <= 16384`))
    .returning({ Id: Products.Id })
  if (Row) return
  const Exists = await db.select({ Id: Products.Id }).from(Products).where(and(eq(Products.TenantId, TenantId), eq(Products.Id, ProductId))).limit(1)
  throw Exists.length ? new AppError("VALIDATION_FAILED", 400, [{ Field: "Attributes", Code: "too_big", Params: { MaxKeys: 30, MaxBytes: 16384 } }]) : new AppError("PRODUCT_NOT_FOUND", 404)
}
```

The caps are checked on the merged document inside the same `UPDATE`, so repeated calls of 30 new keys each can't grow a document past 30 keys or 16 KB, and two parallel calls can't both pass a check made on the old value. `Color` is written next to the JSON so the indexed column never drifts. `SafeKey` is the key schema from `backend/data/jsonb-columns.md`; with tenant-defined attributes, `FILTER_KEYS` becomes that tenant's `IsFilterable` definitions.

Other stacks: Prisma `Json` with `path`/`equals` filters and raw SQL for GIN; Laravel `whereJsonContains` (uses `@>` on Postgres); EF Core `ToJson()` owned types with promoted columns for filters.

## Verify

- [ ] `[M]` `EXPLAIN (ANALYZE, BUFFERS)` of `FindByAttribute` on 1M seeded products shows `Bitmap Index Scan on "ProductsAttributesGin"`, under 20 ms.
- [ ] `[M]` Posting a 17 KB attributes object returns 400; a key outside `FILTER_KEYS` in a filter returns 400.
- [ ] `[S]` Two parallel `SetAttributes` calls on different keys: both keys present afterwards (test).
- [ ] `[S]` `SELECT pg_size_pretty(pg_total_relation_size('"Payments"'))` before and after moving payloads to the side table.
- [ ] `[A]` Insert p95 on the GIN-indexed table measured at 10× write rate.

## Pitfalls

- **Filtering on `->>` without an index or column** → full scans as the table grows → promote the key.
- **Read the document, change a key in JS, write it back** → concurrent edits lost → one SQL merge.
- **Provider payloads on the main row** → every list query drags kilobytes per row → side table.

## Related

`backend/data/jsonb-columns.md` · `quality/performance/indexing-strategy.md` · `backend/data/migrations.md` · `backend/data/concurrency.md` · `backend/data/money.md` · `backend/reliability/idempotency.md`
