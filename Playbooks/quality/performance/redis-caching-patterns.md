# Redis caching patterns

- **Situation:** writing the code that reads and writes a Redis cache: caching many products for a cart or list page, a `GET` per item in a loop, what to store (JSON string or hash), caching lists, "Redis is slow" because values are megabytes, the site hangs when Redis hangs, `bigint` breaking `JSON.stringify`, caching "not found", `CROSSSLOT` errors.
- **Skip when:** deciding whether and where to cache, TTLs and invalidation on write: `backend/reliability/caching.md` and `architecture/caching-layers.md`; expiry storms: `quality/performance/cache-stampede.md`; which keys a write must clear: `quality/performance/cache-invalidation.md`; running Redis itself (memory, eviction, ACL): `devops/redis-ops.md`.
- **Decision:** a Redis cache holds small JSON values (under 100 KB) under one key builder (version, tenant, kind, id, as in `backend/reliability/caching.md`) with a jittered TTL; a request reads all the keys it needs in one round trip (`MGET`), loads every miss with one `inArray` query and refills them in one pipeline with `SET … EX … NX`; lists are cached as id arrays hydrated from entity keys; a missing row is cached as a short-lived `Missing` marker; the client fails fast (100 ms command timeout, no offline queue) and the request falls through to the database. Sizes and TTLs are defaults when the project has its own; the tenant in every key and the database fallback are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | First Redis cache: key builder, TTL, fail-fast client, `MGET` instead of loops |
| Standard | Several cached kinds: list-as-ids, negative caching, size caps, hit-rate per kind |
| Advanced | High read rates or Redis Cluster: in-process L1 in front, hash tags per tenant, big-key checks in CI on staging |

## Rules

### Minimum — always, never cut

- One key builder in code: `<Version>:t:<TenantId>:<Kind>:<Id>` (`v3:t:<TenantId>:product:<Id>`, the format of `backend/reliability/caching.md`); the environment namespace `app:<env>:` is the client's `keyPrefix`, so the ACL key pattern `~app:*` holds; no key assembled by hand at call sites, and every tenant-owned value has the tenant in its key (`devops/redis-ops.md`).
- Every value is written with its TTL in the same command (`SET … EX`); TTLs get up to 10% random extra (jitter).
- Many keys → one `MGET`; many writes → one pipeline. Never `await Redis.get` inside a loop (`quality/performance/round-trips.md`).
- The client fails fast: `commandTimeout` 100 ms, `enableOfflineQueue: false`, `maxRetriesPerRequest: 1`; any cache error is logged once per minute and the request reads the database.
- Values are plain JSON view objects: amounts as strings (`bigint` throws in `JSON.stringify`), dates as ISO strings; no class instances, no secrets, tokens or national ids.
- Field-level permissions are applied after reading, by the same projection the database path uses; a cached view never decides what a role may see.

### Standard — adds

- Refills from readers use `SET … EX … NX`, so a reader holding an older row never overwrites the fresh value a writer stored (`architecture/caching-layers.md`).
- Lists: cache the ordered id array for the query (short TTL, 30–60 s) and hydrate items through the entity keys with `MGET`; never cache one big array of full objects per filter combination.
- Not found: cache `{ "Missing": true }` for 30 s so repeated lookups of a deleted or unknown id skip the database; the create path writes the real value over it.
- Size cap 100 KB per value, checked when writing; above it the shape is wrong (cache a header and pages, or do not cache).
- Whole-object JSON strings by default; a Redis hash only when fields change independently through `HINCRBY` (counters).
- Hit rate per kind as a metric (`quality/observability/metrics.md`); a kind under 50% hits is removed.

### Advanced — adds

- An in-process LRU (1–5 s) in front of the hottest kinds (`architecture/caching-layers.md`).
- Redis Cluster: `MGET` and pipelines across slots fail with `CROSSSLOT`; keys of one tenant share a hash tag (`{t:<TenantId>}`) so a request's keys sit in one slot.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Redis hangs (no response) during traffic | Each command gives up after 100 ms; pages are served from the database; one warning per minute and the Redis alert, never a hung request |
| Cart page with 50 products | One `MGET` of 50 keys, one `inArray` query for the misses, one pipeline of refills: 3 round trips, not 100 |
| A product view holds `PriceMinor` as `bigint` | Converted to a string in the view; `JSON.stringify` never meets a `bigint` |
| A product with 5,000 variants serialises to 2 MB | Not stored (over 100 KB); the product header is cached and variants are paged from the database |
| Attacker: requests for random product ids | Ids validated as uuids at the edge and the request rate-limited; each unknown id costs one indexed miss, then a 30 s `Missing` marker for repeats |
| Attacker: tenant B asks for tenant A's product id | B's key differs; the miss loads through B's tenant filter, caches `Missing` under B's key and returns `404`; A's value is never read |
| A product is created after its id was marked `Missing` | The create path stores the new value with a plain `SET … EX`, replacing the marker at once |
| Cost price must be hidden from cashiers | The cached view may contain it; the response projection per permission removes it on every read, exactly as on the database path |
| Deploy changes the view shape | Version in the key builder bumped; old keys age out by TTL |
| Data at 100×: 10,000 requests/s, 20 products each | 10,000 `MGET`s per second instead of 200,000 `GET`s; the hottest products served by the L1 LRU |
| Twice / parallel: two requests miss the same key at once | Both load and both refill with `NX`; one write wins, both values are fresh; hot expensive keys use `Cached` single-flight |

## Example — Standard, Bun + ioredis

```ts
export const Redis = new IORedis(Env.REDIS_URL, { keyPrefix: `app:${Env.APP_ENV}:`, commandTimeout: 100, enableOfflineQueue: false, maxRetriesPerRequest: 1 })

const KeyVersion = "v3"
const MaxValueBytes = 100 * 1024
export const CacheKey = (TenantId: string, Kind: string, Id: string) => `${KeyVersion}:t:${TenantId}:${Kind}:${Id}`
const Ttl = (Seconds: number) => Seconds + Math.floor(Math.random() * Seconds * 0.1)

type TEntry<T> = { Missing: true } | { Missing: false; Value: T }

export async function GetProductViews(TenantId: string, Ids: string[]) {
  const Unique = [...new Set(Ids)]
  const Found = new Map<string, IProductView>()
  if (Unique.length === 0) return Found
  const Keys = Unique.map((Id) => CacheKey(TenantId, "product", Id))
  const Raw = await Redis.mget(Keys).catch((Err) => { WarnOncePerMinute("cache read failed", Err); return Keys.map(() => null) })
  const Misses: string[] = []
  for (let I = 0; I < Unique.length; I++) {
    const Hit = Raw[I]
    if (Hit === null) Misses.push(Unique[I])
    else {
      const Entry = JSON.parse(Hit) as TEntry<IProductView>
      if (!Entry.Missing) Found.set(Unique[I], Entry.Value)
    }
  }
  if (Misses.length === 0) return Found
  const Loaded = await LoadProductViews(TenantId, Misses)
  const Pipe = Redis.pipeline()
  for (const Id of Misses) {
    const View = Loaded.get(Id)
    const Json = JSON.stringify(View ? { Missing: false, Value: View } : { Missing: true })
    if (View) Found.set(Id, View)
    if (Buffer.byteLength(Json) <= MaxValueBytes) Pipe.set(CacheKey(TenantId, "product", Id), Json, "EX", View ? Ttl(300) : 30, "NX")
  }
  await Pipe.exec().catch((Err) => WarnOncePerMinute("cache write failed", Err))
  return Found
}
```

`Ids` is validated at the edge (uuids, at most 100). `LoadProductViews` runs one query `WHERE "TenantId" = $1 AND "Id" IN (…)` through `inArray` and returns a `Map` of views with amounts as strings. The route applies the permission projection to each view and returns `404` for ids not in `Found`. `WarnOncePerMinute` is a throttled logger call. ioredis adds `keyPrefix` to every key argument (`MGET`, pipelines, `UNLINK`) but not to `SCAN MATCH` patterns, so a tenant purge scans `app:<env>:v*:t:<TenantId>:*` itself and passes the returned keys to a raw client without the prefix. Ran with ioredis 6.1.1 (whose types define these three options): during `DEBUG SLEEP 2`, the `MGET`, a pipeline and a `MULTI` each failed with `Command timed out` after about 100 ms, and an `NX` refill left an existing key untouched.

Other stacks: Bun's built-in `RedisClient` or `node-redis` have the same commands (`MGET`, pipelines/`multi`); Laravel `Cache::many()` and `putMany()`; .NET `StringGetAsync(RedisKey[])`.

## Verify

- [ ] `[M]` `grep -rn "Redis.get(" src/` finds no call inside a loop.
- [ ] `[M]` With Redis stopped (or `DEBUG SLEEP 5` on staging), the cached endpoints answer within their normal budget plus 100 ms.
- [ ] `[S]` Test: 50 ids with 20 cached → one `MGET`, one database query for 30, one pipeline (count commands with `MONITOR` on a test Redis or a client spy).
- [ ] `[S]` Test: a tenant B request for tenant A's id returns 404 and writes `Missing` under B's key only.
- [ ] `[A]` `redis-cli --bigkeys` on staging shows no app key above 100 KB.

## Pitfalls

- **`for (const Id of Ids) await Redis.get(…)`** → one round trip per item, slower than the database → `MGET`.
- **Default ioredis offline queue** → commands pile up while Redis is down and requests hang → `enableOfflineQueue: false` plus timeout.
- **Caching whole list responses per filter** → thousands of near-duplicate big keys that are hard to invalidate → ids plus entity keys.
- **Plain `SET` on reader refill** → a slow reader overwrites a fresh write with old data → `NX`.

## Related

`backend/reliability/caching.md` · `architecture/caching-layers.md` · `quality/performance/cache-stampede.md` · `quality/performance/cache-invalidation.md` · `devops/redis-ops.md` · `quality/performance/round-trips.md`
