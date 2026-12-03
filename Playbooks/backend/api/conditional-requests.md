# Conditional requests: ETag, If-None-Match, If-Match

- **Situation:** a mobile app re-downloading the same record on every screen, "save bandwidth", an API client that overwrote someone else's change, partners asking for `ETag` / `If-Match`, `304 Not Modified`, `412 Precondition Failed`.
- **Skip when:** the only client is the project's web app, which already sends a `Version` in the body and gets `409 EDIT_CONFLICT` (`backend/data/concurrency.md`); keep that and do not add a second mechanism.
- **Decision:** single-resource reads return a strong `ETag` built from the row's `Version` integer plus every input that changes the representation (language, field visibility); `If-None-Match` that matches returns `304` with no body; writes from API clients send `If-Match`, the `UPDATE` carries `"Version" = $v` in its `WHERE`, and a mismatch is `412`. Header policy and codes are defaults when the project has none; the lookup through the tenant filter before any precondition check is absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Not needed; `Version` in the body (`backend/data/concurrency.md`) |
| Standard | Mobile clients on slow networks: ETag and `304` on heavy single-resource reads |
| Advanced | Public or partner API: `If-Match` required on writes (`428` without it), list fingerprints |

## Rules

### Minimum — always, never cut

- The resource is loaded through the tenant and ownership filter first; not found or not yours is `404` whatever the precondition headers say, so a `304` or `412` never confirms that an id exists.
- Responses with tenant or user data are `Cache-Control: private, no-cache` with an ETag, never `public`.

### Standard — adds

- ETag = `"<Version>-<Lang>-<View>"` where `View` names the field set the caller may see (`full`, `basic`); two callers who see different fields never share a tag.
- Use the integer `Version`, never `UpdatedAt`: two writes in the same millisecond, or microseconds lost in JS, give the same tag for different data.
- `If-None-Match` is compared after stripping `W/` (Nginx `gzip` weakens strong ETags in transit) and supports a list of tags and `*`.
- `304` carries `ETag` and `Cache-Control`, no body.
- Hono's `etag()` middleware hashes the finished body: fine for bandwidth on static-like JSON, useless for `If-Match` and still pays the query and serialisation; prefer the version tag on data routes.

### Advanced — adds

- `PATCH`, `PUT` and `DELETE` on partner APIs require `If-Match`; missing → `428 PRECONDITION_REQUIRED`.
- `If-Match` is compared the same way (`W/` stripped, since our tag is semantic, not byte-level); the conditional `UPDATE … WHERE "Version" = $v` is the only check that counts; no row back → re-read through the tenant filter → `404` if gone, else `412 PRECONDITION_NOT_MET` with the current `ETag` header. The name differs on purpose from `409 PRECONDITION_FAILED`, which is a failed business precondition of a state change (`backend/workflows/state-machines.md`).
- Lists get a fingerprint only when it is cheap: `count(*)` and `max("Version")` over the same filter, served by an index; otherwise lists have no ETag.
- Header values are bounded (1 KB, 20 tags); longer headers are ignored, never parsed in a loop.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `GET /products/:Id` with `If-None-Match` equal to the current tag | `304`, empty body, same `ETag` |
| Attacker: `If-None-Match: *` on another tenant's product id | `404 PRODUCT_NOT_FOUND`, never `304` |
| Two partner clients `PATCH` with the same `If-Match: "7-en-full"` at once | One gets `200` with `ETag: "8-en-full"`; the other `412 PRECONDITION_NOT_MET` and the current tag |
| `If-Match: W/"7-en-full"` arriving after Nginx gzip | Treated as `"7-en-full"`; matches when the version is 7 |
| Same product read with `Accept-Language: ar` then `en` | Different tags (`"7-ar-full"`, `"7-en-full"`); the Arabic body is never served as a `304` to the English client |
| Manager (sees cost) and cashier (does not) share a device cache | Different `View` in the tag; the cashier never revalidates into the manager's body |
| Partner `PATCH` without `If-Match` | `428 PRECONDITION_REQUIRED` (Advanced); web routes keep body `Version` and `409` |
| `DELETE` with a stale `If-Match` | `412`, nothing deleted |
| Row changed by a background job (stock sync) | The job bumps `Version` too; any write path that skips the bump makes tags lie |
| `If-None-Match` with 500 tags or 50 KB | Ignored beyond the bounds; the full `200` is returned |
| Data at 100×: 800 product reads/s from the app | One primary-key lookup (`("TenantId", "Id")` index) of the view's columns; a matching tag returns `304` before JSON serialisation, so most reads send no body; p95 stays under 20 ms |
| Twice / parallel: the same `PATCH` with `If-Match` retried after a timeout | The retry gets `412` because the first one already bumped the version; the client re-reads and sees its own change |

## Example — Standard, Bun + Hono + Drizzle

```ts
const StripWeak = (Tag: string) => Tag.trim().replace(/^W\//, "")

export function TagMatches(Header: string | undefined, Tag: string) {
  if (!Header || Header.length > 1024) return false
  return Header.split(",").slice(0, 20).some((T) => T.trim() === "*" || StripWeak(T) === Tag)
}

const ETagFor = (Version: number, Lang: string, View: string) => `"${Version}-${Lang}-${View}"`

ProductsRoutes.get("/:Id", Auth, zValidator("param", IdParam, ValidationHook), async (c) => {
  const { Id } = c.req.valid("param")
  const View = HasPermission(c, "Products.ViewCost") ? "full" : "basic"
  const [Row] = await db.select(ProductColumns(View)).from(Products)
    .where(and(ForTenant(Products), eq(Products.Id, Id), NotDeleted(Products)))
  if (!Row) throw new AppError("PRODUCT_NOT_FOUND", 404)
  const Tag = ETagFor(Row.Version, c.get("Lang"), View)
  c.header("ETag", Tag)
  c.header("Cache-Control", "private, no-cache")
  c.header("Vary", "Accept-Language, Authorization, Cookie")
  if (TagMatches(c.req.header("If-None-Match"), Tag)) return c.body(null, 304)
  return c.json({ Success: true, Data: Row })
})

export async function UpdateProductIfMatch(Id: string, IfMatch: string, Changes: TProductChanges, Lang: string, View: string) {
  const Version = Number(/^"(\d{1,9})-/.exec(StripWeak(IfMatch))?.[1] ?? NaN)
  if (!Number.isInteger(Version)) throw new AppError("PRECONDITION_NOT_MET", 412)
  const [Row] = await db.update(Products)
    .set({ ...Changes, Version: sql`${Products.Version} + 1` })
    .where(and(ForTenant(Products), eq(Products.Id, Id), eq(Products.Version, Version), NotDeleted(Products)))
    .returning({ Version: Products.Version })
  if (Row) return ETagFor(Row.Version, Lang, View)
  const [Exists] = await db.select({ Version: Products.Version }).from(Products)
    .where(and(ForTenant(Products), eq(Products.Id, Id), NotDeleted(Products)))
  if (!Exists) throw new AppError("PRODUCT_NOT_FOUND", 404)
  throw new AppError("PRECONDITION_NOT_MET", 412, { CurrentETag: ETagFor(Exists.Version, Lang, View) })
}
```

The route sets the returned tag as `ETag` on the `200`, and copies `CurrentETag` into the `ETag` header on `412`.

## Verify

- [ ] `[S]` A second GET with the received ETag returns 304 with an empty body.
- [ ] `[S]` Another tenant's id with `If-None-Match: *` returns 404.
- [ ] `[S]` Changing `Accept-Language` or role changes the ETag.
- [ ] `[A]` Two parallel PATCHes with one ETag: exactly one 200 and one 412.
- [ ] `[A]` PATCH without `If-Match` on a partner route returns 428.

## Pitfalls

- **ETag from `UpdatedAt` in JS** → millisecond truncation, two versions share a tag → integer `Version`.
- **Checking `If-Match` in JS, then updating** → two writers both pass → the version in the `UPDATE`'s `WHERE`.
- **Precondition checked before the tenant lookup** → `304`/`412` reveal foreign ids → load scoped, then compare.
- **One tag for every language and role** → a cached body with hidden fields or the wrong language → tag includes them.

## Related

`backend/data/concurrency.md` · `backend/reliability/caching.md` · `backend/api/partial-updates.md` · `backend/auth/rbac.md` · `devops/nginx-tls.md`
