# Public API next to the app's internal API

- **Situation:** "open the API to our customers' developers", "can the integration use the same endpoints as our frontend", a partner asks for API docs, admin endpoints next to app endpoints, "a frontend change broke the client's integration", separate limits for partners.
- **Skip when:** no third party calls the API; the mobile app alone is handled by `backend/api/versioning.md`.
- **Decision:** the public API is its own router under its own prefix (`/public/v1`, or the `api.` subdomain), authenticated only by scoped API keys, returning its own explicit response schemas and published with its own document and stability promise; the internal API (`/api/…`) serves our web and mobile apps with sessions only and may change with each release; staff and admin routes are a third router no key can reach. All three call the same service functions, so business rules and tenant filters exist once. Prefixes and codes are defaults when the project has none; the credential separation, explicit public schemas and tenant filters are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One partner integration: separate router, keys only, explicit public schemas |
| Standard | Several partners: scopes per route, public document, per-key limits, route inventory test |
| Advanced | API as a product: separate process for public traffic, sandbox keys, usage metering |

## Rules

### Minimum — always, never cut

- Three routers with separate middleware stacks: public (API key only), internal (session cookie or mobile session token only), admin (staff session plus staff permission).
- The public router ignores cookies entirely and the internal router ignores `Authorization: Bearer sk_…`; a credential valid for one surface is `401` on the other.
- Public responses are built by explicit public schemas (`PublicOrder`), never by returning the internal response; internal fields (`CostMinor`, `InternalNotes`, `TenantId`, `IsDeleted`, user emails) cannot appear.
- Tenant and permissions on the public API come from the key row (`backend/auth/api-keys.md`); a `TenantId` in the path, body or header is ignored.
- Another tenant's id on any surface is `404`, the same body as a missing id.
- Handlers on every router call the same service functions; no business rule is duplicated for the public API.

### Standard — adds

- Every public route declares the scope it needs (`Orders.Read`); a key without it gets `403 INSUFFICIENT_SCOPE { Scope }`.
- Public writes require `Idempotency-Key` (`backend/reliability/idempotency.md`); internal writes use it where the app retries.
- The public API is versioned with a deprecation policy (`backend/api/versioning.md`, `backend/api/api-deprecation-sunset.md`); the internal API changes in step with the apps, using expand and contract for the mobile app.
- The public document is generated only from the public router (`backend/api/openapi-docs.md`).
- Rate limits per key on the public API and per user on the internal API, in separate buckets, so a busy partner cannot exhaust app users' limits (`backend/reliability/rate-limit.md`).
- CORS: the public API answers no browser origins (server-to-server); the internal API allows exact app origins with credentials (`security/headers-cors-csrf.md`).
- A route-inventory test lists every route with its router, auth requirement, scope and response schema, and fails on a route under `/public` without a scope or on an admin path outside the admin router.

### Advanced — adds

- Public traffic runs as its own systemd unit and Nginx upstream (same code, same database pool limits) once partner load affects app latency.
- `sk_test_` keys see sandbox data only (`backend/auth/api-keys.md`); usage per key and endpoint is metered for billing or quotas (`backend/reliability/quotas-soft-limits.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Partner calls `GET /api/v1/orders` (internal) with a valid API key | `401`: the internal router does not read API keys |
| Attacker: a page on another site makes the victim's browser call `POST /public/v1/orders` with their app cookie | `401`: the public router ignores cookies, so there is nothing to forge |
| Key of tenant A asks for `GET /public/v1/orders/<tenant B order>` | `404 ORDER_NOT_FOUND`, the same as a random id |
| Key with `Orders.Read` sends `POST /public/v1/orders` | `403 INSUFFICIENT_SCOPE { Scope: "Orders.Write" }` |
| A `CostMinor` column is added to `Orders` for the internal screens | Not in `PublicOrder`; the public response is unchanged |
| An internal field is renamed for the new web screen | Partners unaffected: their mapper reads the service result, not the internal response |
| An admin route is accidentally registered under the public router | The route-inventory test fails in CI |
| Partner sends `X-Tenant-Id: <another tenant>` | Ignored; the key's tenant is used |
| Data at 100×: one partner pulls 1M orders at 50 requests/s while the app serves 300 users | `RateLimit.PublicKey` per key (default 600/min, `429 RATE_LIMITED` with `Retry-After`), keyset pages of at most 100 on `("TenantId", "CreatedAt", "Id")` (`backend/api/pagination.md`, `backend/api/delta-sync-endpoints.md`); app users sit in other buckets; at Advanced a separate process keeps app p95 unchanged |
| Twice / parallel: partner retries `POST /public/v1/orders` after a timeout | Same `Idempotency-Key` → the first response replayed; one order |

## Example — Standard, Bun + Hono

```ts
export const PublicOrder = z.object({ Id: z.uuid(), Number: z.string(), Status: z.string(), TotalMinor: z.string(), Currency: z.string(), CreatedAt: z.string() })

export const RequireScope = (Scope: string) => createMiddleware<AppEnv>(async (c, Next) => {
  if (!c.get("Principal").Scopes.has(Scope)) throw new AppError("INSUFFICIENT_SCOPE", 403, { Scope })
  await Next()
})

export const PublicV1 = new Hono<AppEnv>()
PublicV1.use("*", ApiKeyAuth, RunInKeyTenant, RateLimit("PublicKey", (c) => c.get("Principal").Id))
PublicV1.get("/orders/:Id", RequireScope("Orders.Read"), zValidator("param", z.object({ Id: z.uuid() })), async (c) => {
  const Order = await OrdersService.Get(c.get("Principal").TenantId, c.req.valid("param").Id)
  return c.json({ Success: true, Data: PublicOrder.parse({ ...Order, TotalMinor: String(Order.TotalMinor), CreatedAt: Order.CreatedAt.toISOString() }) })
})

App.route("/public/v1", PublicV1)
App.route("/api/v1", InternalV1)
App.route("/admin", AdminRoutes)
```

`ApiKeyAuth` is the middleware of `backend/auth/api-keys.md` (format check, hash lookup, revoked and expired keys refused, `Principal` set from the key row); `RunInKeyTenant` sets the tenant context from `Principal.TenantId` the way `backend/data/multi-tenancy.md` does for sessions. `InternalV1` uses the session middleware and never `ApiKeyAuth`; `AdminRoutes` adds `Require("Staff.Admin")`. `PublicOrder.parse` strips every field not in the public schema.

Other stacks: Laravel uses separate route files and guards (`auth:sanctum` vs `auth:api-key`); NestJS separate modules with their own guards.

## Verify

- [ ] `[M]` An API key on an internal route and a session cookie on a public route both return 401.
- [ ] `[M]` A response schema test shows `PublicOrder` has no field outside its allow-list after adding a column.
- [ ] `[S]` The route-inventory test fails when a public route lacks a scope.
- [ ] `[S]` Exhausting one key's limit leaves app users' requests unaffected.
- [ ] `[A]` The public process can be restarted without affecting the app's error rate.

## Pitfalls

- **Partners given the frontend's endpoints** → every UI change breaks an integration → a public router with its own schemas.
- **One auth middleware accepting cookie or key** → CSRF reaches partner endpoints and keys reach admin routes → one credential type per router.
- **Public handlers with their own queries** → rules and tenant filters drift → same services, different mappers.

## Related

`backend/auth/api-keys.md` · `backend/api/openapi-docs.md` · `backend/api/versioning.md` · `backend/auth/rbac.md` · `backend/data/multi-tenancy.md` · `backend/api/signed-requests-hmac-clients.md`
