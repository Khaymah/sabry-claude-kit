# HTTP revalidation with ETag

- **Situation:** a mobile app or SPA polls the same endpoint (catalog, menu, settings, price list) every few seconds, large responses that rarely change, "save bandwidth", `304 Not Modified`, `If-None-Match` on lists and collections, `Vary`.
- **Skip when:** responses change on almost every request (feeds, live counters) or are tiny (under ~1 KB). `Cache-Control` basics, Redis and invalidation: `backend/reliability/caching.md`. Static files: `quality/performance/cdn-static-assets.md`. Single-record ETags, `If-Match` and `412`: `backend/api/conditional-requests.md` owns them; this file uses the same tag format for collections.
- **Decision:** polled read-mostly collections return an ETag in the same `"<Version>-<Lang>-<View>"` format as `backend/api/conditional-requests.md`, where `Version` is a per-tenant counter bumped in every write transaction (`CatalogVersion`) and `View` names the field set the caller may see; the version is read after authorization and before the body, a matching `If-None-Match` returns `304` with no body before the payload is loaded, and tenant or user data stays `private, no-cache`. The project's existing tag format and codes win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Hash of the built body as ETag on large read-mostly responses (saves bytes only) |
| Standard | Polling clients or responses > 50 KB: version-based ETag checked before loading |
| Advanced | Public anonymous content behind a CDN |

## Rules

### Minimum — always, never cut

- Authorization and the tenant filter run before any ETag comparison; a resource the caller can't see is `404`, never `304`.
- Responses with user or tenant data: `Cache-Control: private, no-cache` plus `ETag`. Never `public` on a response that depends on `Authorization` or a cookie.
- The ETag covers every input that changes the body: the collection version, language and `View` (the field set the caller may see: `full`, `basic`); the tenant comes from the session, so the tag never needs it. `Lang` is a supported locale (`ar`, `en`) picked by middleware from `Accept-Language`, never the raw header, so request text never reaches the `ETag` header.
- `Vary: Accept-Language, Authorization, Cookie` (each request header that changes the body); Nginx adds `Accept-Encoding` with `gzip_vary on`.
- `304` carries the same `ETag` and `Cache-Control` and no body.
- `If-None-Match` longer than 1 KB is ignored (full `200`); it is never parsed into a query.

### Standard — adds

- The version comes from one indexed read (`SELECT "Version"` on the row, or a per-tenant counter), not from `max("UpdatedAt")` + `count(*)` over a large list.
- The version is read before the body (or in the same snapshot); a tag newer than its body would pin a stale copy on the client.
- Collection writes bump the counter in the same transaction (`UPDATE "Tenants" SET "CatalogVersion" = "CatalogVersion" + 1`), as the last statement; hard deletes and background jobs (stock sync) included. A record write also bumps the record's own `Version`.
- Comparison is weak (`W/` stripped): Nginx turns a strong ETag weak when it gzips the response.
- Clients store and resend the ETag (TanStack Query / fetch with `If-None-Match`, mobile HTTP cache enabled).

### Advanced — adds

- Public, anonymous content: `public, max-age=60, stale-while-revalidate=600` with the ETag, so the CDN revalidates.
- Writes with `If-Match` follow `backend/api/conditional-requests.md` (`412`, or the project's `409 EDIT_CONFLICT` contract); this file adds nothing there.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 5,000 app clients poll a 400 KB catalog every 30 s (~167 req/s) | `304` with an empty body: ~67 MB/s of egress drops to headers only; the database sees one primary-key read per request |
| Product price changed between two polls | The write bumped `CatalogVersion`, the tag differs, the next poll gets `200` with the new body |
| Same URL with `Accept-Language: ar` then `en` | The language is in the tag and `Vary: Accept-Language` is set; the Arabic body is never revalidated for an English client |
| User's role changed so cost prices are hidden | `View` goes from `full` to `basic`, the tag differs; the old tag gets `200` with the restricted body |
| Attacker: tenant A's token, tenant B's current tag in `If-None-Match`, or B's product id | The catalog and version are always the session tenant's, so B's tag never matches; a B product id → `404`, never `304` |
| `If-None-Match` header of 10 KB or garbage | Ignored, full `200`; the request is not rejected and nothing is logged verbatim |
| Attacker sends an `Accept-Language` with quotes or CRLF, or an unknown locale | Middleware maps it to a supported locale (the project default when unknown); the tag stays like `"42-ar-full"`, no request text reaches any header |
| Nginx gzips the JSON | Client sends `W/"42-ar-full"`; weak comparison matches and returns `304` |
| Twice / parallel: catalog updated while a GET builds its body | Version read first: the client may get the new body with the old tag and simply refetch once; the reverse order would hide the update until the next change |
| Data at 100×: catalog of 50,000 products | The tag stays O(1) from the counter row; `max`/`count` over 50,000 rows per poll is never used |
| Counter row bumped by 30 admin edits per second | Fine at that rate; above it, see `quality/performance/hot-rows-contention.md` |

## Example — Standard, Bun + Hono + Drizzle

```ts
const MatchesTag = (Header: string | undefined, Tag: string) =>
  !!Header && Header.length <= 1024 && Header.split(",").slice(0, 20).some((T) => {
    const Clean = T.trim().replace(/^W\//, "")
    return Clean === Tag || Clean === "*"
  })

app.get("/v1/catalog", RequireAuth, async (c) => {
  const { TenantId } = c.get("Auth")
  const Lang = c.get("Lang")
  const View = HasPermission(c, "Products.ViewCost") ? "full" : "basic"
  const [Row] = await db.select({ Version: Tenants.CatalogVersion }).from(Tenants).where(eq(Tenants.Id, TenantId))
  if (!Row) throw new AppError("TENANT_NOT_FOUND", 404)
  const Tag = `"${Row.Version}-${Lang}-${View}"`
  c.header("ETag", Tag)
  c.header("Cache-Control", "private, no-cache")
  c.header("Vary", "Accept-Language, Authorization, Cookie")
  if (MatchesTag(c.req.header("If-None-Match"), Tag)) return c.body(null, 304)
  return c.json(await LoadCatalogView(TenantId, Lang, View))
})

export async function UpdateProductPrice(TenantId: string, ProductId: string, PriceMinor: bigint) {
  await db.transaction(async (Tx) => {
    const [Row] = await Tx.update(Products).set({ PriceMinor, Version: sql`${Products.Version} + 1` })
      .where(and(eq(Products.TenantId, TenantId), eq(Products.Id, ProductId)))
      .returning({ Id: Products.Id })
    if (!Row) throw new AppError("PRODUCT_NOT_FOUND", 404)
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
- [ ] `[A]` Public anonymous content through the CDN shows `cf-cache-status: REVALIDATED` (or the CDN's equivalent) after `max-age`.

## Pitfalls

- **ETag from hashing the full body** → bandwidth saved but every poll still runs the full query → version-based tag checked first.
- **Tag without locale or permissions** → a client keeps a body built for another role → include every input.
- **`304` before authorization** → existence of other tenants' records leaks → authorize, then compare.

## Related

`backend/api/conditional-requests.md` · `backend/reliability/caching.md` · `quality/performance/payload-size-compression.md` · `frontend/data-fetching.md` · `backend/auth/sessions.md` · `backend/data/multi-tenancy.md`
