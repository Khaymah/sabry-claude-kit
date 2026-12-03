# Full-text search over documents

- **Situation:** searching long text: articles, help-center pages, ticket threads with their replies, notes, contracts, product descriptions; "title matches should come first", "search the ticket and its comments", phrase search, highlighted snippets, "one search box for customers, orders and tickets", "search got slow on a 2 MB document".
- **Skip when:** names, codes, phones or autocomplete: `backend/data/search.md` (trigram, ranking, the basic `simple` full-text column). Search by meaning: `ai/semantic-search.md`. Typo tolerance and facets at scale: the external engine of `backend/data/search.md` Advanced.
- **Decision:** each searchable document gets one stored `tsvector` built with the `simple` config from text folded by `NameKeyV2` (`domains/egypt/arabic-text-search.md`), fields weighted (`A` title, `B` summary or tags, `C` body, `D` children such as comments), body capped before indexing; queries use `websearch_to_tsquery('simple', …)` on the folded input, rank with `ts_rank_cd` inside a bounded candidate set, and build snippets only for the returned page. Weights, caps and limits are defaults when the project has none; the tenant filter, permission filter and HTML escaping of snippets are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One entity with long text: weighted generated `tsvector`, GIN index, tenant filter, page cap |
| Standard | Text from related rows (comments, tags), snippets, phrase search, a test list of Arabic queries |
| Advanced | One search box over many entity types, or ranking quality matters at millions of documents |

## Rules

### Minimum — always, never cut

- Build the vector from folded text: `setweight(to_tsvector('simple', "NameKeyV2"(coalesce("Title", ''))), 'A') || setweight(to_tsvector('simple', "NameKeyV2"(left(coalesce("Body", ''), 100000))), 'C')`. `simple` because Postgres ships no Arabic stemmer; the fold handles hamza, ya and ta marbuta.
- Fold the query with the TS `NameKeyV2` and pass it to `websearch_to_tsquery('simple', $1)` as a parameter; never `to_tsquery` on raw input (it raises syntax errors on `&`, `!`, `:`), never string-built SQL.
- Cap the indexed body (default 100,000 characters): a `tsvector` must stay under 1 MB and positions stop at 16,383, so a huge document makes the write fail instead of the search.
- Query input: 1–200 characters after trimming, else `400 VALIDATION_FAILED`; a query whose `tsquery` is empty (only stop characters or punctuation) returns an empty page, not every row.
- Every search query carries `TenantId`, the soft-delete filter and the caller's scope in SQL (`backend/auth/scoped-access.md`); results are paginated with `Limit ≤ 50` and an `Id` tiebreak.
- Snippets are plain text: escape HTML first, then wrap matched words in `<mark>`; never render `ts_headline` output or stored HTML as markup (`security/xss-user-content.md`).

### Standard — adds

- Text from other rows (a ticket's comments, a product's tags) cannot be in a generated column: keep a plain `SearchVector` column rebuilt by a job enqueued with `Enqueue` (`backend/reliability/background-jobs.md`) in the same transaction as any change to the parent or a child, with `SingletonKey` `Reindex:<EntityId>` on a queue created with `policy: "stately"` (one queued plus one running per key), so a burst of 50 comments rebuilds once or twice. Never an Outbox `DedupeKey` here: it is permanent, so only the first reindex would ever run.
- Ranking: `ts_rank_cd("SearchVector", Q, 32)` (normalised to 0–1) inside a candidate subquery capped at 1,000 matches, ordered by rank then `Id`. For very common words the cap returns the first 1,000 index hits, not the best 1,000; state that, and offer a date filter.
- Phrase search comes from quotes (`"عقد ايجار"` → `<->`) and exclusion from `-word`; both are what `websearch_to_tsquery` already parses.
- Snippets for the returned page only (≤ 50 rows): split the raw text into words, fold each with `NameKeyV2`, mark words whose fold equals a query term, keep a window of about 60 words starting 20 words before the first hit. `ts_headline` matches unfolded text, so it misses `أحمد` for the query `احمد`; use it only for English-only content.
- A shared list of real queries (hamza forms, diacritics, phrase, exclusion, mixed Arabic and English) runs against seeded documents in CI.

### Advanced — adds

- One search box over several entity types: a `SearchDocuments(TenantId, EntityType, EntityId, Title, SearchVector, UpdatedAt)` table fed by outbox jobs, unique `(TenantId, EntityType, EntityId)`; hits are re-checked against each entity's own permission query before returning (the same per-type loaders as the lists).
- Heavy-write tables: watch the GIN pending list (`gin_pending_list_limit`) and vacuum; ranking-heavy search at millions of documents moves to the external engine of `backend/data/search.md`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Query `احمد` in a body that says `أحمد` | Both folded to `احمد`; match, and the snippet marks `أحمد` |
| Query `"عقد ايجار" -تجاري` | Phrase match on adjacent words, documents containing `تجاري` excluded |
| Query `&&& !!` or only punctuation | `websearch_to_tsquery` gives an empty query: empty page, no error, no full scan |
| Word in the title and another document's body | Title hit (`A`) ranks first |
| Ticket comment added | Reindex job enqueued in the comment's transaction; visible in search after the job (seconds), and the ticket list itself is unchanged |
| A pasted 5 MB contract body | Stored in full; only the first 100,000 characters indexed; the write never fails with "string is too long for tsvector" |
| Document body contains `<script>` and matches the query | Snippet is escaped text with `<mark>` only around matched words |
| Attacker: tenant B searches a phrase that exists only in tenant A's documents | `TenantId` in the SQL: empty result; a direct `GET` of A's document id returns `404` |
| Agent without access to the Finance team's tickets searches "مرتب" | The scope filter is in the query: those tickets never appear, and page sizes stay correct |
| Data at 100×: 3M tickets, 30 searches/s, common word matching 1M rows | GIN bitmap scan into the 1,000-row candidate cap, rank only those, `Limit 20`, select `Id`, `Title` and the rank only; p95 under 200 ms, else add a date filter or move to Advanced |
| Twice / parallel: 50 comments on one ticket in a minute | `SingletonKey` `Reindex:<TicketId>` on a `stately` queue keeps one queued job; a comment during a running rebuild queues exactly one more, and the job reads current state, so the last run includes every comment |

## Example — Standard, Bun + Hono + Drizzle

```sql
ALTER TABLE "Posts" ADD COLUMN "SearchVector" tsvector GENERATED ALWAYS AS (
  setweight(to_tsvector('simple', "NameKeyV2"(coalesce("Title", ''))), 'A') ||
  setweight(to_tsvector('simple', "NameKeyV2"(coalesce("Summary", ''))), 'B') ||
  setweight(to_tsvector('simple', "NameKeyV2"(left(coalesce("Body", ''), 100000))), 'C')) STORED;
CREATE INDEX CONCURRENTLY "PostsSearch" ON "Posts" USING gin ("SearchVector");
```

```ts
const SearchInput = z.object({ Q: z.string().trim().min(1).max(200), Limit: z.coerce.number().int().min(1).max(50).default(20) })

export async function SearchPosts(TenantId: string, Input: z.infer<typeof SearchInput>) {
  const Folded = NameKeyV2(Input.Q)
  return db.execute<{ Id: string; Title: string; Rank: number }>(sql`
    SELECT C."Id", C."Title", ts_rank_cd(C."SearchVector", Q.Q, 32) AS "Rank"
    FROM websearch_to_tsquery('simple', ${Folded}) AS Q(Q),
    LATERAL (SELECT P."Id", P."Title", P."SearchVector" FROM "Posts" AS P
      WHERE P."TenantId" = ${TenantId} AND P."IsDeleted" = false AND P."SearchVector" @@ Q.Q
      LIMIT 1000) AS C
    ORDER BY "Rank" DESC, C."Id"
    LIMIT ${Input.Limit}`)
}

const EscapeHtml = (S: string) => S.replace(/[&<>"']/g, (Ch) => `&#${Ch.charCodeAt(0)};`)

export function Snippet(Raw: string, Query: string) {
  const Terms = new Set(NameKeyV2(Query).split(/[\s"\-]+/).filter(Boolean))
  const Tokens = Raw.slice(0, 100000).split(/([^\p{L}\p{N}\p{M}]+)/u)
  const IsHit = (T: string) => Terms.has(NameKeyV2(T))
  const Start = Math.max(0, Tokens.findIndex(IsHit) - 40)
  return Tokens.slice(Start, Start + 120).map((T) => IsHit(T) ? `<mark>${EscapeHtml(T)}</mark>` : EscapeHtml(T)).join("")
}
```

`NameKeyV2` (SQL and TS, with the shared fixture list) comes from `domains/egypt/arabic-text-search.md`; it is `IMMUTABLE`, so the generated column is allowed. The `CONCURRENTLY` index runs in the post-migrate script, not a migration file (`backend/data/migrations.md`). Adding a stored generated column rewrites the table under an exclusive lock: on a large existing table add a plain `SearchVector` column, fill it in batches (`backend/data/data-backfills.md`) and keep it current from the write path. `Snippet` runs only on the page's rows, splits on anything that is not a letter, digit or diacritic (so `أحمد،` and `<b>أحمد</b>` mark the word only; the tokens alternate word and separator, so 120 tokens is about 60 words), and cuts by tokens, never through a tag or an entity; its output is the only HTML the client renders.

Other stacks: Prisma `$queryRaw` with the same SQL; Laravel `whereRaw('"SearchVector" @@ websearch_to_tsquery(?, ?)', ['simple', $q])`.

## Verify

- [ ] `[M]` `EXPLAIN ANALYZE` on 1M rows shows a bitmap scan on `PostsSearch`, not a sequential scan.
- [ ] `[M]` Searching `<script>` text returns escaped snippets; `&&&` returns an empty page with `200`.
- [ ] `[M]` A tenant-B search never returns tenant-A documents with identical text.
- [ ] `[S]` A new comment's words are found after the reindex job; 50 comments enqueue one pending job.
- [ ] `[A]` A hit the user may not open is dropped by the per-type permission recheck.

## Pitfalls

- **`to_tsvector('english', …)` on Arabic text** → stems nothing useful, misses folded forms → `simple` on `NameKeyV2` text.
- **`ts_headline` on every match** → parses whole documents per row, seconds per query → snippets for the page only.
- **Ranking every match** → reads a million vectors → candidate cap or a narrower filter.
- **Rendering snippets as HTML from the database** → stored XSS → escape, then mark.

## Related

`backend/data/search.md` · `domains/egypt/arabic-text-search.md` · `ai/semantic-search.md` · `backend/auth/scoped-access.md` · `security/xss-user-content.md` · `backend/reliability/background-jobs.md` · `backend/api/pagination.md`
