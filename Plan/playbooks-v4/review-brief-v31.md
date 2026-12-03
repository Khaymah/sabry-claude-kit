# Review brief: v3.1 playbooks (sabry-kit)

Read `/home/user/sabry-claude-kit/.agents/scratch/review-brief-v3.md` first: its rules 1–7 and its definition of done apply in full. This file adds the v3.1 bar. The owner's instruction: these playbooks will be relied on most of the time, so they must aim at the best possible performance and be free of bugs and security holes.

## Added checks for every file
8. **Attacker row:** at least one edge row covers a hostile caller (cross-tenant id → 404 not 403, forged signature, oversized input, replay, injection). The outcome is concrete and matches the code.
9. **Scale row with numbers:** the "Data at 100×" row names the index, batch size, cap or cache that keeps it fast, with real numbers, and the example code actually does it (no unbounded `SELECT`, no N+1, no per-row round trip, LIMIT on every list).
10. **Every query in examples:** tenant filter on SELECT, UPDATE and DELETE; inputs validated at the edge (Zod, bounded strings, integer ids, bounded arrays); read-check-write either one atomic statement or under `FOR UPDATE` taken before the read that decides the write; no provider/network call inside a DB transaction; no secrets or raw tokens in logs or job payloads.
11. **Known lessons (fix on sight):** Drizzle arrays use `inArray()` not `= ANY(${arr})`; pg-boss v12 is `import { PgBoss } from "pg-boss"` and `singletonKey` only dedupes with queue policy short/singleton/stately/exclusive; exclusion constraints need `CREATE EXTENSION btree_gist`; unique keys on tenant data include `TenantId`; `NULLS NOT DISTINCT` where NULL must collide; Africa/Cairo has DST; legal/tax rates live in dated tables marked "confirm with the accountant"; status and error codes in edge rows equal the ones in the example code; Hono `c.req.routePath` for route labels; `crypto.timingSafeEqual` needs equal-length buffers (check length first); AES-GCM checks the tag length.
12. **Uncertain API claims:** if you cannot confirm a library flag or config key exists (Bun `bunfig.toml` keys, `bun audit` flags, PgBouncer versions, Next.js build output), either soften it to "check your version supports X" or remove it. Never leave an invented API.

## Overlapping pairs (owner of the narrower file defers)
These pairs were written by different writers. The reviewer of the FIRST file in each pair also reads the second (read-only, do not edit it) and makes the first one consistent and pointing to the second for the shared part:
- `quality/performance/http-caching-etag.md` (polling, 304) ↔ `backend/api/conditional-requests.md` (If-Match, 412): same ETag format, same Version source.
- `quality/performance/json-columns-performance.md` (indexes, GIN) ↔ `backend/data/jsonb-columns.md` (modelling, validation, concurrent updates).
- `quality/performance/frontend-bundle-size.md` ↔ `frontend/web-performance.md`: same budgets and numbers.
- `quality/performance/hot-rows-contention.md` ↔ `backend/data/ids-and-numbers.md`: one numbering design (per-tenant counter row), same table name.
- `quality/performance/full-table-scans.md` ↔ `backend/api/filters-sorting.md`: same date-range rule (half-open UTC range from tenant local days, max range).
- `frontend/realtime-ui.md` ↔ `backend/api/realtime-sse.md`: same event shape, auth and Last-Event-ID behaviour.
- `security/dependency-supply-chain.md` ↔ `practices/dependency-management.md`.
- `security/idor-object-access.md` ↔ `backend/auth/rbac.md` (existing).
- `security/row-level-security-postgres.md` ↔ `backend/data/multi-tenancy.md` (existing).
- `domains/fintech/chargebacks.md` ↔ `domains/marketplace/disputes.md` (existing).
- `domains/fintech/bnpl-providers.md` ↔ `domains/fintech/installments.md` (existing).
- `domains/commerce/b2b-price-lists-credit-terms.md` ↔ `domains/fintech/credit-limits.md`.

Report additionally: for each pair you own, "consistent" or what you changed.

## Round 2 (you are the second, independent reviewer)
Also read the "Round 2" section of review-brief-v3.md. A first reviewer already fixed your files; find what they missed and check their fixes did not break anything. In addition, apply these cross-kit decisions made after round 1:
- **Outbox rows:** every insert into `Outbox` sets `TenantId`, `AggregateId` and `Topic` (not `Kind`), matching the NOT NULL schema in `architecture/events-side-effects.md`; enqueue helpers are `Enqueue` / `EnqueueMany(Tx, TenantId, Jobs)` as defined in `backend/reliability/background-jobs.md`.
- **Hono route label:** `routePath(c, -1)` from `hono/route`; `c.req.routePath` is deprecated in current Hono.
- **Arabic normalisation:** the project has ONE fold function, `NameKeyV2` in `domains/egypt/arabic-text-search.md` (SQL + TS twin). Keyword/trigram search uses it; embeddings receive the original text. Do not name any other normalisation function.
- **Error codes:** validation errors are `400 VALIDATION_FAILED` with `Details` (`backend/api/error-format.md`); overload is `503 OVERLOADED` with `Retry-After` (`quality/reliability/backpressure.md`); another tenant's id is `404`.
- **Realtime:** `backend/api/realtime-sse.md` is the one realtime story (Events rows in the transaction, `{ Type, EntityId, Version }`, 20 s ping, 5 streams/user/instance, 500 events or 10 min replay then `reset`).
- **Numbering:** `DocumentCounters` / `NextNumber` from `backend/data/ids-and-numbers.md`, taken last in the transaction.
