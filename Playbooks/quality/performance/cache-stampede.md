# Cache stampede

- **Situation:** a popular cached value expires and the database spikes, "every time the cache expires the site slows", cold start after a deploy or a Redis restart, dashboards rebuilt by hundreds of users at once, many instances rebuilding the same key, random-id floods that miss the cache.
- **Skip when:** the value is cheap (< ~20 ms to build) or rarely read (< ~1 req/s per key). Cache design, TTLs and invalidation: `backend/reliability/caching.md`.
- **Decision:** an expensive hot key is protected in three layers: one in-flight build per key per process (single-flight), one build across instances (Redis `SET NX PX` lock, others serve the stale value), and stale-while-revalidate entries with jittered TTLs so expiry is refreshed in the background by one caller, never by the crowd. The project's cache client and TTLs win; tenant-scoped keys and never caching errors are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any cached value that takes > 100 ms to build |
| Standard | Several instances, keys read > 50 req/s, dashboards |
| Advanced | Thousands of req/s on one key, cold starts after deploys |

## Rules

### Minimum — always, never cut

- Single-flight per process: concurrent misses for one key share one promise; the entry is removed in `finally`, so a failure doesn't stick.
- TTLs are jittered ±10%, so keys written together don't expire together.
- Errors and timeouts are never cached; a failed build leaves the previous (stale) value in place.
- Ids are validated before the cache is touched (uuid → else 400); keys include the tenant (`v1:t:<TenantId>:…`), so a miss can't be answered with another tenant's value.
- Negative results ("not found") are cached only briefly (30 s) and only for validated ids, so random ids can't fill Redis.

### Standard — adds

- Entries store `{ Value, FreshUntil, StaleUntil }`: fresh → serve; stale → serve and refresh in the background; past stale → build (single-flight + lock).
- Cross-instance lock: `SET lock:<key> <token> NX PX 10000`; released only by its owner (compare token in Lua); the build's own timeout is shorter than the lock's `PX`.
- A caller with no stale value that loses the lock polls the key (50 ms × up to 20), then builds itself as a fallback; the database never sees more builds than instances.
- Builders share a concurrency limit (`p-limit`, ≤ half the DB pool), so a cold start with thousands of missing keys can't exhaust the pool.
- After deploys or a Redis flush, a warm-up job builds the top N keys before traffic is switched (or right after).

### Advanced — adds

- Hottest keys also sit in an in-process LRU with a 1–5 s TTL in front of Redis.
- Public anonymous endpoints: Nginx `proxy_cache_lock on` and `proxy_cache_use_stale updating`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Dashboard key (800 ms query) expires under 300 req/s | One rebuild; the other requests get the stale value; the database sees 1 query, not ~240 |
| Redis restarted, 2,000 keys missing at once | Single-flight per key; builds queue on the `pLimit(7)` limiter, never more than 7 of the pool's 15 connections; requests past the route's in-flight limit get `503 OVERLOADED` with `Retry-After` (`quality/reliability/backpressure.md`) |
| Builder throws (database timeout) | Nothing is written; the stale value keeps being served until `StaleUntil`; the error is logged with the key, not the value |
| Lock holder crashes mid-build | The lock expires after 10 s; the next request rebuilds |
| Attacker requests 5,000 random product ids per second | Malformed ids → 400 before the cache; valid but unknown → 404, negative-cached 30 s per tenant key; rate limit per IP |
| Tenant A and tenant B request the same product id | Separate keys `v1:t:A:product:<Id>` and `v1:t:B:product:<Id>`; B never receives A's value; another tenant's id → 404 |
| Warm-up job writes 10,000 keys at 03:00 with the same TTL | Jitter spreads expiry over ±10% of the TTL; no 03:00 + TTL spike |
| Product updated while a rebuild with old data is in flight | The write deletes the key after commit and once more 10 s later (the lock's `PX`, `backend/reliability/caching.md`), so a value rebuilt from the old row lives at most 10 s |
| Data at 100×: 30,000 req/s on one key | In-process LRU (2 s) per instance in front of Redis; Redis sees ~1 read per instance per 2 s |
| Twice / parallel: two instances see the stale value at the same moment | Only one wins `SET NX`; the other serves stale and does not build |

## Example — Standard, Bun + Redis

```ts
const InFlight = new Map<string, Promise<unknown>>()
const Builders = pLimit(7)
const RELEASE = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`

type TEntry<T> = { Value: T; FreshUntil: number; StaleUntil: number }

export async function Cached<T>(Key: string, FreshMs: number, StaleMs: number, Build: () => Promise<T>): Promise<T> {
  const Raw = await Redis.get(Key)
  const Entry = Raw ? (JSON.parse(Raw) as TEntry<T>) : null
  if (Entry && Date.now() < Entry.FreshUntil) return Entry.Value
  if (Entry && Date.now() < Entry.StaleUntil) {
    void Refresh(Key, FreshMs, StaleMs, Build, Entry.Value).catch((Err) => Logger.warn({ Key, ...ErrFields(Err) }, "cache refresh failed"))
    return Entry.Value
  }
  return Refresh(Key, FreshMs, StaleMs, Build, undefined)
}

function Refresh<T>(Key: string, FreshMs: number, StaleMs: number, Build: () => Promise<T>, Stale: T | undefined): Promise<T> {
  const Existing = InFlight.get(Key)
  if (Existing) return Existing as Promise<T>
  const Work = (async () => {
    const Won = await Builders(async () => {
      const Token = crypto.randomUUID()
      if (!(await Redis.set(`lock:${Key}`, Token, "PX", 10_000, "NX"))) return null
      try {
        return { Value: await BuildAndStore(Key, FreshMs, StaleMs, Build) }
      } finally {
        await Redis.eval(RELEASE, 1, `lock:${Key}`, Token)
      }
    })
    if (Won) return Won.Value
    if (Stale !== undefined) return Stale
    const Ready = await WaitForKey<T>(Key)
    return Ready !== null ? Ready : Builders(() => BuildAndStore(Key, FreshMs, StaleMs, Build))
  })().finally(() => InFlight.delete(Key))
  InFlight.set(Key, Work)
  return Work
}

async function BuildAndStore<T>(Key: string, FreshMs: number, StaleMs: number, Build: () => Promise<T>) {
  const Value = await Build()
  const Fresh = Math.round(FreshMs * (0.9 + Math.random() * 0.2))
  const Entry: TEntry<T> = { Value, FreshUntil: Date.now() + Fresh, StaleUntil: Date.now() + Fresh + StaleMs }
  await Redis.set(Key, JSON.stringify(Entry), "PX", Fresh + StaleMs)
  return Value
}

async function WaitForKey<T>(Key: string): Promise<T | null> {
  for (let I = 0; I < 20; I++) {
    // eslint-disable-next-line no-await-in-loop -- bounded poll while another instance builds
    const Raw = await Bun.sleep(50).then(() => Redis.get(Key))
    if (Raw) return (JSON.parse(Raw) as TEntry<T>).Value
  }
  return null
}
```

The lock is taken only after a limiter slot is free, so 2,000 cold keys queued behind `pLimit(7)` never hold Redis locks while they wait (a lock that expired in the queue would let every instance build the same key). `Build` must finish well under the lock's 10 s (for example a 5 s `statement_timeout` on the dashboard query). The stale path does not await the background build; when another instance holds the lock, the shared promise resolves to the stale value, so a caller in the same process that joins it never receives `undefined`. `Build` returns amounts as strings, so `JSON.stringify` never meets a `bigint`. Use from a route: `Cached(\`v1:t:${TenantId}:dashboard:${Day}\`, 60_000, 600_000, () => LoadDashboard(TenantId, Day))`. `ErrFields` is the logger helper of `quality/observability/logging.md` (a Drizzle error is logged as SQLSTATE, table and constraint, never with its SQL and parameters).

Other stacks: Laravel `Cache::flexible()` (11.x) for stale-while-revalidate and `Cache::lock()`; Go `singleflight`; .NET `HybridCache` with stampede protection.

## Verify

- [ ] `[M]` Test: 100 parallel `Cached` calls on a cold key with a 200 ms builder → the builder runs once (spy count = 1).
- [ ] `[M]` Test: a builder that throws leaves the previous value served and nothing new written.
- [ ] `[S]` k6: 300 req/s on one dashboard key across 2 instances while the key expires; `pg_stat_statements` calls for the dashboard query rise by ≤ 2.
- [ ] `[S]` Redis `FLUSHALL` on staging under load: DB pool waiting stays under 1 s, no 5xx spike beyond the 503s from the limit.
- [ ] `[A]` In-process LRU hit ratio on the hottest key > 90% at peak.

## Pitfalls

- **Same TTL for a batch of keys** → synchronized expiry spikes → jitter.
- **Lock without a token check on release** → a slow builder deletes the next builder's lock → compare-and-delete.
- **Single-flight map without `finally`** → a failed build is returned forever → remove in `finally`.

## Related

`backend/reliability/caching.md` · `quality/performance/round-trips.md` · `quality/reliability/backpressure.md` · `quality/performance/connection-pooling.md` · `backend/data/multi-tenancy.md`
