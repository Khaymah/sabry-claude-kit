# Semantic search and embeddings lifecycle

- **Situation:** "search by meaning", "similar products", "find duplicate tickets", "customers type it differently", embeddings for products, listings, tickets or FAQs, pgvector index choice, "we changed the embedding model", re-embedding millions of rows.
- **Skip when:** keyword search answers it (`backend/data/search.md`), or the task is answering questions from documents with chunks and citations (`ai/rag.md`, which this file complements with the lifecycle of the vectors).
- **Decision:** one `Embeddings` table in the same PostgreSQL with pgvector, keyed by `(TenantId, EntityType, EntityId, Model)` with a `ContentHash`; the tenant filter and the current model are in the `WHERE` of every vector query; results merge with keyword search; a model change is a backfill into new rows plus a config switch, never an in-place overwrite. Table names, limits and codes are defaults when the project has none; the project's existing search setup wins; tenant filtering is absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Up to ~100k vectors per tenant: exact scan with the tenant filter, hash-based re-embed, model stored per row |
| Standard | Production search: HNSW index per model, hybrid with keyword, background embedding jobs, model switch by backfill |
| Advanced | Millions of vectors or several models: `halfvec`, iterative scans, per-tenant partitions, recall monitoring |

## Rules

### Minimum — always, never cut

- Anthropic has no embeddings endpoint: the embedding provider (for example Voyage AI) is a config choice behind an `Embedder` adapter with the same timeout, retry and metering rules as `ai/llm-calls.md`. Model id and dimension come from config.
- Row shape: `TenantId`, `EntityType`, `EntityId`, `Model`, `ContentHash`, `Embedding vector(N)`, `UpdatedAt`; unique `("TenantId", "EntityType", "EntityId", "Model")`.
- Every vector query has `"TenantId" = $1 AND "Model" = $current` in the `WHERE`; never top-k globally then filter in code (`backend/data/multi-tenancy.md`). Soft-deleted or unpublished entities are excluded in the same query.
- Embed what the user searches by: title, category, key attributes and the normalised Arabic form (`domains/egypt/arabic-text-search.md`), not raw HTML or the whole record.
- Query input is validated: 2–500 code points; shorter → keyword search only, longer → `400 QUERY_TOO_LONG`. `limit` is capped at 50.
- Re-embed only when `ContentHash` changes; deleting an entity deletes its vectors in the same transaction.

### Standard — adds

- Embedding happens in a background job after the entity commits (outbox or job enqueue in the same transaction), batched (default 64 texts per provider call) with backoff on `429` (`backend/reliability/background-jobs.md`).
- Index: below ~100k rows per tenant, an exact scan on a btree `(TenantId, Model, EntityType)` is fast and exact; above, HNSW `vector_cosine_ops` as a partial index `WHERE "Model" = '<id>'`, built with `CREATE INDEX CONCURRENTLY` outside a transaction.
- Hybrid: vector top 50 and keyword top 50, merged by reciprocal rank fusion; exact codes, SKUs and phone numbers come from the keyword side.
- Model change: insert rows for the new model alongside the old (same table, new `Model`), backfill in a job, build its partial index, run the eval set (`ai/evals.md`), switch `Env.EmbeddingModel`, then delete the old rows in batches. A new dimension gets a new column or table, never a cast.
- At startup, compare the configured dimension with the column's; mismatch → refuse to start.

### Advanced — adds

- `halfvec` for dimensions above 2,000 (HNSW on `vector` stops at 2,000) or to halve memory; measure recall first.
- pgvector 0.8+: `SET LOCAL hnsw.iterative_scan = relaxed_order` and a raised `hnsw.ef_search` so a small tenant still gets k rows from a shared index; very large tenants get their own partition or partial index.
- Recall@10 against the exact scan on a sample, tracked after every model or index change.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Query `"ش"` (one letter) | Keyword prefix search only; no embedding call |
| Query of 3,000 characters | `400 QUERY_TOO_LONG` before any provider call |
| Tenant A's product is the closest vector to tenant B's query | Never returned: `TenantId` is in the SQL `WHERE`; test with duplicated content across tenants |
| Attacker passes `EntityType=Users` or another tenant's `EntityId` to "similar items" | `EntityType` validated against an allowlist; the seed entity is loaded with the tenant filter; missing → `404` |
| Product edited while the backfill runs | Upsert `ON CONFLICT … DO UPDATE … WHERE "Embeddings"."ContentHash" <> EXCLUDED."ContentHash"`; the newer hash wins, no stale overwrite |
| Product deleted after its embed job was queued | Job loads the entity with the tenant filter, finds nothing, exits; no orphan vector |
| Embedding provider returns `429` during a 2M-row backfill | Job backs off and resumes from its cursor; search keeps using the old model's rows until the switch |
| Twice / parallel: two backfill workers | Each claims a batch with `FOR UPDATE SKIP LOCKED` on a pending list; the unique key makes a double insert a no-op |
| Small tenant (300 items) shares an HNSW index with a tenant of 3M | Iterative scan (or the exact-scan path under the size threshold) returns the full k results |
| Data at 100×: 10M vectors, 50 searches/s | Partial HNSW per model, `ef_search` tuned for p95 < 100 ms, only `EntityId` and score selected, entities loaded by `inArray(Ids)` in one query |
| Configured dimension 1024, column `vector(1536)` | Service refuses to start with a clear error; no silent zero-padding |
| Old rows embedded without the Arabic normalisation | Hash includes the normaliser version, so they re-embed in the next backfill |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SimilarProducts(TenantId: string, Query: string, Limit = 20) {
  const Clean = CleanInput(Query, 500)
  if ([...Clean].length < 2) return KeywordSearch(TenantId, Clean, Limit)
  const [Vector] = await Embedder.Embed([NormalizeArabic(Clean)])
  const Literal = `[${Vector.join(",")}]`
  const Hits = await db.transaction(async (Tx) => {
    await Tx.execute(sql`SET LOCAL hnsw.iterative_scan = relaxed_order`)
    return Tx.execute<{ EntityId: string; Distance: number }>(sql`
      SELECT E."EntityId", E."Embedding" <=> ${Literal}::vector AS "Distance"
      FROM "Embeddings" AS E
      WHERE E."TenantId" = ${TenantId} AND E."Model" = ${Env.EmbeddingModel} AND E."EntityType" = 'Product'
      ORDER BY E."Embedding" <=> ${Literal}::vector
      LIMIT 50`)
  })
  const Keyword = await KeywordSearch(TenantId, Clean, 50)
  const Ranked = ReciprocalRankFusion([Hits.map((H) => H.EntityId), Keyword.map((K) => K.Id)]).slice(0, Math.min(Limit, 50))
  if (!Ranked.length) return []
  return db.select({ Id: Products.Id, Name: Products.Name, PriceMinor: Products.PriceMinor })
    .from(Products)
    .where(and(eq(Products.TenantId, TenantId), inArray(Products.Id, Ranked), eq(Products.IsPublished, true)))
}

export async function UpsertEmbedding(TenantId: string, EntityId: string, Text: string, Hash: string, Vector: number[]) {
  await db.insert(Embeddings).values({ TenantId, EntityType: "Product", EntityId, Model: Env.EmbeddingModel, ContentHash: Hash, Embedding: Vector })
    .onConflictDoUpdate({
      target: [Embeddings.TenantId, Embeddings.EntityType, Embeddings.EntityId, Embeddings.Model],
      set: { ContentHash: Hash, Embedding: Vector, UpdatedAt: new Date() },
      setWhere: sql`${Embeddings.ContentHash} <> excluded."ContentHash"`,
    })
}
```

Migration: `CREATE INDEX CONCURRENTLY "EmbeddingsHnswV3" ON "Embeddings" USING hnsw ("Embedding" vector_cosine_ops) WHERE "Model" = 'voyage-3'` (the literal is the model id from config at migration time). The final select keeps the RRF order in code. `CleanInput` and `NormalizeArabic` are the shared helpers from `ai/arabic-text.md` and `domains/egypt/arabic-text-search.md`.

Other stacks: Prisma needs `$queryRaw` for `<=>`; a hosted vector database only when Postgres measurably cannot serve it, and then the tenant id is a mandatory filter there too.

## Verify

- [ ] `[M]` Tenant B's query never returns tenant A's entity, even with identical text.
- [ ] `[M]` Editing a field that is not embedded makes no provider call.
- [ ] `[S]` `EXPLAIN` of the vector query uses the partial HNSW index for the current model.
- [ ] `[S]` A model switch drill: backfill, switch, delete old rows, with search answering throughout.
- [ ] `[A]` Recall@10 vs exact scan is recorded after each index or model change.

## Pitfalls

- **Comparing vectors from two models** → nonsense neighbours → `Model` in the `WHERE` and in the unique key.
- **Overwriting vectors in place on a model change** → mixed index mid-migration → new rows, then switch.
- **HNSW plus a selective tenant filter on pgvector < 0.8** → fewer than k results → iterative scan or partial index.
- **`= ANY(${Ids})` with an array in `sql`** → broken parameter expansion → `inArray`.
- **Embedding on the request path** → slow saves when the provider lags → job after commit.

## Related

`ai/rag.md` · `backend/data/search.md` · `domains/egypt/arabic-text-search.md` · `domains/marketplace/search-ranking.md` · `backend/reliability/background-jobs.md` · `ai/llm-calls.md` · `ai/evals.md` · `backend/data/multi-tenancy.md`
