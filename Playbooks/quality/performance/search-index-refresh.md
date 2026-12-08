# Keeping search indexes fresh

- **Situation:** "I edited the product but search still shows the old name", a deleted customer still appears in search, search sync falls hours behind after a bulk import, Meilisearch or Typesense drifted from the database, a full reindex that takes the search down, Postgres full-text search slowing as writes grow, "how stale may search be".
- **Skip when:** choosing the search technology, Arabic folding and ranking (`backend/data/search.md`, `backend/data/full-text-search-postgres.md`); a plain `SearchText` generated column on the same row, which is always fresh; trigram query speed (`quality/performance/trigram-search-performance.md`). The outbox mechanics are `architecture/events-side-effects.md`.
- **Decision:** a search index is a disposable copy with a written freshness target (default: 95% of changes searchable within 10 s, all within 2 minutes): changes reach it through outbox rows written in the source transaction, the sync worker re-reads the current rows by id in batches and upserts or deletes them (so duplicate and out-of-order events converge), bulk changes trigger a batched reindex instead of one event per row, full rebuilds build a new index and swap it atomically, and a nightly drift check compares counts and versions per tenant and repairs the difference. Targets and batch sizes are defaults when the project has none; tenant filtering, deletion propagation and Postgres as the source of truth are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Postgres search with columns rebuilt by jobs: outbox-driven refresh, deletes propagated, results re-checked against Postgres |
| Standard | External engine or a `SearchDocuments` table: batched sync worker, lag metric and alert, bulk reindex path, rebuild with swap |
| Advanced | Millions of documents, many tenants: nightly drift check per tenant, per-tenant reindex, partitioned sync workers |

## Rules

### Minimum — always, never cut

- The change and its outbox row (`Topic` `SearchSync`, `AggregateId` = entity id) commit in one transaction; never a call to the engine from the request handler.
- The worker indexes the row as it is now (re-read by id with the tenant filter), never the event's payload; a missing or soft-deleted row becomes a delete in the index.
- Deletes, soft deletes, tenant removal and permission-relevant changes (a product hidden from a branch, a customer moved to another owner) are outbox events like any edit.
- Search results return ids; the app loads the rows from Postgres with the tenant and permission filters before showing them, so a stale index entry can never show data the user may not see.
- Indexed documents contain only the fields used for search and display (name, code, folded text, `TenantId`, `Version`); never cost prices, national ids, notes or tokens.
- After a user saves, the screen they land on reads from Postgres, not from search (`backend/data/read-your-writes.md`).

### Standard — adds

- The sync worker takes up to 1,000 pending ids per batch, dedupes them, re-reads them in one query, and sends one bulk upsert and one bulk delete to the engine; one batch in flight per index partition, so two workers never write two versions of one document out of order.
- Bulk changes (imports, price updates over 1,000 rows, migrations) skip per-row events: after its last chunk the job calls `Enqueue(Tx, TenantId, "ReindexTenant", { Entity }, "Reindex:" + TenantId + ":" + Entity)` (`backend/reliability/background-jobs.md`) on a pg-boss queue with policy `stately`, so at most one reindex per tenant and entity is queued; never a permanent `DedupeKey`, which would block every later reindex. The reindex walks the tenant's rows in keyset batches, then re-syncs the ids whose `UpdatedAt` is after its own start, so a batch read before a live edit cannot leave the older version in the index.
- Lag is a metric: age of the oldest pending `SearchSync` row, and the engine's queued task count; alert when the oldest row is older than the "all within" target (default 2 minutes) for 5 minutes.
- When the engine is down, writes continue and outbox rows accumulate; search shows a "results may be incomplete" notice or falls back to the Postgres trigram query; on recovery the backlog drains in batches.
- Full rebuild: create a new index (`products_v2`), fill it from Postgres in keyset batches while the worker applies live changes to both old and new, compare counts, then swap atomically (Meilisearch `POST /swap-indexes`, Typesense alias update); the old index is deleted after a day.
- Postgres GIN indexes on write-heavy tables: inserts go to the GIN pending list until vacuum or `gin_pending_list_limit` (4 MB default) flushes it, and a long pending list slows searches; keep autovacuum frequent on those tables, or call `gin_clean_pending_list` from the sync job after large batches.

### Advanced — adds

- Nightly drift check per tenant: document count in the engine vs rows in Postgres, plus 200 random ids with `Version` compared; any difference is repaired by re-enqueueing those ids, and a difference above 0.1% triggers a tenant reindex.
- Sync workers partitioned by `hash(Id) % N` so throughput scales without reordering one document's updates.
- Per-tenant reindex on demand (after a fold change or support request), rate-limited and run in the batch window (`quality/performance/cron-batch-windows.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Product renamed, user searches 3 s later | Outbox row committed with the rename; worker batch picks it up within the freshness target; the product page itself shows the new name immediately (read from Postgres) |
| Product deleted while its update event is still pending | Worker re-reads, finds it deleted, sends a delete; the stale update never resurrects it |
| Update events for v5 and v6 processed by two workers at once | Cannot happen inside one partition (one batch in flight); a reindex batch that read v5 may land after the live worker sent v6, so the reindex ends by re-syncing ids with `UpdatedAt` after its start, and the index ends at v6 |
| Import of 80,000 products | One `ReindexTenant` row after the import; reindex in batches of 1,000; ordinary edits from other tenants keep their normal lag |
| Engine down for 30 minutes | Outbox rows accumulate, lag alert fires, search shows the fallback; after recovery the backlog drains in batches without overloading the engine |
| Attacker in tenant B searches for tenant A's product names | Every engine query carries the tenant filter (or a per-tenant search key issued by the backend); ids returned are re-loaded with `TenantId` from the session; tenant A's rows never appear |
| Customer's access to a branch removed, search still has the branch's orders | Permission change emits a reindex of the affected ids; until it runs, the Postgres re-check drops those results |
| Data at 100×: 20M documents, 300 changes/s at peak | Batches of 1,000 every few seconds per partition; engine receives bulk calls, not 300 single calls a second; lag stays within 10 s; nightly drift check samples instead of comparing every row |
| Twice / parallel: the same `ReindexTenant` requested by an import and an admin at once | Singleton key `Reindex:<TenantId>:Products` on a `stately` queue keeps one queued job; the second request is a no-op; a request while a reindex runs queues exactly one more |
| Fold function changes (`NameKeyV2` to a new version) | Full rebuild into a new index with the new fold, swap, then delete the old; search never serves a half-rebuilt index |

## Example — Standard, Bun + Drizzle + Meilisearch

```ts
export async function SyncProducts(TenantId: string, RawIds: string[]) {
  const Ids = [...new Set(RawIds)].slice(0, 1_000)
  if (Ids.length === 0) return
  const Rows = await db.select({ Id: Products.Id, Name: Products.Name, NameKey: Products.NameKey, Sku: Products.Sku, Version: Products.Version })
    .from(Products)
    .where(and(eq(Products.TenantId, TenantId), inArray(Products.Id, Ids), NotDeleted(Products)))
  const Present = new Set(Rows.map((R) => R.Id))
  const Gone = Ids.filter((Id) => !Present.has(Id))
  const IndexNames = await ActiveIndexNames("products")
  for (const Name of IndexNames) {
    if (Rows.length) await Meili(`/indexes/${Name}/documents?primaryKey=Id`, "POST", Rows.map((R) => ({ ...R, TenantId })))
    if (Gone.length) await Meili(`/indexes/${Name}/documents/delete-batch`, "POST", Gone)
  }
}

async function Meili(Path: string, Method: "POST" | "PUT" | "DELETE", Body: unknown) {
  const Res = await fetch(`${Env.MEILI_URL}${Path}`, {
    method: Method,
    headers: { Authorization: `Bearer ${await GetSetting("Search.AdminKey")}`, "Content-Type": "application/json" },
    body: JSON.stringify(Body),
    signal: AbortSignal.timeout(10_000),
  })
  if (!Res.ok) throw new Error(`search sync failed: ${Res.status}`)
  return Res.json() as Promise<{ taskUid: number }>
}

export async function SwapProductIndex(NewName: string) {
  await Meili("/swap-indexes", "POST", [{ indexes: ["products", NewName] }])
}
```

`SyncProducts` is the handler of the `SearchSync` job, called with the ids collected from pending outbox rows for one tenant; it never trusts the event payload. `ActiveIndexNames` returns `["products"]`, or `["products", "products_v2"]` while a rebuild is running, so live changes reach both. Engine document ids are UUIDs, so they never collide across tenants. Meilisearch tasks are asynchronous: a periodic check of failed tasks re-enqueues their ids. The admin key comes from settings and is never logged; browsers get tenant tokens only. Swap and delete are admin operations run by the rebuild job.

Other stacks: Typesense uses `import` with `action=upsert` and collection aliases; Elasticsearch/OpenSearch use `_bulk` and index aliases; Postgres-only search replaces the engine call with an `UPDATE "Products" SET "SearchVector" = …` for the batch.

## Verify

- [ ] `[M]` Rename and delete a product: search reflects both within the target; the deleted one never reappears.
- [ ] `[M]` Searching from tenant B for a name that exists only in tenant A returns nothing (integration test against the engine).
- [ ] `[S]` Importing 10,000 rows creates one reindex outbox row, not 10,000 sync rows.
- [ ] `[S]` `search_sync_oldest_pending_seconds` is on the dashboard with its alert.
- [ ] `[S]` A rebuild with swap keeps search answering throughout (no empty results during the run).
- [ ] `[A]` Drift check report for last night: per-tenant counts match, sampled versions match.

## Pitfalls

- **Indexing the event payload** → out-of-order events leave stale documents → re-read the current row.
- **One engine call per changed row** → engine overwhelmed during imports → batches and a reindex path.
- **Rebuilding in place** → empty or half results during the rebuild → new index and swap.
- **Indexing private fields "in case"** → data exposed through search → only search and display fields.

## Related

`backend/data/search.md` · `backend/data/full-text-search-postgres.md` · `architecture/events-side-effects.md` · `architecture/cqrs-read-models.md` · `backend/reliability/background-jobs.md` · `backend/data/read-your-writes.md` · `quality/performance/trigram-search-performance.md`
