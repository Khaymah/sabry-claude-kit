# Public tags, topic pages and site search

- **Situation:** tags and topics on a news site, blog or community (`/tags/الأهلي`, "more on this topic"), a search box on the public site, merging duplicate tags ("الاهلي" and "الأهلي", "Egypt" and "egypt"), tag pages with one article that Google calls thin, "the old tag link is 404 after we merged", "search shows drafts", zero-result searches, bots hammering the search page.
- **Skip when:** internal tags on records in a back office (`backend/data/tags-labels.md` owns the tag table, folding, limits and the merge statement; this file adds the public side); the search mechanics (`backend/data/full-text-search-postgres.md` for weighting, ranking and snippets); marketplace product search (`domains/marketplace/search-ranking.md`).
- **Decision:** public tags are the `Tags` rows of `tags-labels.md` with `Scope = 'Content'`, a per-language `Slug` and a `PublishedCount` that counts only publicly visible articles; a tag page is indexable only from 3 published articles, otherwise `noindex, follow` and absent from the sitemap; merging or renaming a tag writes `TagRedirects(TenantId, Language, OldSlug, TagId)` so every old URL answers a single-hop `301`; site search runs only over `PublicPost` (`blog-news-publishing.md`), returns at most 10 pages of 20 ranked results from a bounded candidate set, is always `noindex`, rate-limited, and logs folded queries without user identity for zero-result review. Thresholds, limits and codes are defaults when the project has none; the owner's SEO rules win. Tenant filter, the public condition in every query and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Tags on articles, tag pages, a search box over published articles |
| Standard | Many tags and editors: tag governance, merges with redirects, thin-page rules, search logs, related articles |
| Advanced | Large archive (1M+ articles) or heavy search traffic: external engine fed by the outbox, synonyms, semantic related content |

## Rules

### Minimum — always, never cut

- Tag pages and search use the single public condition (`PublicPost` of `domains/content/blog-news-publishing.md`); a draft, scheduled, taken-down or other tenant's article never appears in a tag list, a count, a search result or a snippet.
- Tag names fold with `NameKeyV2` (`domains/egypt/arabic-text-search.md`), so `الأهلي`, `الاهلي` and `الأهلى` resolve to one tag; slugs follow the slug rules of `domains/content/cms-publishing.md` and are unique per `(TenantId, Language, Slug)`.
- Search input 2–100 characters after trimming → else `400 VALIDATION_FAILED`; folded and passed as a parameter to `websearch_to_tsquery('simple', …)`, never concatenated.
- Search result pages send `noindex, follow`, are disallowed in `robots.txt`, and never appear in the sitemap; a crawler following search links does not create indexable pages.
- Results are capped: `Page` 1–10, `Limit` 20, ranked inside a candidate set of at most 1,000 matches; page 11 → `400 VALIDATION_FAILED`.
- Snippets are escaped plain text with `<mark>` added after escaping (`backend/data/full-text-search-postgres.md`).

### Standard — adds

- Only editors with `Tags.Manage` create tags; writers pick from autocomplete (folded prefix, top 10); a new tag request by a writer is queued, so typo tags never go public.
- `PublishedCount` moves in the publish, unpublish, takedown and tag-change transactions by the rows actually linked or unlinked (`backend/data/denormalised-counters.md`), and a nightly reconcile recounts.
- Tag page indexing: `PublishedCount >= 3` → indexable and in the sitemap with `lastmod` of its newest article; below → `noindex, follow`, still reachable; `0` → `404` unless the owner keeps it as an evergreen landing page.
- Merge (`tags-labels.md` merge statement) plus: insert `TagRedirects` for the source slug, repoint existing redirects that targeted the source, delete the source, recompute the target's count, purge both pages; all in one transaction, audited.
- Renaming a tag changes its slug only when the editor asks; the old slug goes to `TagRedirects`; a new tag that takes an old slug deletes that redirect (same rules as post slugs).
- Link table `PostTags(TenantId, TagId, PostId, PublishedAt)` with primary key `(TenantId, TagId, PostId)` (the link shape of `tags-labels.md`); tag pages are keyset-paged by `(PublishedAt DESC, PostId DESC)` through the index `(TenantId, TagId, PublishedAt DESC, PostId DESC)`, with `PublishedAt` copied onto the link row at publish.
- Search logs: `SearchQueries(TenantId, QueryKey, Day, Results, Count)` upserted per folded query per Cairo day with no user id or IP; a weekly report lists the top zero-result queries for editors (new tags, synonyms, articles to write).
- "Related articles": same tags weighted by tag rarity, newest first, top 5, computed at publish and cached on the article; never a live query per page view.
- Rate limit search per IP (default 30 per minute → `429 RATE_LIMITED`); anonymous result pages cached at the CDN for 60 seconds by normalised query.

### Advanced — adds

- Meilisearch or OpenSearch fed from the outbox on publish, unpublish and tag change (`backend/data/search.md`); the public condition is reapplied by re-fetching the result ids from Postgres before rendering.
- Synonym sets managed by editors (`عربية` ↔ `سيارة`, `Egypt` ↔ `مصر`) applied at query time, versioned.
- Semantic "related" by embeddings (`ai/semantic-search.md`), mixed with tag overlap, still filtered by the public condition.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Writer types "الاهلى" while tag "الأهلي" exists | Autocomplete shows "الأهلي" (same `NameKeyV2`); no second tag |
| Tags "Egypt" and "مصر" are merged into "مصر" | Links moved without duplicates, `/tags/egypt` answers `301` to `/tags/مصر`; earlier redirects to `egypt` now point to `مصر` directly |
| Tag with 1 published article and 4 drafts | `PublishedCount = 1`: page is `noindex, follow`, not in the sitemap; drafts never listed |
| Article in 5 tags is unpublished | All 5 counts −1 in the unpublish transaction; tag pages drop it at once |
| Search for `"عقد ايجار" -قديم` | Phrase plus exclusion parsed by `websearch_to_tsquery` on the folded input |
| Search for `a`, or a 2,000-character string | `400 VALIDATION_FAILED` (`too_small` / `too_big`) before any query |
| Search request for page 50 | `400 VALIDATION_FAILED`: at most 10 pages; the UI suggests a narrower query or date filter |
| Attacker: search term matches a draft title or another tenant's article | Not returned: the public condition and tenant are inside the query, not applied afterwards |
| Bot crawls `/search?q=` with millions of random terms | `noindex` and `robots.txt` keep them out of Google; per-IP limit and CDN cache keep the database load flat |
| Data at 100×: 2M articles, 40k tags, tag page of a big topic | Link index `(TenantId, TagId, PublishedAt DESC, PostId DESC)` serves 20 rows by index; no `count(*)` (stored count); search ranks within 1,000 candidates by the GIN index |
| Twice / parallel: two editors merge the same pair in opposite directions | Both lock the two tag rows in id order; the second finds its source gone → `404 TAG_NOT_FOUND`; no links lost |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function MergeTags(Ctx: TCtx, FromId: string, IntoId: string) {
  if (FromId === IntoId) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "IntoId", Code: "same_tag" }])
  return Db.transaction(async (Tx) => {
    const Pair = await Tx.select({ Id: Tags.Id, Slug: Tags.Slug, Language: Tags.Language }).from(Tags)
      .where(and(eq(Tags.TenantId, Ctx.TenantId), eq(Tags.Scope, "Content"), inArray(Tags.Id, [FromId, IntoId]))).orderBy(Tags.Id).for("update")
    const From = Pair.find((T) => T.Id === FromId)
    if (!From || !Pair.some((T) => T.Id === IntoId)) throw new AppError("TAG_NOT_FOUND", 404)
    await Tx.execute(sql`
      INSERT INTO "PostTags" ("TenantId", "PostId", "TagId", "PublishedAt")
      SELECT "TenantId", "PostId", ${IntoId}, "PublishedAt" FROM "PostTags" WHERE "TenantId" = ${Ctx.TenantId} AND "TagId" = ${FromId}
      ON CONFLICT ("TenantId", "TagId", "PostId") DO NOTHING`)
    await Tx.delete(PostTags).where(and(eq(PostTags.TenantId, Ctx.TenantId), eq(PostTags.TagId, FromId)))
    await Tx.update(TagRedirects).set({ TagId: IntoId }).where(and(eq(TagRedirects.TenantId, Ctx.TenantId), eq(TagRedirects.TagId, FromId)))
    await Tx.insert(TagRedirects).values({ TenantId: Ctx.TenantId, Language: From.Language, OldSlug: From.Slug, TagId: IntoId })
      .onConflictDoUpdate({ target: [TagRedirects.TenantId, TagRedirects.Language, TagRedirects.OldSlug], set: { TagId: IntoId } })
    await Tx.delete(Tags).where(and(eq(Tags.TenantId, Ctx.TenantId), eq(Tags.Id, FromId)))
    await Tx.execute(sql`
      UPDATE "Tags" SET "PublishedCount" = (
        SELECT count(*) FROM "PostTags" L JOIN "Posts" A ON A."TenantId" = L."TenantId" AND A."Id" = L."PostId"
        WHERE L."TenantId" = ${Ctx.TenantId} AND L."TagId" = ${IntoId} AND A."Status" = 'Published' AND A."PublishedRevisionId" IS NOT NULL AND A."PublishedAt" <= now() AND A."TakenDownAt" IS NULL)
      WHERE "TenantId" = ${Ctx.TenantId} AND "Id" = ${IntoId}`)
    await EnqueueMany(Tx, Ctx.TenantId, [{ Name: "Tags.AfterMerge", Data: { FromId, IntoId, OldSlug: From.Slug } }])
  })
}

export const TagPageRobots = (PublishedCount: number) => (PublishedCount >= 3 ? "index, follow" : "noindex, follow")
```

Both tag rows are locked in id order before anything moves, so a merge racing another merge or a tag edit waits; the recount runs as a later statement and sees every link committed before the lock (`backend/data/denormalised-counters.md`). The redirect lookup on a tag page miss is one indexed read on `(TenantId, Language, OldSlug)`, then a `301` built from the target tag's current slug, never a stored URL. The after-merge job purges both pages from the CDN, rebuilds the sitemap and writes the audit row with both names.

Other stacks: WordPress taxonomies need a redirect plugin for merged terms; the thin-page rule still applies to tag archives.

## Verify

- [ ] `[M]` A draft whose title matches the query is absent from search results and tag pages.
- [ ] `[M]` The search page HTML has `noindex` and `robots.txt` disallows `/search`.
- [ ] `[S]` After merging A into B, `/tags/a` returns one `301` to `/tags/b`, and B's count equals its published links.
- [ ] `[S]` A tag with two published articles renders `noindex, follow` and is not in the sitemap.
- [ ] `[S]` The weekly zero-result report contains folded queries and no user ids or IPs.
- [ ] `[A]` An unpublished article disappears from external-engine results within a minute and is never rendered meanwhile.

## Pitfalls

- **Free-typed tags by every writer** → "الاهلي", "الأهلي", "Al Ahly" as three thin pages → folded keys and editor-managed tags.
- **Indexable search result pages** → millions of junk URLs in Google, crawl budget wasted → `noindex` and `robots.txt`.
- **Counting all linked articles** → "12 articles" on a page that shows 7 → count published only.
- **Deleting a merged tag without a redirect** → backlinks and shares go 404 → `TagRedirects`.

## Related

`backend/data/tags-labels.md` · `backend/data/full-text-search-postgres.md` · `domains/egypt/arabic-text-search.md` · `frontend/seo-technical.md` · `domains/content/blog-news-publishing.md` · `domains/content/cms-publishing.md` · `backend/data/search.md` · `backend/reliability/rate-limit.md`
