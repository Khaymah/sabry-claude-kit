# Cache layers end to end

- **Situation:** caches stacked on top of each other (browser, CDN, Nginx, in-process, Redis), "I changed the price and some users still see the old one", "which layer should cache this", purging after a deploy, a page cached for the wrong language or the wrong user.
- **Skip when:** only one cache exists or none was measured as needed. One cache's TTL, keys and invalidation: `backend/reliability/caching.md`; hot-key expiry storms: `quality/performance/cache-stampede.md`; ETags for polled lists: `quality/performance/http-caching-etag.md`.
- **Decision:** add layers from the database outward only as far as a measured need goes; every cached kind of data has one staleness budget the owner accepts (default: prices 60 s, catalog text 5 min), and the TTLs of every layer it passes through add up to no more than that budget. Invalidation runs inner to outer: commit, refresh or delete Redis keys, broadcast to in-process caches, then purge the CDN. Shared layers (CDN, Nginx) hold only anonymous public responses; each layer's key contains everything the response varies on (tenant, language, view, schema version). Budgets and TTLs are defaults when the project has its own; no per-user or per-tenant data in a shared HTTP cache is absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Correct `Cache-Control` per response, static assets at the CDN, no app cache |
| Standard | Redis plus an in-process layer for measured hot data, with a staleness budget and ordered invalidation |
| Advanced | Nginx micro-cache or CDN for anonymous public API responses, purge on change, per-layer hit-rate metrics |

## Rules

### Minimum — always, never cut

- Responses with user or tenant data: `Cache-Control: private, no-store` (or `private, no-cache` with an ETag); they never enter the CDN or Nginx cache.
- Write down the staleness budget per kind of data before adding a layer; worst-case staleness is the sum of the TTLs on its path.
- A layer is added only with a measured reason (endpoint, p95 or load before, target).
- Every layer keys on everything the response depends on; language goes in the URL or key, never inferred from an unkeyed header.

### Standard — adds

- Path for shared hot data: in-process LRU (1–5 s) → Redis (TTL within the budget) → database. In-process TTL is short because each instance invalidates on its own.
- Invalidation order after a write commits: set or delete the Redis keys, publish the key over Redis pub/sub or Postgres `NOTIFY` so every instance drops its in-process copy, then purge CDN paths. Purging outer first lets it refill from a stale inner layer.
- The writer stores the fresh value in Redis after commit (not only a delete), and readers refill with `SET … NX`, so a slow reader holding an older value can never overwrite it.
- Responses report which layer answered (`X-Cache` from Nginx, a `CacheLayer` field in logs) so staleness bugs can be traced.

### Advanced — adds

- Nginx micro-cache (1–5 s) only on anonymous public locations, bypassed and not stored when an `Authorization` header or session cookie is present; Nginx does not skip those on its own.
- CDN caching of public API responses only with versioned or purgeable URLs and the app's `Cache-Control: public, max-age=…`.
- Hit rate and age per layer as metrics; a layer under ~50% hit rate is a candidate for removal.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Price budget 60 s, but Redis TTL 300 s + LRU 5 s + CDN 60 s | Misconfigured: worst case 365 s; TTLs reduced to fit, or invalidation added on the paths that exceed it |
| CDN purged before the Redis key was deleted | CDN refetches, origin serves the old Redis value, CDN caches it again: fixed by inner-to-outer order |
| Arabic page served to an English user from the CDN | Language is in the URL (`/ar/…`, `/en/…`) or the cache key; `Vary: Accept-Language` only if the CDN honours it |
| Logged-in API response cached by Nginx because the app sent no `Cache-Control` | Prevented: app sends `private, no-store`, and the location has `proxy_no_cache` and `proxy_cache_bypass` on `$http_authorization` and the session cookie |
| Deploy changes the cached JSON shape | App key version bumped (`v4:` → `v5:`); public URLs versioned; old entries expire unused |
| Redis down | Redis errors are caught (`.catch(() => null)`): the in-process layer serves within its TTL, misses load from the database, no error page; a hot key under load uses the single-flight `Cached` of `quality/performance/cache-stampede.md` |
| Attacker: `X-Forwarded-Host: evil.example` poisons a cached page with absolute links | Absolute URLs come from configuration, never request headers, so the unkeyed header changes nothing |
| Attacker: random `?x=…` query strings to bypass the cache | Key built from an allow-list of parameters; unknown ones ignored for the key and rejected by validation |
| Attacker: tenant B requests tenant A's cached product | Keys include `TenantId`; the lookup misses and the tenant-filtered load returns `404` |
| Data at 100×: 20,000 req/s on public product pages | CDN and Nginx (`proxy_cache_lock on`) serve anonymous traffic; in-process LRU absorbs hot keys; the database sees about one load per key per Redis TTL per instance, or one across instances when the key goes through `Cached` (`quality/performance/cache-stampede.md`, Redis lock) |
| Twice / parallel: a write's invalidation races a slow reader that loaded the old row | The writer already stored the new value; the reader's `SET … NX` fails, and its in-process copy lives at most the 3 s L1 TTL |

## Example — Standard and Advanced, Bun + Redis + Nginx

```ts
const L1 = new LRUCache<string, { UpdatedAt: number; Value: IProductView }>({ max: 5_000, ttl: 3_000 })
const ProductKey = (TenantId: string, Id: string) => `v4:t:${TenantId}:product:${Id}`

export async function GetProduct(TenantId: string, Id: string) {
  const Key = ProductKey(TenantId, Id)
  const Local = L1.get(Key)
  if (Local) return Local.Value
  const Shared = await Redis.get(Key).catch(() => null)
  const Entry = Shared ? JSON.parse(Shared) : await LoadProductEntry(TenantId, Id)
  if (!Entry) return null
  if (!Shared) await Redis.set(Key, JSON.stringify(Entry), "EX", 50, "NX").catch(() => null)
  L1.set(Key, Entry)
  return Entry.Value
}

export async function RefreshProduct(TenantId: string, Id: string, Paths: string[]) {
  const Key = ProductKey(TenantId, Id)
  const Entry = await LoadProductEntry(TenantId, Id)
  if (Entry) await Redis.set(Key, JSON.stringify(Entry), "EX", 50)
  else await Redis.del(Key)
  await Redis.publish("CacheInvalidate", Key)
  if (Paths.length) await Cdn.Purge(Paths)
}

await Subscriber.subscribe("CacheInvalidate")
Subscriber.on("message", (_Channel: string, Key: string) => L1.delete(Key))
```

```nginx
location /api/v1/public/ {
  proxy_pass http://app;
  proxy_cache micro;
  proxy_cache_key "$scheme$host$uri?lang=$arg_lang&page=$arg_page";
  proxy_cache_lock on;
  proxy_cache_use_stale updating error timeout;
  proxy_no_cache $http_authorization $cookie_session;
  proxy_cache_bypass $http_authorization $cookie_session;
  add_header X-Cache $upstream_cache_status always;
}
```

`RefreshProduct` runs after the write commits (from the outbox handler of the product event), so it reads the committed row. `Subscriber` is a second Redis connection (a subscribed ioredis connection cannot send other commands). `$cookie_session` stands for the project's session cookie name. `proxy_cache_path … keys_zone=micro:10m` sits in the `http` block; the TTL comes from the app's `Cache-Control: public, max-age=5`, which Nginx honours, and a `private` or `no-store` response is never stored. `Cdn.Purge` is the CDN adapter. LRU 3 s + Redis 50 s + Nginx 5 s = 58 s stays inside the 60 s price budget; a CDN in front would need its TTL inside the remaining 2 s or a purge.

Other stacks: the same order with any CDN; Cloudflare purges by URL or tag through its API.

## Verify

- [ ] `[M]` Every tenant or user endpoint returns `Cache-Control: private`.
- [ ] `[S]` For each cached kind, the sum of TTLs on its path is at most its written budget.
- [ ] `[S]` After a price update, all instances and the CDN show the new price within the budget (test with two instances).
- [ ] `[A]` A request with `Authorization` to a micro-cached location shows `X-Cache: BYPASS`, never `HIT`.

## Pitfalls

- **Adding layers without summing TTLs** → staleness far beyond what the owner accepted → one budget per kind of data.
- **Purging outer layers first** → the CDN refills from stale Redis → inner to outer.
- **Trusting Nginx to skip authenticated requests** → one user's response served to another → `proxy_no_cache` plus `private` headers.
- **Cache keys missing language or view** → wrong language or hidden fields shown → key on everything the response varies on.

## Related

`backend/reliability/caching.md` · `quality/performance/cache-stampede.md` · `quality/performance/http-caching-etag.md` · `quality/performance/cdn-static-assets.md` · `devops/nginx-tls.md` · `devops/redis-ops.md`
