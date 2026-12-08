# Cache invalidation

- **Situation:** "I changed the price and the category page still shows the old one", which cache keys a write must clear, cached lists, search results and counts that go stale, an import or backfill that left the cache wrong, "delete every key of this tenant", a revoked role that still works for a while, invalidating thousands of keys at once, `SCAN` + delete on the request path.
- **Skip when:** nothing is cached yet, or only one entity key per row exists (delete or refresh it on write: `backend/reliability/caching.md`). Layer order and the reader/writer race on one key: `architecture/caching-layers.md`. Reading and writing Redis efficiently: `quality/performance/redis-caching-patterns.md`.
- **Decision:** every cached kind has a written list of the events that change it; after commit, the writer refreshes the entity keys it changed, and every derived cache that one write can affect in keys it cannot name (lists, searches, counts, aggregates) carries a per-tenant generation for its kind in its key, so invalidation is one `INCR` of that generation; invalidation runs from the post-commit event of the change, so imports, bulk actions and backfills invalidate through the same path; permission caches are versioned in the database row (`PermissionsVersion`), never left to a TTL. TTLs stay as the safety net. Names and TTLs are defaults when the project has its own; the tenant in every key and "never charge or authorise from a cached value" are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One or two cached kinds: entity refresh after commit, short TTL on anything derived |
| Standard | Cached lists, searches or counts: invalidation map, per-tenant generations, bulk paths invalidate too |
| Advanced | Many kinds and instances: invalidation from the outbox, per-instance L1 broadcast, tenant purge job, staleness metrics |

## Rules

### Minimum — always, never cut

- Invalidate after the transaction commits, never inside it and never before it: a reader between an early delete and the commit re-caches the old row.
- Money, stock and permission decisions read the database: checkout totals, stock checks and access checks never use a cached value (`backend/data/money.md`, `backend/auth/rbac.md`).
- Role, membership and permission changes bump `PermissionsVersion` in the same transaction; the permission cache key includes the version, so revocation applies on the next request.
- Derived caches (lists, counts, search pages) have a TTL within the owner's staleness budget (default 60 s) even when they are invalidated, because an invalidation can fail.
- Keys are built from the session's tenant; no request can bump or clear another tenant's keys.

### Standard — adds

- An invalidation map in one file: event → entity keys to refresh and derived kinds to bump (`"Products.Updated": ["ProductLists", "ProductSearch", "CategoryCounts"]`). A new cached kind is not merged without its row.
- Derived keys include the generation: `…:t:<TenantId>:ProductLists:g<Gen>:<hash(Filter)>`. A write runs `INCR` (and refreshes the generation key's 7-day TTL) once per tenant and kind; old keys are never read again and expire by TTL. If reading the generation fails, the request skips the cache.
- Bulk writes (imports, bulk actions, backfills) emit one event per tenant and batch with the changed ids from `RETURNING`; the listener `UNLINK`s entity keys in commands of 1,000 keys and bumps each derived kind once.
- Data fixes run as jobs (`backend/data/data-backfills.md`) whose last step emits the same events; a change made outside the app is followed by the admin "bump generations" command for that tenant.
- Several instances with an in-process L1: the invalidation is broadcast (`architecture/caching-layers.md`), and L1 TTLs stay at 1–5 s.

### Advanced — adds

- Invalidation is an `Outbox` row written in the business transaction; its handler enqueues a `Cache.Invalidate` job that runs outside any transaction, so an invalidation lost to a crash between commit and the Redis call is retried (`architecture/events-side-effects.md`).
- Tenant purge (offboarding, personal data): bump every kind's generation at once, then a job `SCAN`s and `UNLINK`s the tenant's prefix in batches, off the request path.
- A metric per kind for invalidations and for responses served older than the budget.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Price of one product changed; 40 cached category and search pages contain it | One `INCR` of the tenant's `ProductLists` and `ProductSearch` generations; every one of those pages misses on its next read |
| Import updates 20,000 products of one tenant | One event with the changed ids: entity keys unlinked in 20 `UNLINK` commands, each derived kind bumped once, not 20,000 times |
| Redis call fails right after commit | Logged and counted; lists stay stale at most their 60 s TTL; at Advanced the outbox job retries |
| A reader loaded the list before the write committed and stores it after the bump | The route read the generation before querying the database, so the list is stored under the old generation, which no reader asks for again; it expires unread |
| A role is removed from a user who has a permission cache entry | `PermissionsVersion` was bumped in the same transaction; the next request builds a new key and is denied; no 60 s window |
| A cached list still shows an old price when the customer checks out | The order transaction prices lines from the database rows; the cached value is display only |
| Attacker: tenant B triggers many writes to flush tenant A's cache | Generations are per tenant from the session; B's writes bump only B's keys; B's write rate is limited like any write |
| A backfill corrected 3,000 prices with a job | The job's final step emits `Products.Updated` with the ids; caches refresh like any edit |
| Tenant offboarded and its data must disappear | Generations bumped at once (nothing old is served), then the purge job removes the prefix in `SCAN` batches of 1,000 |
| Data at 100×: a tenant with 1M cached list keys | Invalidation is still one `INCR` per kind; old keys age out by TTL under `maxmemory` with LRU (`devops/redis-ops.md`) |
| Twice / parallel: two writes commit back to back | Two `INCR`s; a reader between them caches under the middle generation data at least as fresh as that generation's commit; the next bump retires it |

## Example — Standard, Bun + ioredis

```ts
export const InvalidationMap: Record<string, string[]> = {
  "Products.Updated": ["ProductLists", "ProductSearch", "CategoryCounts"],
  "Products.Deleted": ["ProductLists", "ProductSearch", "CategoryCounts"],
  "Categories.Updated": ["ProductLists", "CategoryCounts"],
}

const GenTtlSeconds = 7 * 86_400
const GenKey = (TenantId: string, Kind: string) => CacheKey(TenantId, "Gen", Kind)

export async function DerivedKey(TenantId: string, Kind: string, Params: string) {
  const Gen = await Redis.get(GenKey(TenantId, Kind)).catch(() => undefined)
  if (Gen === undefined) return null
  return CacheKey(TenantId, Kind, `g${Gen ?? "0"}:${Bun.hash(Params).toString(36)}`)
}

export async function Invalidate(Event: string, TenantId: string, EntityKind: string, Ids: string[]) {
  for (let I = 0; I < Ids.length; I += 1_000) {
    // eslint-disable-next-line no-await-in-loop -- one UNLINK per 1,000 keys
    await Redis.unlink(...Ids.slice(I, I + 1_000).map((Id) => CacheKey(TenantId, EntityKind, Id)))
  }
  const Multi = Redis.multi()
  for (const Kind of InvalidationMap[Event] ?? []) Multi.incr(GenKey(TenantId, Kind)).expire(GenKey(TenantId, Kind), GenTtlSeconds)
  await Multi.exec()
}

for (const Event of Object.keys(InvalidationMap)) {
  EventBus.On(Event, async ({ TenantId, ProductIds = [] }: { TenantId: string; ProductIds?: string[] }) =>
    Invalidate(Event, TenantId, "product", ProductIds).catch((Err) => Logger.error({ Event, TenantId, ...ErrFields(Err) }, "cache invalidation failed")))
}
```

`EventBus` listeners run after the transaction commits (`backend/reliability/caching.md`). `CacheKey` is the key builder of `quality/performance/redis-caching-patterns.md`; `Params` is the validated, normalised filter serialised in a fixed key order, so the same filter always hashes the same. A route reads a list through `DerivedKey` before it queries the database (never after, or a stale list lands under the new generation): `null` means skip the cache and read the database. Single entities changed by an editor are refreshed with the new value as in `architecture/caching-layers.md`; the `unlink` here covers bulk paths, where a reader that loaded a row before the commit can still refill it with `NX` after the `UNLINK`, so after a bulk change an old entity value can live up to its TTL (300 s); the generation bump still refreshes every list. List keys use a 60 s TTL, far below the generation key's 7 days, so a generation that expires after a quiet week can restart at 0 without meeting a live old key. `ErrFields` is the logger helper of `quality/observability/logging.md` (a Drizzle error is logged as SQLSTATE, table and constraint, never with its SQL and parameters).

Other stacks: Laravel cache tags (`Cache::tags([...])->flush()`) on Redis give the same per-kind invalidation; Rails `cache_key_with_version` plus a per-tenant `touch` on a parent record.

## Verify

- [ ] `[M]` Test: updating a product makes the next category-page request show the new price.
- [ ] `[M]` Test: removing a role denies the very next request of that user.
- [ ] `[S]` Every key builder kind appears in `InvalidationMap` or is listed as entity-only (review check).
- [ ] `[S]` Test: an import of 2,000 products issues 2 `UNLINK` commands and one `INCR` per derived kind.
- [ ] `[A]` Killing the process between commit and invalidation still invalidates within a minute (outbox job).

## Pitfalls

- **`SCAN` + delete by pattern on every write** → seconds of Redis work per edit and missed keys under load → generations.
- **Deleting keys inside the transaction** → a reader re-caches the old row before the commit → after commit.
- **Permission sets cached with only a TTL** → a fired employee keeps access for the TTL → version in the key.
- **Bulk paths that skip the event** → imports and backfills leave stale caches for hours → same event path for every writer.

## Related

`backend/reliability/caching.md` · `architecture/caching-layers.md` · `quality/performance/redis-caching-patterns.md` · `quality/performance/cache-stampede.md` · `backend/auth/rbac.md` · `architecture/events-side-effects.md` · `backend/data/data-backfills.md`
