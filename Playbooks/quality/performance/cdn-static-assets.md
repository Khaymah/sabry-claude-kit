# CDN and static assets

- **Situation:** putting Cloudflare or another CDN in front of the VPS, `_next/static` caching, fonts, "users see the old version after deploy", `ChunkLoadError` after a deploy, CDN "cache everything" rules, product images on a CDN, tenant custom domains.
- **Skip when:** an internal tool with a handful of users on a LAN. HTTP revalidation of API responses: `quality/performance/http-caching-etag.md`. Private files: `backend/files/signed-urls-storage.md`.
- **Decision:** files with a content hash in the name are served `public, max-age=31536000, immutable` from the CDN; HTML and unhashed files are `no-cache`; API and authenticated responses are `private` and bypass the CDN cache (`no-store` by default, `no-cache` + ETag where `quality/performance/http-caching-etag.md` designs revalidation); deploys keep the previous builds' hashed assets available; the CDN never caches a response that sets a cookie or depends on the user. The project's CDN and retention numbers win; never caching per-user responses at the edge is absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any public web app: correct headers from Nginx or Next.js |
| Standard | Production with a CDN; Arabic fonts; product images |
| Advanced | Custom tenant domains, cached public HTML, origin locked to the CDN |

## Rules

### Minimum — always, never cut

- Hashed build output (`/_next/static/*`, Vite `/assets/*-<hash>.js`): `public, max-age=31536000, immutable`.
- HTML documents and unhashed files (`/`, `/robots.txt`, `/sw.js`): `no-cache` (revalidate every time).
- `/api/*` and every authenticated page: `Cache-Control: private, no-store` unless the route sets `private, no-cache` with an ETag on purpose; CDN rules exclude them explicitly, whatever "cache everything" says.
- A response with `Set-Cookie` is never cached at the edge.
- Replaced images get a new key (`products/<Id>/<Hash>.webp`), never an overwrite of a cached URL.
- Previous builds' hashed assets stay served for at least 7 days and at least the last 3 deploys, whichever keeps more; a user with the old HTML open never gets a 404 chunk.

### Standard — adds

- Fonts self-hosted as `woff2`, subset to Arabic + basic Latin (`next/font` with `subsets: ["arabic", "latin"]`), `font-display: swap`; only the above-the-fold weight is preloaded.
- Brotli or gzip on text assets at the edge; images, fonts (`woff2`) and archives are not recompressed.
- Static asset cache keys ignore the query string (or Nginx serves the file regardless), so `?v=random` can't bypass the cache.
- After a deploy only HTML is purged if HTML is edge-cached; hashed assets never need a purge.
- Monitor the hit ratio; static assets stay above 95% `HIT`.

### Advanced — adds

- Public marketing or product pages: `public, s-maxage=60, stale-while-revalidate=600`, purged on publish.
- Tenant custom domains: the cache key includes `Host`.
- Origin accepts traffic only from the CDN (firewall on the CDN's ranges, or a tunnel), so the CDN's WAF and limits can't be bypassed.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Deploy swaps `page-3f2a.js` for `page-9c1b.js` while a user has the old HTML open | The old chunk is still on disk/bucket → `200`; no `ChunkLoadError`, no forced reload |
| CDN "cache everything" rule and a dashboard page showing the user's name | Never cached: the page sends `private, no-store` and the rule excludes authenticated paths; `cf-cache-status` is `BYPASS` or `DYNAMIC`, never `HIT` |
| `/api/me` behind the CDN | `private, no-store` → never cached at the edge; user A's response is never served to user B |
| Attacker requests `/_next/static/app.js?v=<random>` 10,000 times a second | A cache rule drops the query string from the key for `/_next/static/*`: all `HIT`, origin load flat (most CDNs, Cloudflare included, keep the query string in the key by default, so the rule is required) |
| Two tenants on custom domains with the same `/logo.png` path | Cache key includes `Host`; tenant A's logo never appears on tenant B's domain |
| Product photo replaced by the admin | New object key and URL; pages that still reference the old URL keep working until they refresh |
| Full Arabic font file (~400 KB) | Subset `woff2` ~60–90 KB per weight; LCP text not blocked (`swap`) |
| Data at 100×: 1M page views a day, ~1.5 MB of static assets per first visit | ≥ 95% served by the CDN; origin bandwidth for assets under 5% |
| Twice / parallel: two deploys ten minutes apart, or the first deploy after 3 quiet weeks | The last 3 builds' files are kept by their file lists whatever their age; only files older than 7 days and in none of them are deleted |
| Origin IP leaked, attacker skips the CDN | Advanced: origin firewall drops non-CDN traffic; otherwise Nginx rate limits still apply (`devops/nginx-tls.md`) |

## Example — Standard, Nginx + Next.js on a VPS

```nginx
location /_next/static/ {
  alias /srv/app/shared/next-static/;
  add_header Cache-Control "public, max-age=31536000, immutable" always;
  access_log off;
}

location /api/ {
  proxy_pass http://127.0.0.1:3000;
}

location / {
  proxy_pass http://127.0.0.1:3000;
}
```

```bash
set -euo pipefail
S=/srv/app/shared
B=$(cat .next/BUILD_ID)
rsync -rl .next/static/ "$S/next-static/"
mkdir -p "$S/builds"
(cd .next/static && find . -type f | sort) > "$S/builds/$B.txt"
ls -1t "$S/builds"/*.txt | tail -n +4 | xargs -r rm --
sort -u "$S/builds"/*.txt > "$S/keep.txt"
(cd "$S/next-static" && find . -type f -mtime +7 | sort | comm -23 - "$S/keep.txt" | xargs -r -d '\n' rm --)
```

The deploy step copies new hashed files next to the old ones (no `--delete`), writes the build's file list, keeps the lists of the last 3 builds, and deletes only files that are older than 7 days and in none of those 3 builds. Pruning by age alone would delete the previous build at the first deploy after a quiet week, while users still have its HTML open. The prune runs only in the deploy script, never from cron. `next start` already sends `immutable` for `/_next/static`; serving them from Nginx keeps old chunks alive across deploys and takes the load off Node.

```ts
export const NoStoreApi: MiddlewareHandler = async (c, next) => {
  await next()
  if (!c.res.headers.has("Cache-Control")) c.header("Cache-Control", "private, no-store")
}
```

`NoStoreApi` gives every API response `private, no-store` unless the route set its own header (the ETag routes set `private, no-cache`); Nginx passes it through rather than overwriting it.

Other stacks: Vite builds hash into `/assets/`, same rules; Laravel `mix()`/Vite manifest; on Vercel or Netlify the platform handles hashed asset retention.

## Verify

- [ ] `[M]` `curl -sI https://site/_next/static/chunks/<file>.js` shows `max-age=31536000, immutable`; `curl -sI https://site/` shows `no-cache`; `/api/me` shows `private, no-store`.
- [ ] `[M]` After a deploy, a chunk URL from the previous build still returns 200.
- [ ] `[S]` `cf-cache-status` (or the CDN's header) is `HIT` on the second request for a static asset and `BYPASS` or `DYNAMIC` (never `HIT`) for `/api/*`.
- [ ] `[S]` Lighthouse on the home page: font transfer under 100 KB per weight; total static transfer recorded.
- [ ] `[S]` CDN analytics: static hit ratio ≥ 95% over a week.
- [ ] `[A]` A request to the origin IP from outside the CDN is refused.

## Pitfalls

- **`rsync --delete` or replacing `.next` in place** → old chunks vanish, open tabs break → keep previous builds.
- **"Cache everything" page rule on the whole domain** → logged-in pages served to strangers → exclude API and auth paths, honour `private`.
- **Same URL for a replaced image with a long `max-age`** → users see the old photo for a year → new key per upload.

## Related

`backend/reliability/caching.md` · `quality/performance/image-optimization.md` · `quality/performance/frontend-bundle-size.md` · `devops/nginx-tls.md` · `devops/deploy-zero-downtime.md` · `frontend/seo-technical.md`
