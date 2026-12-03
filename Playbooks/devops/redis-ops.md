# Redis on a VPS

- **Situation:** "do we need Redis", adding Redis for cache, rate limits or a queue library, Redis using all the RAM, "OOM command not allowed", keys that never expire, a scanner found port 6379 open.
- **Skip when:** one app instance and no shared state: Postgres covers queues (`pg-boss`, `backend/reliability/background-jobs.md`) and an in-process LRU covers small hot data (`backend/reliability/caching.md`). Managed Redis: keep the key, TTL and eviction rules, drop the server part.
- **Decision:** add Redis only when a second app instance or a shared limit needs it; run it on `127.0.0.1` with ACL users (default user off), a `maxmemory` budget, and an eviction policy that matches what it holds: `allkeys-lru` with no persistence for a cache-only instance, `noeviction` with AOF for anything that must not vanish (sessions, queues, locks). Never both kinds in one instance.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One Redis for cache or rate limits: localhost, ACL, `maxmemory`, TTL on every key |
| Standard | Production: memory and eviction alerts, key prefixes with environment and tenant, `SCAN` only, dangerous commands denied |
| Advanced | Durable data in Redis or several app servers: separate durable instance with AOF, replica plus Sentinel or a managed service, TLS on the wire |

## Rules

### Minimum — always, never cut

- `bind 127.0.0.1 -::1`, `protected-mode yes`, port never opened in ufw. An exposed Redis is taken over in hours (`CONFIG SET dir` writes SSH keys or cron files).
- ACL: `user default off`; the app user gets only its key prefix (`~app:*`), plus channels if it uses pub/sub, and `-@dangerous` (no `CONFIG`, `FLUSHALL`, `KEYS`, `DEBUG`). The password is in `/etc/app/app.env`, never in the repo or a URL that gets logged.
- `maxmemory` is set (default 15–25% of RAM on a VPS shared with Postgres); unset means Redis grows until the OOM killer picks Postgres.
- Every cache key has a TTL. A key without one is a leak; `SET … EX` in one command, never `SET` then `EXPIRE`.
- Keys are the namespace `app:<env>:` (what the ACL pattern matches) followed by the cache key of `backend/reliability/caching.md`, `v<N>:t:<TenantId>:<Kind>:<Id>`; a cached value for tenant-owned data includes `TenantId` in the key, and the permission check runs before the cache read, never after.
- Redis is a cache unless decided otherwise: the app works, slower, when Redis is down (cache miss → database).

### Standard — adds

- Cache instance: `maxmemory-policy allkeys-lru`, `save ""`, `appendonly no`. Durable instance (sessions, locks, a BullMQ queue): `maxmemory-policy noeviction`, `appendonly yes`, `appendfsync everysec`, as a second unit on another port.
- `vm.overcommit_memory = 1` in `sysctl.d`, so background saves and AOF rewrites can fork.
- `KEYS` never runs in code or by hand in production; use `SCAN` with `COUNT 1000`. Big deletes use `UNLINK`.
- Alerts (`devops/monitoring-logs.md`): `used_memory` above 80% of `maxmemory` on the durable instance; `evicted_keys` rising on an instance that must not evict; `rejected_connections` above 0.
- Rate limiters that use Redis fail open when it is down, logging it; Nginx `limit_req` stays the outer wall (`backend/reliability/rate-limit.md`). Login and OTP limits fail closed onto the in-memory fallback limiter instead of failing open (`backend/reliability/rate-limit.md`).
- Stampede on hot keys: TTL with ±10% jitter and a short `SET NX PX` rebuild lock, so one request rebuilds (`backend/reliability/caching.md`).
- Valkey or Redis 7+ both fit; pick what the distribution ships and record it, so restore hosts install the same.

### Advanced — adds

- Durable data gets a replica with Sentinel or moves to managed Redis; TLS (`tls-port`) when Redis is reached over a network.
- `latency-monitor-threshold 100` and `SLOWLOG` reviewed monthly; `redis-cli --bigkeys` after big releases.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Redis restarts | Cache instance comes back empty and warms from the database; durable instance reloads its AOF; the app reconnects with backoff, no crash |
| Durable instance hits `maxmemory` with `noeviction` | Writes fail with `OOM command not allowed`; the endpoint that enqueues returns `503 OVERLOADED` with `Retry-After` and the 80% alert fired earlier |
| Attacker scans the server for 6379 | Nothing listens publicly; even locally, `default` is off and `CONFIG` is denied to the app user |
| Tenant B requests a report id that tenant A cached | Key includes `TenantId` from the session and the ownership check runs first: `404`, never A's cached body |
| Cache key built from user input (`report:${Query}`) | Input is validated at the edge (length ≤ 200, allowed characters) and hashed into the key; a huge or crafted string cannot create unbounded keys |
| 500 requests miss the same hot key at once | One wins `SET NX PX 5000` and rebuilds; the others wait up to 200 ms then read, or serve the stale copy |
| Data at 100×: 1 million keys to invalidate for one tenant | Prefix per tenant plus a version number in the key (`v7`); bumping the version invalidates in O(1), old keys age out by TTL; no `SCAN` + delete on the request path |
| Twice / parallel: two instances increment one rate counter | `INCR` then `EXPIRE … NX` (Redis 7+) in one pipeline per window; `INCR` is atomic so counts never lose updates, and a key left without TTL gets one on the next request (a Lua script needs `+@scripting` in the ACL above) |
| A list grows to 2 GB because nothing trims it | `LTRIM` on every push or a capped stream (`XADD … MAXLEN ~ 10000`); `--bigkeys` finds it |
| Session stored in the cache instance gets evicted | Users logged out at random: sessions belong in Postgres (`backend/auth/sessions.md`) or the durable instance |

## Example — Standard

```conf
bind 127.0.0.1 -::1
protected-mode yes
port 6379
maxmemory 512mb
maxmemory-policy allkeys-lru
save ""
appendonly no
aclfile /etc/redis/users.acl
```

```conf
user default off
user app on #<sha256-of-password> ~app:* -@all +@read +@write +@keyspace +@string +@hash +@list +@sortedset +@connection -@dangerous
```

```ts
import { RedisClient } from "bun"

const Redis = new RedisClient(Config.RedisUrl, { enableOfflineQueue: false, connectionTimeout: 1000 })

export async function Cached<T>(TenantId: string, Kind: string, Id: string, TtlSeconds: number, Load: () => Promise<T>): Promise<T> {
  const Key = `app:${Config.Env}:v1:t:${TenantId}:${Kind}:${Id}`
  try {
    const Hit = await Redis.get(Key)
    if (Hit !== null) return JSON.parse(Hit) as T
  } catch (Err) {
    Log.warn({ ...ErrFields(Err), Kind }, "redis read failed")
  }
  const Value = await Load()
  const Ttl = Math.round(TtlSeconds * (0.9 + Math.random() * 0.2))
  await Redis.send("SET", [Key, JSON.stringify(Value), "EX", String(Ttl)]).catch((Err) => Log.warn({ ...ErrFields(Err), Kind }, "redis write failed"))
  return Value
}
```

`Load` is the tenant-scoped query that already checked ownership; `Cached` never decides access. The offline queue is off and the connect timeout is 1 s, so a Redis outage becomes a fast cache miss instead of requests queued until reconnect. For O(1) tenant invalidation pass the version in `Kind` (`report:v7`). Check your Bun version's `RedisClient` options. Generate the ACL hash with `printf %s "$Pass" | sha256sum`. Other stacks: `ioredis` takes the same commands; BullMQ requires the `noeviction` instance. `ErrFields` is the logger helper of `quality/observability/logging.md` (a Drizzle error is logged as SQLSTATE, table and constraint, never with its SQL and parameters).

## Verify

- [ ] `[M]` From outside, `nc -zv host 6379` fails; on the box, `redis-cli PING` without auth returns `NOAUTH` or a disabled-user error.
- [ ] `[M]` `redis-cli CONFIG GET maxmemory` is not `0`; `redis-cli --scan --pattern 'app:*' | head` shows keys that all have a TTL (`TTL` not `-1`).
- [ ] `[M]` Stop Redis: the app still answers from the database.
- [ ] `[S]` As the app user, `CONFIG GET *` and `FLUSHALL` are refused.
- [ ] `[S]` A test caches a report for tenant A and requests it as tenant B: `404`.
- [ ] `[A]` Kill the primary: Sentinel promotes the replica and the app reconnects within 30 s.

## Pitfalls

- **No `maxmemory`** → Redis eats RAM, OOM killer stops Postgres → set it.
- **Cache and queue in one `allkeys-lru` instance** → jobs evicted silently → two instances.
- **`KEYS app:*` in code** → blocks Redis for seconds at scale → `SCAN` or versioned keys.
- **Tenant missing from the cache key** → one tenant reads another's data → key from session tenant.

## Related

`backend/reliability/caching.md` · `backend/reliability/rate-limit.md` · `backend/data/multi-tenancy.md` · `devops/monitoring-logs.md` · `devops/vps-setup.md`
