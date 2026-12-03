# Authorization matrix tests

- **Situation:** "make sure a cashier can't refund", "which roles can call which endpoint", a new route someone forgot to protect, a permissions screen the client edits, a pentest finding about a missing role check, "the button is hidden but the API still works".
- **Skip when:** the app has one kind of signed-in user and no admin area; the ownership and cross-tenant tests (`quality/testability/tenant-isolation-tests.md`) are then enough. Designing roles and permissions: `backend/auth/rbac.md`.
- **Decision:** one committed table maps every API route to the expected outcome for every role, including anonymous (`Allow`, `401`, `403`, `404`); a test reads the app's registered routes and fails when a route is missing from the table or the table names a route that no longer exists, then calls each route as each role through the HTTP layer and asserts the outcome, and for denied writes that nothing changed. The project's role names and status codes win; deny by default and "the database is unchanged after a denial" are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Two or more roles, or any admin route: route coverage check plus denied-role tests on every write |
| Standard | Configurable roles, staff dashboards: full route × role matrix in CI |
| Advanced | Policies beyond roles (amount limits, branches), field-level rules: allow/deny rows per policy and per sensitive field |

## Rules

### Minimum — always, never cut

- The route list comes from the app itself (`App.routes` in Hono), never typed by hand; a route without a matrix row fails the test with its method and path.
- Anonymous is a role in the table: every non-public route expects `401 AUTH_REQUIRED` without a token, with an expired token and with a token signed by another key.
- A role without the permission gets `403`; a record the caller may not see (another user's or another tenant's) is `404`, the same body as a missing id (`backend/auth/rbac.md`).
- Every denied write is followed by a database check: the target row, its child rows and the outbox are unchanged, and no job was enqueued.
- Requests go through the HTTP layer with real tokens (`CreateSignedInUser` per role), never by calling the handler with a faked `User` in context.
- The denial happens before validation and before any provider call: a forbidden caller with an invalid body still gets `403`, not `400`.

### Standard — adds

- The matrix lives in `Test/AuthMatrix.ts`, reviewed like code; changing a cell needs a PR line saying who asked for it.
- Roles in the test are built from the same seeded role definitions as production (`RolePermissions`), plus one custom role the client could create, with a single permission.
- A user whose role was removed mid-session is denied on the next sensitive request (`PermissionsVersion` bump), and a disabled user's token gets `401`.
- Bulk endpoints are tested with a mix of allowed and foreign ids: only the allowed ones change, the rest are reported as not found.
- Admin routes are reachable only under the admin prefix with their own permission; the same action through a customer route with a flag is a missing row, not a feature.

### Advanced — adds

- Each policy (`CanApproveRefund`) has rows on both sides of each limit (amount just under and at the limit, other branch, wrong status).
- Field-level rules: for each sensitive field (`CostMinor`, `Salary`, `NationalId`), the response for a role without the permission lacks the key entirely.

## Edge cases

| Case | Expected behaviour |
|---|---|
| A developer adds `DELETE /api/v1/products/:Id` without a guard and without a matrix row | The coverage test fails naming the route; the route-declaration rule of `backend/auth/rbac.md` fails too |
| Cashier calls `POST /api/v1/orders/:Id/refund` with an invalid body | `403 FORBIDDEN`; no `VALIDATION_FAILED` details are leaked to a caller without the permission |
| Cashier's refund attempt on a valid order | `403`; `Refunds` row count, order status, ledger and `Outbox` unchanged |
| Customer opens another customer's order in the same tenant | `404 ORDER_NOT_FOUND`, same body as a random id (only `RequestId` differs) |
| Attacker: forged JWT with `"Role": "Owner"` signed by another key, or `alg: none` | `401`; claims are never read from an unverified token (`security/jwt-pitfalls.md`) |
| Manager's role removed while signed in | Next refund request `403` immediately; read routes follow the token lifetime documented in `backend/auth/rbac.md` |
| Custom role with only `Orders.View` | Every write route `403`; `GET` order routes allowed |
| Bulk archive of 50 ids, 3 owned by another tenant | 47 archived; response lists 3 not found; the other tenant's rows untouched |
| Data at 100×: 300 routes × 7 roles = 2,100 cases | Tokens minted once per role, read cases share one fixture world, write cases build their own; in-process `App.request` at ~2 ms keeps the file under 15 s |
| Twice / parallel: two matrix files run in parallel workers | Each worker has its own database and fixture world (`quality/testability/integration-db.md`); no shared users |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { beforeAll, expect, test } from "bun:test"

type TRole = "Anonymous" | "Customer" | "Cashier" | "Manager" | "Owner"
type TExpect = "Allow" | 401 | 403 | 404

export const AUTH_MATRIX: Record<string, Record<TRole, TExpect>> = {
  "GET /api/v1/orders/:Id": { Anonymous: 401, Customer: "Allow", Cashier: "Allow", Manager: "Allow", Owner: "Allow" },
  "POST /api/v1/orders/:Id/refund": { Anonymous: 401, Customer: 403, Cashier: 403, Manager: "Allow", Owner: "Allow" },
  "PUT /api/v1/settings/payments": { Anonymous: 401, Customer: 403, Cashier: 403, Manager: 403, Owner: "Allow" },
}

const Registered = [...new Set(App.routes.filter((R) => R.method !== "ALL" && R.path.startsWith("/api/")).map((R) => `${R.method} ${R.path}`))]

test("every API route has a matrix row, and every row a route", () => {
  expect(Registered.filter((K) => !(K in AUTH_MATRIX))).toEqual([])
  expect(Object.keys(AUTH_MATRIX).filter((K) => !Registered.includes(K))).toEqual([])
})

let Shared: TAuthWorld
beforeAll(async () => { Shared = await CreateAuthWorld() })

for (const [Key, Row] of Object.entries(AUTH_MATRIX)) {
  const [Method, Path] = Key.split(" ")
  for (const [Role, Expected] of Object.entries(Row) as [TRole, TExpect][]) {
    test(`${Key} as ${Role} → ${Expected}`, async () => {
      const World = Method === "GET" ? Shared : await CreateAuthWorld()
      const Before = await SnapshotTouched(World)
      const Res = await App.request(FillParams(Path, World), { method: Method, headers: World.Headers[Role], body: Method === "GET" ? undefined : JSON.stringify(SampleBody(Key, World)) })
      if (Expected === "Allow") {
        expect([401, 403, 404]).not.toContain(Res.status)
        expect(Res.status).toBeLessThan(500)
        return
      }
      expect(Res.status).toBe(Expected)
      expect(await SnapshotTouched(World)).toEqual(Before)
    })
  }
}
```

`CreateAuthWorld` creates a tenant, one user per role (from the seeded role definitions), an order owned by the customer, and returns `Headers[Role]` (no `Authorization` for `Anonymous`). `FillParams` replaces `:Id` with the world's ids; `SampleBody` returns a valid body per route; `SnapshotTouched` reads the world's orders, refunds, settings and `Outbox` rows for that tenant. `App.routes` lists one entry per handler, hence the `Set`.

Other stacks: Express `app._router.stack` is internal; prefer a route registry the app exports; Laravel `Route::getRoutes()`; ASP.NET Core `EndpointDataSource`; Next.js route handlers listed from the `app/api` folder.

## Verify

- [ ] `[M]` Adding a route without a matrix row fails the coverage test with that route's name.
- [ ] `[M]` Removing `Require("Orders.Refund")` from the refund route turns the Cashier row red.
- [ ] `[S]` Every denied write case asserts the snapshot is unchanged.
- [ ] `[S]` The custom single-permission role row exists for each module.
- [ ] `[A]` A role without `Products.ViewCost` gets product responses without `CostMinor`.

## Pitfalls

- **Matrix typed from the docs instead of `App.routes`** → new routes never enter it → generate the route list from the app.
- **Asserting only the status code** → a `403` after the write already happened passes → database unchanged after denials.
- **Testing the frontend's hidden buttons** → the API stays open → HTTP-level tests per role.
- **`403` for another tenant's record** → existence leaks → `404`.

## Related

`backend/auth/rbac.md` · `quality/testability/tenant-isolation-tests.md` · `security/idor-object-access.md` · `security/jwt-pitfalls.md` · `quality/testability/test-data.md` · `quality/testability/test-strategy.md`
