# Knowledge base (help center)

- **Situation:** a help center with articles in Arabic and English ("مركز المساعدة"), internal articles only agents see, suggesting articles while the customer types a ticket, agents inserting an article link in a reply, "was this helpful?" votes, "the customer found our internal refund procedure on Google", Arabic search that misses "استرجاع" when the article says "الاسترجاع", articles nobody updated for two years.
- **Skip when:** general blog or marketing pages (`domains/content/cms-publishing.md`), or a hosted help center (Zendesk Guide, Intercom Articles) owns the content. AI answers grounded on these articles: `ai/rag.md`.
- **Decision:** articles follow the draft-plus-immutable-revision model of `domains/content/cms-publishing.md` and add a `Visibility` of `Public` or `Internal` checked in every query by one helper (public search, public pages, sitemap, widget suggestions and the customer-facing AI read `Public` only); each language is its own article linked by `TranslationGroupId`; search is Postgres full text over `NameKeyV2`-folded text with the tenant and visibility filters inside the query; votes and search logs from unauthenticated visitors are rate-limited, deduplicated and stripped of personal data. Names and defaults apply when the project has none; the owner's rules win. Tenant filter, the visibility helper, sanitised HTML and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few public articles, one language, simple search |
| Standard | Arabic and English, internal articles, categories, deflection in the ticket form and widget, votes, search gaps |
| Advanced | Thousands of articles, several brands or help centers per tenant, audience-restricted articles (logged-in customers, plans), review cycles |

## Rules

### Minimum — always, never cut

- `KbArticles(TenantId, Id, TranslationGroupId, Language, Slug, CategoryId, Visibility, PublishedRevisionId, ReviewBy)` with revisions per `domains/content/cms-publishing.md`; unique `(TenantId, Language, Slug)`.
- One helper `PubliclyVisible(KbArticles)` (`Visibility = 'Public' AND PublishedRevisionId IS NOT NULL AND NOT IsDeleted`) is used by every unauthenticated path: page, search, sitemap, RSS, widget suggestions, the public AI bot. An internal or unpublished article requested publicly → `404`, same body as a missing slug.
- The public help center resolves the tenant from the host name (`domains/saas/white-label.md` custom domains), never from a query parameter.
- Article bodies are stored as editor source plus server-sanitised HTML (`security/xss-user-content.md`); agents with edit rights are still untrusted input.
- Search input at most 200 characters, page size 1–50 → else `400 VALIDATION_FAILED`.

### Standard — adds

- Search: a stored `tsvector` built from `NameKeyV2` text, title weighted `A`, body `C` (`backend/data/full-text-search-postgres.md`); the indexed text is the folded text plus a copy with a leading `ال`/`وال` removed from each word (`regexp_replace(Key, '(^|\s)(و?ال)(\S{2,})', '\1\3', 'g')`), because `NameKeyV2` keeps the article and the `simple` parser would never match "استرجاع" to "الاسترجاع"; queries through `websearch_to_tsquery('simple', NameKeyV2(input))`, with the tenant, language and visibility in the `WHERE`; snippets escaped.
- Agents search `Public` and `Internal`; customers and anonymous visitors `Public` only; the agent UI labels internal results and blocks inserting an internal article link into a public reply (`409 KB_ARTICLE_INTERNAL`).
- Deflection: the ticket form and chat widget call the public search as the customer types (debounced, at least 3 characters); a click on a suggestion followed by no ticket within 30 minutes counts as a deflection, measured per article.
- Votes: `KbVotes(TenantId, ArticleId, VisitorKey, Day, Helpful)` unique `(TenantId, ArticleId, VisitorKey, Day)` where `VisitorKey` is an HMAC of IP and user agent with a daily rotating key, so votes are deduplicated without storing IPs; per-IP limit 20 votes an hour → `429`. Counts are computed from rows.
- Search-gap log: queries with zero results are stored folded, with digit runs of 6+ and email-like tokens removed (customers type phone and order numbers), aggregated by day; raw queries are not kept.
- Translations: an English article without an Arabic version shows the English one with a language note; the `hreflang` pair is built from `TranslationGroupId` (`frontend/seo-technical.md`).
- `ReviewBy` (default 12 months after publish): a weekly job lists articles past review to their owner; an unreviewed article stays published.
- Renamed slugs keep a `301` from every old slug (`cms-publishing.md`); a deleted public article returns `410` for 90 days, then `404`.
- Public pages are cached with the tenant, language and revision id in the cache key; publishing purges that article's key (`backend/reliability/caching.md`).

### Advanced — adds

- Audience restrictions (`Audience = 'Customers'`, plan or organisation): pages require the customer session and the filter is part of the visibility helper.
- Several help centers per tenant (brands), each with its host and its article set.
- Article analytics per revision (views, deflections, votes), so an edit's effect is visible.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Anonymous request for the slug of an internal article | `404`, identical to a missing slug; absent from search, sitemap and widget suggestions |
| Agent inserts an internal article link into a public reply | `409 KB_ARTICLE_INTERNAL`; the reply is not sent |
| Search "استرجاع" when the article says "الاسترجاع والاستبدال" | Matches through the article-less copy in the vector; "الاسترجاع" matches too. Query words are ANDed, so "استرجاع الفلوس" needs both words in the article |
| Search input `"refund" & !:*` or 5,000 characters | `websearch_to_tsquery` handles the operators; over 200 characters → `400 VALIDATION_FAILED` |
| An editor pastes `<iframe src=…>` or `onclick` into an article | Removed by the sanitiser on save; the published HTML has neither |
| Customer types their phone number into the help search | The zero-results log stores the query with the digits removed |
| A bot sends 10,000 "not helpful" votes | Deduplicated per visitor key per day and limited per IP → `429`; counts barely move |
| Help center host for tenant A requested with `?tenant=B` | Parameter ignored; tenant A's articles only |
| Old articles imported with raw HTML and no revision | Migration sanitises and creates revision 1; anything the sanitiser changes is listed for review |
| Data at 100×: 20k articles, 500 searches/s across tenants | GIN index on the `tsvector`, tenant, language and visibility in the same `WHERE`, `LIMIT` 50 at most; `ts_headline` runs only on the returned page; public pages and popular queries served from cache keyed by tenant |
| Twice / parallel: "Publish" pressed twice | The guarded publish of `cms-publishing.md` creates one revision; the second returns it |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const PubliclyVisible = (T: typeof KbArticles) =>
  and(eq(T.Visibility, "Public"), isNotNull(T.PublishedRevisionId), eq(T.IsDeleted, false))

const SearchQuery = z.object({ Q: z.string().trim().min(2).max(200), Lang: z.enum(["ar", "en"]), Limit: z.coerce.number().int().min(1).max(50).default(10) })

HelpCenter.get("/search", async (C) => {
  const TenantId = C.get("HostTenantId")
  const { Q, Lang, Limit } = SearchQuery.parse(C.req.query())
  const Query = sql`websearch_to_tsquery('simple', ${NameKeyV2(Q)})`
  const Rows = await db.select({
    Slug: KbArticles.Slug, Title: KbRevisions.Title,
    Snippet: sql<string>`ts_headline('simple', ${KbRevisions.PlainText}, ${Query}, 'MaxFragments=1,MaxWords=25,MinWords=10')`,
  }).from(KbArticles)
    .innerJoin(KbRevisions, and(eq(KbRevisions.Id, KbArticles.PublishedRevisionId), eq(KbRevisions.TenantId, KbArticles.TenantId)))
    .where(and(eq(KbArticles.TenantId, TenantId), eq(KbArticles.Language, Lang), PubliclyVisible(KbArticles), sql`${KbArticles.SearchVector} @@ ${Query}`))
    .orderBy(sql`ts_rank_cd(${KbArticles.SearchVector}, ${Query}) DESC`, KbArticles.Id)
    .limit(Limit)
  if (Rows.length === 0) await LogSearchGap(TenantId, Lang, Q)
  return C.json({ Success: true, Data: Rows })
})
```

`ts_headline` runs only on the returned page, over `PlainText` (the revision's text without HTML), and the client renders the snippet as text with its own highlight, never as HTML. `HostTenantId` is set by the middleware that maps the request host to a tenant. `LogSearchGap` strips digit runs and email-like tokens, folds the query and upserts a daily counter row.

## Verify

- [ ] `[M]` Every public route uses `PubliclyVisible`; an internal slug returns `404` on the page, search and sitemap.
- [ ] `[S]` "استرجاع" finds an article titled "الاسترجاع والاستبدال".
- [ ] `[S]` 50 votes from one IP in an hour: at most 20 stored, the rest `429`.
- [ ] `[S]` The zero-results log never contains a 6+ digit run.
- [ ] `[A]` An audience-restricted article returns `404` to anonymous visitors and `200` to an eligible customer.

## Pitfalls

- **Internal articles filtered only in the public UI** → they leak through search, sitemap or the AI bot → one visibility helper on every public query.
- **Tenant from a query parameter on the public help center** → any tenant's articles under any brand → tenant from the host.
- **Logging raw search queries** → phone and order numbers in logs → strip and fold.

## Related

`domains/content/cms-publishing.md` · `backend/data/full-text-search-postgres.md` · `domains/egypt/arabic-text-search.md` · `security/xss-user-content.md` · `ai/rag.md` · `domains/support/macros-canned-replies.md`
