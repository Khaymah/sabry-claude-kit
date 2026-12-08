# Tenant isolation tests

- **Situation:** a SaaS where each company, store, clinic or school must see only its own data; "prove client A can't see client B", a pentest or enterprise questionnaire about data separation, a new endpoint or report added to a multi-tenant app, turning on RLS, "a customer saw another store's orders".
- **Skip when:** one database per client with no shared tables. The tenant model itself: `backend/data/multi-tenancy.md`; RLS setup: `security/row-level-security-postgres.md`; ids inside bodies: `security/idor-object-access.md`.
- **Decision:** isolation is proven by a generated sweep, not by remembering one test per endpoint: every test database holds two tenants with the same shapes of data, every route that takes an id is called by tenant B's most privileged user with tenant A's ids and must answer `404` with the same body as a random id while A's rows stay unchanged, every list, search, export and report run as B must not contain A's marker text, and CI checks the catalogue (RLS on every tenant table, `TenantId` in every unique key). The project's status codes and role names win; "another tenant's id is indistinguishable from a missing one" is absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any shared-database multi-tenant app: id sweep on reads and writes, two tenants in every test database |
| Standard | Paying tenants: list/search/export marker checks, jobs, caches, files, catalogue checks in CI |
| Advanced | Regulated data or enterprise clients: RLS proven with the explicit filter bypassed, realtime and analytics paths included |

## Rules

### Minimum — always, never cut

- Every test database gets tenants A and B, each with a full set of fixtures, created by one helper (`CreateTenantWorld`); tests that see only one tenant cannot prove isolation.
- The sweep reads routes from the app (`App.routes`), fills every path parameter with tenant A's ids, and calls each route with tenant B's owner token: the status is `404` and the body equals the body for a random UUID.
- For write routes (`POST`, `PUT`, `PATCH`, `DELETE`) the sweep then reads tenant A's row directly in the database and asserts it is unchanged.
- Ids carried in bodies and query strings (`ProductId`, `AssigneeId`, `FileId`, `TagIds[]`) are tested the same way: a foreign id gives `404`, never a link to A's row.
- B's user is the most privileged role B has (owner/admin): isolation must hold for the strongest tenant user, not only for a customer.
- No test sends the tenant in a header or body to "switch" tenants without a membership check; a `X-Tenant-Id: A` header from B's user is part of the sweep and still yields `404`.

### Standard — adds

- Tenant A's fixtures carry a marker (`Name: "Tenant-A-Marker-<uuid>"`); every list, search, autocomplete, export, report and dashboard endpoint called as B is asserted not to contain the marker anywhere in its body or file.
- Jobs: a job run with B's `TenantId` and A's entity id changes nothing and logs an anomaly; jobs set the tenant context before touching data.
- Caches: a value cached while serving A is not served to B for the same path (keys include `TenantId`).
- Files and signed URLs: A's file id requested by B is `404`; an expired or foreign signature is rejected (`backend/files/signed-urls-storage.md`).
- Catalogue checks in CI: the RLS query of `security/row-level-security-postgres.md` returns no tables, and no unique index on a tenant table omits `TenantId` (a global unique `Slug` tells B that A's slug exists).
- Every new route is in the sweep automatically; a route excluded from it needs a reason in the exclusion list (public catalogue, health).

### Advanced — adds

- A test-only connection as `app_rw` with tenant B set runs `SELECT`, `UPDATE`, `DELETE` on A's rows without the explicit filter: 0 rows each, and inserting a row for A fails `WITH CHECK`.
- Realtime: B's SSE stream receives no event about A's entities (`backend/api/realtime-sse.md`); analytics and search indexes are queried as B for A's marker.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker: `GET /api/v1/orders/<A's id>` as B's owner, with `X-Tenant-Id: A` | `404 ORDER_NOT_FOUND`, body equal to a random UUID's apart from `RequestId` |
| `PATCH /api/v1/products/<A's id>` as B with a valid body | `404`; A's product row byte-identical afterwards (`UpdatedAt` included) |
| `POST /api/v1/orders` as B with `Items[0].ProductId` = A's product | `404 PRODUCT_NOT_FOUND`; no order created; A's stock unchanged |
| Malformed id (`"1 OR 1=1"`, 10,000-char string) in the path | `400 VALIDATION_FAILED` before any query; never `500` |
| B's search for A's marker text | Empty result; export CSV of B contains no marker |
| B tries slug `"a-store"` that A already uses | Allowed for B when slugs are unique per tenant; a "slug taken" answer would leak A's existence |
| Job `Orders.Recalculate` with `TenantId: B`, `OrderId: A's` | No change, anomaly logged, job completes without retry storm |
| Cache warmed by A for `/api/v1/dashboard`, then B calls it | B gets its own numbers; cache key carries `TenantId` |
| New table added with `TenantId` and no RLS policy | Catalogue check fails CI with the table name |
| Data at 100×: tenant A has 2M orders, B has 20 | B's list answers within its budget using the `(TenantId, CreatedAt)` index; the sweep runs ~150 id routes in under 10 s in-process |
| Twice / parallel: the sweep runs in several workers | Each worker has its own database with its own A and B; markers include a UUID so workers never match each other |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { beforeAll, expect, test } from "bun:test"

const EXCLUDED = new Set(["GET /api/v1/public/products/:Slug"])
const IdRoutes = [...new Set(App.routes.filter((R) => R.method !== "ALL" && R.path.startsWith("/api/") && R.path.includes("/:")).map((R) => `${R.method} ${R.path}`))].filter((K) => !EXCLUDED.has(K))

const Comparable = async (R: Response) => JSON.stringify(await R.json(), (K, V) => (K === "RequestId" ? undefined : V))

let A: TTenantWorld
let B: TTenantWorld
beforeAll(async () => { [A, B] = [await CreateTenantWorld(), await CreateTenantWorld()] })

for (const Key of IdRoutes) {
  const [Method, Path] = Key.split(" ")
  test(`${Key}: tenant B cannot reach tenant A's record`, async () => {
    const Init = { method: Method, headers: { ...B.Headers.Owner, "X-Tenant-Id": A.TenantId }, body: Method === "GET" ? undefined : JSON.stringify(SampleBody(Key, B)) }
    const Before = await SnapshotTenant(A)
    const Foreign = await App.request(FillParams(Path, A), Init)
    const Missing = await App.request(FillParams(Path, A, () => crypto.randomUUID()), Init)
    expect(Foreign.status).toBe(404)
    expect(await Comparable(Foreign)).toBe(await Comparable(Missing))
    expect(await SnapshotTenant(A)).toEqual(Before)
  })
}
```

```sql
SELECT I.indexrelid::regclass AS "Index"
FROM pg_index I
JOIN pg_class C ON C.oid = I.indrelid AND C.relnamespace = 'public'::regnamespace
JOIN pg_attribute T ON T.attrelid = C.oid AND T.attname = 'TenantId' AND NOT T.attisdropped
WHERE I.indisunique AND NOT I.indisprimary AND NOT (T.attnum = ANY (I.indkey));
```

`CreateTenantWorld` builds one tenant with users per role, a marked record of every entity and their child rows; `FillParams(Path, World, Pick?)` maps each `:Param` to that world's id (or to `Pick()`); `SnapshotTenant` reads A's rows of the touched tables in a fixed order. `Comparable` drops the per-request `RequestId` only; code, message and details must match. The SQL runs in CI on the migrated test database and must return no rows (add a reviewed allow-list if a global unique key is intended).

Other stacks: Laravel feature tests looping `Route::getRoutes()`; Rails request specs generated from `Rails.application.routes`; Supabase projects test policies with `set local role authenticated` and a JWT claim per tenant.

## Verify

- [ ] `[M]` Removing the tenant condition from one service query turns its sweep test red.
- [ ] `[M]` Every test database creates two tenant worlds.
- [ ] `[S]` B's export, search and report bodies contain no `Tenant-A-Marker`.
- [ ] `[S]` Both catalogue queries (RLS and unique keys) return no rows in CI.
- [ ] `[A]` As `app_rw` with B set, unfiltered `UPDATE` of A's rows affects 0 rows.

## Pitfalls

- **One hand-written cross-tenant test per resource** → new endpoints ship without one → sweep generated from the routes.
- **Asserting only `404`** → the write happened before the check → snapshot A's rows after.
- **Testing with B's least privileged user** → admin-only paths never swept → B's owner.
- **Seeding only one tenant in tests** → every list test passes even without a filter → two tenants always.

## Related

`backend/data/multi-tenancy.md` · `security/row-level-security-postgres.md` · `security/idor-object-access.md` · `quality/testability/auth-matrix-tests.md` · `quality/testability/integration-db.md` · `backend/files/signed-urls-storage.md` · `backend/api/realtime-sse.md`
