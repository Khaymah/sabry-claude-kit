# HTTP revalidation with ETag

- **Situation:** a mobile app or SPA polls the same endpoint (catalog, menu, settings, price list) every few seconds, large responses that rarely change, "save bandwidth", `304 Not Modified`, `If-None-Match`, `Vary`, conditional updates with `If-Match`.
- **Skip when:** responses change on almost every request (feeds, live counters) or are tiny (under ~1 KB). `Cache-Control` basics, Redis and invalidation: `backend/reliability/caching.md`. Static files: `quality/performance/cdn-static-assets.md`.
- **Decision:** read-mostly GET endpoints return an ETag built from a cheap version source (a record's `Version`, a per-tenant `CatalogVersion` counter) plus everything else that changes the body (permissions version, locale); the version is read before the body and after authorization, a matching `If-None-Match` returns `304` with no body before the payload is loaded, and per-user responses stay `private, no-cache`.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Hash of the built body as ETag on large read-mostly responses (saves bytes only) |
| Standard | Polling clients or responses > 50 KB: version-based ETag checked before loading |
| Advanced | Public content behind a CDN; `If-Match` on writes for API clients |

## Rules

### Minimum — always, never cut

- Authorization and the tenant filter run before any ETag comparison; a resource the caller can't see is `404`, never `304`.
- Responses with user or tenant data: `Cache-Control: private, no-cache` plus `ETag`. Never `public` on a response that depends on `Authorization` or a cookie.
- The ETag covers every input that changes the body: tenant, record or collection version, the caller's `PermissionsVersion`, locale, API version.
- `Vary` lists each request header that changes the body (`Accept-Language`, `Authorization`); Nginx adds `Accept-Encoding` with `gzip_vary on`.
- `304` carries the same `ETag` and `Cache-Control` and no body.
- `If-None-Match` longer than 1 KB is ignored (full `200`); it is never parsed into a query.

### Standard — adds

- The version comes from one indexed read (`SELECT "Version"` on the row, or a per-tenant counter), not from `max("UpdatedAt")` + `count(*)` over a large list.
- The version is read before the body (or in the same snapshot); a tag newer than its body would pin a stale copy on the client.
- Collection writes bump the counter in the same transaction (`UPDATE "Tenants" SET "CatalogVersion" = "CatalogVersion" + 1`); hard deletes included.
- Comparison is weak (`W/` stripped): Nginx turns a strong ETag weak when it gzips the response.
- Clients store and resend the ETag (TanStack Query / fetch with `If-None-Match`, mobile HTTP cache enabled).

### Advanced — adds

- Public, anonymous content: `public, max-age=60, stale-while-revalidate=600` with the ETag, so the CDN revalidates.
- API clients updating records send `If-Match: <ETag>`; a mismatch returns `412 PRECONDITION_FAILED` (or the project's `409 EDIT_CONFLICT` contract, `backend/data/concurrency.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| 5,000 app clients poll a 400 KB catalog every 30 s (~167 req/s) | `304` with an empty body: ~67 MB/s of egress drops to headers only; the database sees one primary-key read per request |
| Product price changed between two polls | The write bumped `CatalogVersion`, the tag differs, the next poll gets `200` with the new body |
| Same URL with `Accept-Language: ar` then `en` | Locale is in the tag and `Vary: Accept-Language` is set; the Arabic body is never revalidated for an English client |
| User's role changed so cost prices are hidden | `PermissionsVersion` changed the tag; the old tag gets `200` with the restricted body |
| Attacker sends `If-None-Match` for tenant B's catalog with tenant A's token | The version is read for the session's tenant only; tenant B's resource id → `404`, never `304` |
| `If-None-Match` header of 10 KB or garbage | Ignored, full `200`; the request is not rejected and nothing is logged verbatim |
| Nginx gzips the JSON | Client sends `W/"c42-p7-ar"`; weak comparison matches and returns `304` |
| Twice / parallel: catalog updated while a GET builds its body | Version read first: the client may get the new body with the old tag and simply refetch once; the reverse order would hide the update until the next change |
| Data at 100×: catalog of 50,000 products | The tag stays O(1) from the counter row; `max`/`count` over 50,000 rows per poll is never used |
| Counter row bumped by 30 admin edits per second | Fine at that rate; above it, see `quality/performance/hot-rows-contention.md` |

## Example — Standard, Bun + Hono + Drizzle

```ts
const MatchesTag = (Header: string | undefined, Tag: string) =>
  !!Header && Header.length <= 1024 && Header.split(",").some((T) => {
    const Clean = T.trim().replace(/^W\//, "")
    return Clean === Tag || Clean === "*"
  })

app.get("/v1/catalog", RequireAuth, async (c) => {
  const { TenantId, PermissionsVersion } = c.get("Auth")
  const Locale = c.req.header("Accept-Language")?.toLowerCase().startsWith("en") ? "en" : "ar"
  const [Row] = await db.select({ Version: Tenants.CatalogVersion }).from(Tenants).where(eq(Tenants.Id, TenantId))
  if (!Row) throw new AppError("NOT_FOUND", 404)
  const Tag = `"c${Row.Version}-p${PermissionsVersion}-${Locale}"`
  c.header("ETag", Tag)
  c.header("Cache-Control", "private, no-cache")
  c.header("Vary", "Accept-Language, Authorization")
  if (MatchesTag(c.req.header("If-None-Match"), Tag)) return c.body(null, 304)
  return c.json(await LoadCatalogView(TenantId, Locale))
})

export async function UpdateProductPrice(TenantId: string, ProductId: string, PriceMinor: bigint) {
  await db.transaction(async (Tx) => {
    const [Row] = await Tx.update(Products).set({ PriceMinor })
      .where(and(eq(Products.TenantId, TenantId), eq(Products.Id, ProductId)))
      .returning({ Id: Products.Id })
    if (!Row) throw new AppError("NOT_FOUND", 404)
    await Tx.update(Tenants).set({ CatalogVersion: sql`${Tenants.CatalogVersion} + 1` }).where(eq(Tenants.Id, TenantId))
  })
}
```

`LoadCatalogView` returns amounts as strings. The counter bump is the last statement, so the row lock is held for microseconds.

Other stacks: Express `res.status(304).end()` after the same check (disable its automatic body-hash ETag to avoid two tags); ASP.NET `EntityTagHeaderValue`; Laravel `response()->setEtag()` + `isNotModified($request)`.

## Verify

- [ ] `[M]` `curl -sI -H "Authorization: …" /v1/catalog` shows `ETag`, `Cache-Control: private, no-cache` and `Vary`; repeating with `If-None-Match` returns `304` and `Content-Length: 0`.
- [ ] `[M]` Tenant A's token with tenant B's resource id returns `404` with and without `If-None-Match`.
- [ ] `[S]` Query log on a `304`: exactly one query (the version read), no catalog query.
- [ ] `[S]` Changing a price, a role or the locale each produces a `200` on the next poll (test).
- [ ] `[S]` Benchmark: 1,000 polls with a matching tag vs without; bytes transferred and p95 recorded in the PR.
- [ ] `[A]` A stale `If-Match` on update returns the project's conflict status.

## Pitfalls

- **ETag from hashing the full body** → bandwidth saved but every poll still runs the full query → version-based tag checked first.
- **Tag without locale or permissions** → a client keeps a body built for another role → include every input.
- **`304` before authorization** → existence of other tenants' records leaks → authorize, then compare.

## Related

`backend/reliability/caching.md` · `quality/performance/payload-size-compression.md` · `frontend/data-fetching.md` · `backend/auth/sessions.md` · `backend/data/multi-tenancy.md`
