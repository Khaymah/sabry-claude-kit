# Marketplace search ranking

- **Situation:** ordering marketplace search results: text relevance plus business rules (in stock first, vendor quality, rating, sales), sponsored or promoted listings, Arabic and Franco-Arabic queries ("ايفون", "iphone", "موبايل" vs "تليفون"), "why is this product first", "out-of-stock products at the top", "ads look like normal results".
- **Skip when:** the basic mechanics are the problem (Arabic normalisation, trigram and full-text indexes, when to move to Meilisearch): `backend/data/search.md` owns those. This file is only about what ranks above what.
- **Decision:** ranking is one versioned scoring function: hard eligibility filters first (approved, live, vendor active, in tenant), then text relevance as the base, multiplied by bounded business boosts; sponsored results are a separate, labelled, capped set merged into fixed slots, never mixed into the organic score, so paying cannot reorder organic results.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Relevance plus in-stock first and hidden ineligible listings |
| Standard | Bounded boosts (rating, sales, vendor quality), Arabic synonyms and Franco transliteration, sponsored slots, ranking tests |
| Advanced | Learning-to-rank from clicks, personalisation, A/B tests on ranking versions, ad auctions |

## Rules

### Minimum — always, never cut

- Eligibility is a filter, not a score: only listings with an approved live revision, an approved non-suspended vendor (`domains/marketplace/vendor-onboarding.md`), and the current tenant; a boost can never resurrect an ineligible listing.
- Out-of-stock listings rank after all in-stock ones (or are hidden, per owner rule); stock comes from the same source as checkout, refreshed through the outbox.
- The final `ORDER BY` ends with `Id` so pages are stable; pagination is a cursor over the score and id (`backend/api/pagination.md`).
- Normalisation and indexes from `backend/data/search.md`; the tenant filter is inside the query. The query is 2–100 chars after normalisation; the search endpoint is rate limited per IP.

### Standard — adds

- Score = `Relevance × (1 + Σ bounded boosts)`, each boost capped (e.g. rating ≤ +0.3, sales velocity ≤ +0.3, vendor quality ≤ +0.2, fresh listing ≤ +0.1); weights stored in a `RankingVersions` row, never scattered in code.
- Rating boost uses the Bayesian score from `domains/marketplace/reviews-ratings.md`, so few reviews don't dominate; sales velocity uses the last 30 days, log-scaled, so one viral product doesn't bury a category.
- Vendor quality boost (low cancellation and dispute rates, on-time shipping) and penalty for vendors with high dispute rates (`domains/marketplace/disputes.md`).
- Arabic synonyms and Egyptian variants are a stored table applied to the query (`موبايل`↔`جوال`↔`تليفون`, `لاب`↔`لابتوب`), plus brand transliteration pairs (`ايفون`↔`iphone`, `سامسونج`↔`samsung`) and Franco-Arabic spellings (Arabic in Latin letters and digits: `sama3a`↔`سماعة`, `shanta`↔`شنطة`); maintained by staff, versioned, tested.
- Sponsored: a separate query of eligible campaigns that match the query, at most K results (default 2 per page) in fixed positions (1 and 5), each labelled `Sponsored` in the response; a listing that appears sponsored is not repeated in the organic list on the same page.
- Sponsored clicks charge the campaign budget idempotently per `(ImpressionId)`; the impression id is issued by the server when the slot is served, stored with campaign, tenant and a 30-minute expiry, and a click charges only an existing, unexpired, unclicked impression (per-user and per-IP click caps on top), so a competitor cannot drain a budget with invented ids; budgets are decremented by a guarded update `WHERE "RemainingMinor" >= $cost`; an exhausted campaign stops showing on the next query.
- Ranking changes ship as a new version with a test set of real queries and expected top results (Arabic, English, Franco, misspellings); a version that drops a must-have result fails the test.
- Explain endpoint for staff: for a query and listing, return each factor and its contribution.

### Advanced — adds

- Learning-to-rank from click and purchase logs, trained offline, served as a new ranking version; the bounded-boost version remains the fallback.
- Personalisation (recent categories, location for delivery time) applied as another bounded boost; never for prices.
- A/B tests assign users to ranking versions deterministically by user id hash; results compared on conversion, not clicks only.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Query `ايفون` with listings titled `iPhone 15` | Transliteration pair expands the query; the listing matches with the same base relevance as `iphone` |
| Query `موبايل سامسونج` with titles using `جوال` | Synonym table expands `موبايل`; matched listings ranked by relevance and boosts |
| Exact-title match with no sales vs a loosely matching best-seller | Bounded boosts keep the exact match ahead; boosts cannot multiply relevance more than the cap |
| Listing with one 5-star review vs 500 reviews at 4.7 | Bayesian rating ranks the 500-review listing higher |
| Product goes out of stock between page 1 and page 2 | Cursor still stable; the item may appear on page 1 only; no duplicates across pages |
| Sponsored listing also ranks 3rd organically | Shown once, in the sponsored slot with the label; organic list skips it on that page |
| Campaign budget runs out mid-day | Guarded decrement fails; campaign stops serving; no negative budget |
| Vendor suspended | Disappears from organic and sponsored results on the next query via the eligibility filter |
| Query of one Arabic letter or only spaces | Rejected per `backend/data/search.md`; no full scan |
| Bot posts sponsored clicks with made-up or replayed impression ids | Unknown or expired id → no charge, `404`; replay of a real one → no second charge |
| Data at 100×: 10M listings, 500 queries per second | Eligibility and stock as indexed columns or engine filters; at most 1,000 trigram candidates per query from the GiST index; boosts precomputed per listing nightly into a `RankSignals` row; scoring is arithmetic on stored values; past this size or latency, move to the engine of `backend/data/search.md` |
| Twice / parallel: the same sponsored click sent twice (double tap, retry) | One charge per `ImpressionId` (unique); the second returns the redirect without charging |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SearchListings(TenantId: string, Query: string, Cursor: TCursor | null, V: TRankingVersion) {
  const Terms = ExpandQuery(NormaliseArabic(Query), V.SynonymSetId)
  const Score = sql`similarity(L."SearchText", ${Terms}) * (1
    + LEAST(S."BayesRating" * ${V.RatingWeight}, ${V.RatingCap})
    + LEAST(S."SalesLog" * ${V.SalesWeight}, ${V.SalesCap})
    + LEAST(S."VendorQuality" * ${V.VendorWeight}, ${V.VendorCap}))`
  return db.execute<{ Id: string; InStock: number; Score: number }>(sql`
    SELECT * FROM (
      SELECT L."Id", L."InStock"::int AS "InStock", ${Score} AS "Score"
      FROM (
        SELECT L."Id", L."InStock", L."SearchText" FROM "Listings" L
        JOIN "Vendors" Vd ON Vd."Id" = L."VendorId" AND Vd."TenantId" = L."TenantId"
        WHERE L."TenantId" = ${TenantId} AND L."Status" = 'Live' AND Vd."Status" = 'Approved' AND L."SearchText" % ${Terms}
        ORDER BY L."SearchText" <-> ${Terms} LIMIT 1000
      ) L JOIN "RankSignals" S ON S."ListingId" = L."Id"
    ) C
    ${Cursor ? sql`WHERE (C."InStock", C."Score", C."Id") < (${Cursor.InStock}, ${Cursor.Score}::float8, ${Cursor.Id}::uuid)` : sql``}
    ORDER BY C."InStock" DESC, C."Score" DESC, C."Id" DESC
    LIMIT 20`)
}
```

The inner query takes at most 1,000 nearest trigram candidates through a GiST index `("TenantId", "SearchText" gist_trgm_ops)` (needs `btree_gist` for the uuid column), so a common word on 10M listings never sorts 100k rows per request; boosts re-rank only those. The cursor condition is added only when a cursor exists, its fields are validated at the edge (integer `InStock`, finite `Score`, uuid `Id`) so a forged cursor is `400`, not a 500, and it carries the score exactly as the database returned it. Weights and caps come from the active `RankingVersions` row, so a ranking change is data plus a test run, not a deploy. Sponsored results come from a separate query and are merged into fixed slots by the handler.

Other stacks: on Meilisearch or Typesense, eligibility is a filter, boosts are stored numeric fields in custom ranking rules, and sponsored stays a separate query.

## Verify

- [ ] `[M]` A listing from a suspended vendor never appears, whatever its boosts.
- [ ] `[M]` Paging through 1,000 results returns each listing once.
- [ ] `[S]` The query test set (Arabic, English, Franco) keeps its expected top results for the active version.
- [ ] `[S]` Sponsored results are labelled, at most K per page, and not repeated organically.
- [ ] `[S]` Two clicks on one impression charge the budget once.
- [ ] `[A]` A/B assignment is stable for a user across sessions.

## Pitfalls

- **Unbounded boosts** → best-sellers win every query, relevance stops mattering → caps.
- **Sponsored as a score bonus** → paid listings disguised as organic, misleading to buyers → separate labelled slots.
- **Computing signals with joins per query** → slow search at scale → nightly `RankSignals`.

## Related

`backend/data/search.md` · `domains/marketplace/listing-moderation.md` · `domains/marketplace/reviews-ratings.md` · `domains/marketplace/vendor-onboarding.md` · `backend/api/pagination.md` · `backend/reliability/caching.md`
