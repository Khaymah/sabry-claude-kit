# Trigram search performance

- **Situation:** the `pg_trgm` search box got slow as the table grew, "searching محمد takes 3 seconds", `similarity()` ordering is slow, "should I use GIN or GiST", typo-tolerant name search, the index exists but `EXPLAIN` shows a sequential scan or millions of rows rechecked, search slow right after a big import.
- **Skip when:** the search design itself (the folded `SearchText` column, `NameKeyV2`, minimum length, phone and code lookups, ranking order): `backend/data/search.md`, which this file extends. Long text: `backend/data/full-text-search-postgres.md`. Typo tolerance and facets at millions of rows: the external engine of `backend/data/search.md` Advanced.
- **Decision:** trigram queries only use operators the index serves on the folded column (`LIKE '%…%'` for contains, `%` for typo-tolerant match) behind a tenant-leading index (`btree_gin` / `btree_gist`); contains search ranks by `similarity` inside a bounded candidate set (500) and says when it was truncated; typo-tolerant search matches words inside the name (`<%` word similarity, nearest first by `<<->` on a GiST index), runs only when contains found nothing, and is measured on the biggest tenant, because on millions of short, similar names no trigram index makes it cheap. Caps, thresholds and names are defaults when the project has none; the tenant filter, escaped input and the length bounds of `backend/data/search.md` are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Up to ~100k rows per tenant: GIN on `("TenantId", "SearchText" gin_trgm_ops)`, contains search, candidate cap |
| Standard | Hundreds of thousands to a few million rows: plan checked on production-sized data, typo search with `<%`, pending-list handling after imports |
| Advanced | Common-term queries on millions of rows: GiST KNN for fuzzy top-N, separate index per search mode, latency budget per query shape |

## Rules

### Minimum — always, never cut

- Query the stored folded column with the same fold as the index (`backend/data/search.md`); `lower(…)`, `unaccent(…)` or `NameKeyV2(…)` applied to the column in the query bypasses the index.
- The index leads with `TenantId` (`btree_gin` for GIN, `btree_gist` for GiST) and the query always filters by it; a partial index (`WHERE "DeletedAt" IS NULL`) is used only when the query repeats that exact predicate.
- User input is folded, cut to 100 characters, escaped for `LIKE` (`\`, `%`, `_`) and bound as a parameter. User input never reaches `~` / `~*` as a regular expression.
- Rank only a bounded set: `similarity()` in `ORDER BY` is computed for every matching row before the sort, so a common term ranks hundreds of thousands of rows. Cap candidates at 500 (`LIMIT 501` in a subquery), rank those, return `IsTruncated` so the UI asks for more letters. The cap bounds rows fetched and ranked, not the index work: a GIN bitmap scan reads every match's posting list first (PostgreSQL 16, 800k matches: 130 ms before the first row).
- Check once per database that `SELECT show_trgm('محمد')` returns trigrams: an empty array means the database's `LC_CTYPE` does not class Arabic letters as word characters and no Arabic text is indexed.

### Standard — adds

- Typo tolerance on multi-word names uses word similarity, `$Q <% "SearchText"` (indexed by GIN and GiST), threshold set per transaction: `set_config('pg_trgm.word_similarity_threshold', '0.6', true)`. Whole-string `%` compares the typo with the full name and misses it (`similarity('احمدد', 'احمد السيد احمد 12')` = 0.27). Never `WHERE word_similarity(a, b) > 0.6`, which no index serves.
- After a bulk import into a GIN-indexed table, run `VACUUM (ANALYZE)` on it (or `gin_clean_pending_list`): new entries wait in the GIN pending list (default 4 MB) that every search scans linearly until it is merged.
- A table with constant inserts and latency-sensitive search uses `WITH (fastupdate = off)` on the GIN index; inserts pay the cost instead of searches.
- New large tables: load first, build the GIN index after, with `maintenance_work_mem` raised for that session; live tables: `CREATE INDEX CONCURRENTLY`.
- Prove the plan on production-sized data: `Bitmap Index Scan` on the trigram index, and `Rows Removed by Index Recheck` small next to the rows returned.

### Advanced — adds

- Fuzzy "best 20 matches" uses `gist_trgm_ops` and `ORDER BY $Q <<-> "SearchText" LIMIT 20`: rows come in distance order without sorting every match, but on a 2M-row tenant of short Arabic names it still read about 25,000 index pages (240–340 ms, PostgreSQL 16), and the GiST index was 4× the GIN (383 MB vs 87 MB for 2.5M rows). GIN cannot order; keep GIN for contains.
- One index per search mode actually used; two trigram indexes on a write-heavy table double its write cost, so each must show `idx_scan` growth (`quality/performance/indexing-strategy.md`).
- Three-letter queries that match a large share of a big tenant (common Arabic prefixes such as `الم`) go to the fuzzy KNN path or a prefix index (`text_pattern_ops`, `LIKE 'q%'`) when measured slow.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Query of 1 or 2 characters | Empty result with a hint and no query; a 2-character contains pattern yields no trigram and would scan the whole index |
| `محمد` matches 40% of a 2M-row tenant | Contains: the planner scans until 501 matches (measured 3 ms), ranks them, `IsTruncated: true`; a bitmap plan would read all 800k index matches first (130 ms); fuzzy does not run because contains found rows |
| Database created with `LC_CTYPE = C` | `show_trgm('محمد')` is empty, Arabic searches find nothing or scan; caught by the startup check and fixed by creating the database with a UTF-8 ctype before go-live |
| Attacker: input `%_\` repeated, or a 10,000-character string | Escaped and cut to 100 characters after folding; matches those characters literally; never a regex, never a pattern that matches everything |
| Attacker: tenant B searches a name that exists only in tenant A | The tenant equality is inside the index condition: zero rows, never a row or a count from A |
| Typo `احمدد` for a customer named `احمد السيد` | Contains misses; the fuzzy path matches by word similarity (0.67 ≥ 0.6); whole-string `%` would not (0.27) |
| 300,000 customers imported, search slow for the next hour | Pending list scanned on every search; the import job ends with `VACUUM (ANALYZE) "Customers"` and search is back to normal |
| Query without `"DeletedAt" IS NULL` against a partial index | Index not usable, sequential scan; every search query goes through one builder that adds the predicate |
| 5KB product descriptions searched by trigram | Index several times the text size and weak similarity; long text moves to full-text (`backend/data/full-text-search-postgres.md`) |
| Data at 100×: 5M customers, 50 searches/s | Contains fetches and ranks at most 501 rows, but its index work grows with the match count; fuzzy costs hundreds of ms on a multi-million tenant (measured 240–340 ms at 2M), so it runs only as the fallback; past p95 300 ms on the measured shapes the tenant moves to the external engine of `backend/data/search.md` |
| Twice / parallel: search-as-you-type sends a request per keystroke | Client debounce 250 ms and abort of the superseded request (`frontend/search-as-you-type.md`); server rate limit per user; every request bounded by the candidate cap |

## Example — Standard, Bun + Drizzle

```sql
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS btree_gin;
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IdxCustomersSearchGin" ON "Customers" USING gin ("TenantId", "SearchText" gin_trgm_ops) WHERE "DeletedAt" IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IdxCustomersSearchKnn" ON "Customers" USING gist ("TenantId", "SearchText" gist_trgm_ops) WHERE "DeletedAt" IS NULL;
```

```ts
const CandidateCap = 500
const EscapeLike = (S: string) => S.replace(/[\\%_]/g, "\\$&")
const SearchKey = (Raw: string) => NameKeyV2(Raw.slice(0, 200)).slice(0, 100)

export async function SearchContains(TenantId: string, Raw: string, Limit: number) {
  const Q = SearchKey(Raw)
  if (Q.length < 3) return { Items: [], IsTruncated: false }
  const Candidates = db.select({ Id: Customers.Id, Name: Customers.Name, SearchText: Customers.SearchText })
    .from(Customers)
    .where(and(eq(Customers.TenantId, TenantId), isNull(Customers.DeletedAt), like(Customers.SearchText, `%${EscapeLike(Q)}%`)))
    .limit(CandidateCap + 1)
    .as("Candidates")
  const Rows = await db.select({ Id: Candidates.Id, Name: Candidates.Name, Found: sql<number>`count(*) OVER ()`.mapWith(Number) })
    .from(Candidates)
    .orderBy(sql`similarity(${Candidates.SearchText}, ${Q}) DESC`, Candidates.Id)
    .limit(Math.min(Math.max(Limit, 1), 50))
  return { Items: Rows.map(({ Id, Name }) => ({ Id, Name })), IsTruncated: (Rows[0]?.Found ?? 0) > CandidateCap }
}

export async function SearchFuzzy(TenantId: string, Raw: string) {
  const Q = SearchKey(Raw)
  if (Q.length < 3) return []
  return db.transaction(async (Tx) => {
    await Tx.execute(sql`SELECT set_config('pg_trgm.word_similarity_threshold', '0.6', true)`)
    return Tx.select({ Id: Customers.Id, Name: Customers.Name })
      .from(Customers)
      .where(and(eq(Customers.TenantId, TenantId), isNull(Customers.DeletedAt), sql`${Q} <% ${Customers.SearchText}`))
      .orderBy(sql`${Q} <<-> ${Customers.SearchText}`)
      .limit(20)
  })
}
```

`count(*) OVER ()` runs over the capped subquery before the outer `LIMIT`, so it tells whether more than 500 rows matched without counting the whole tenant. The caller runs `SearchFuzzy` only when `SearchContains` returned no items. `SearchFuzzy` orders by distance alone: adding `Id` as a second sort key turns the index-ordered scan into a sort; it returns a top 20, not a pageable list. The extensions go in a normal migration; each index is its own file in the online step of `devops/migrations-in-deploy.md` (`drizzle-kit migrate` runs pending files in one transaction, where `CONCURRENTLY` fails), followed by a check that `pg_index.indisvalid` is true, because `IF NOT EXISTS` also skips an invalid index; keep only the GiST index if the project uses only the fuzzy path.

Other stacks: Prisma and Laravel send the same SQL as raw parameterised queries; the index and operator rules do not change.

## Verify

- [ ] `[M]` `SELECT show_trgm('محمد')` returns a non-empty array on every environment.
- [ ] `[M]` Test: a 600-match seed returns 50 items and `IsTruncated: true`; tenant B's search never returns tenant A's row.
- [ ] `[S]` `EXPLAIN (ANALYZE, BUFFERS)` on a seed the size of the biggest tenant, for a common and a rare term: the trigram index or a limit-stopped scan, times recorded in the PR.
- [ ] `[S]` The import job's last step is `VACUUM (ANALYZE)` on the tables it loaded.
- [ ] `[A]` `SearchFuzzy` plan shows `Index Scan using IdxCustomersSearchKnn` with `Order By`; its buffers and time on the biggest tenant are within the latency budget.

## Pitfalls

- **`ORDER BY similarity(…) DESC LIMIT 20` over every match** → ranks the whole match set on common terms → candidate cap or GiST KNN.
- **`WHERE similarity(…) > 0.4`** → a function filter no index serves → the `<%` / `%` operator with a set threshold.
- **Whole-string `%` for typos in full names** → the typo never reaches the threshold → word similarity `<%`.
- **Folding inside the query (`NameKeyV2("Name") LIKE …`)** → sequential scan → stored folded column.
- **GIN on a table fed by a big import** → slow searches until the pending list is merged → vacuum after the import or `fastupdate = off`.

## Related

`backend/data/search.md` · `domains/egypt/arabic-text-search.md` · `backend/data/full-text-search-postgres.md` · `quality/performance/indexing-strategy.md` · `quality/performance/slow-query-triage.md` · `frontend/search-as-you-type.md`
