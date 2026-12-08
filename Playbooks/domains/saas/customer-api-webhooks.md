# Customer API and webhooks in a SaaS

- **Situation:** "API access only on the Pro plan", the client's developer settings page (keys and webhook endpoints), "the client downgraded, what happens to their integration", a suspended tenant whose ERP keeps calling us, a branch manager creating a webhook that receives every branch's orders, "the employee who set up the integration left", API rate limits per plan.
- **Skip when:** no customer integrates with us. Key format, hashing and rotation: `backend/auth/api-keys.md`; the key's owner principal: `backend/auth/service-accounts.md`; signing, retries and SSRF checks of deliveries: `backend/reliability/webhooks-outgoing.md`; public router and schemas: `backend/api/public-vs-internal-api.md`. This file is the SaaS envelope around them.
- **Decision:** API keys and webhook endpoints are tenant-owned integration objects held by a service account, never by the employee who created them; they work only while the plan grants `Feature.Api` and the tenant status allows, their scopes are a subset of the creator's permissions (and branch scope) at creation, and an endpoint receives an event type only if its scopes include the read scope for that event, so a webhook never shows more than the same key could read through the API. Downgrade, suspension and cancellation pause or limit them by status and entitlement checks; nothing is deleted until offboarding purges the tenant. Names, limits and codes are defaults when the project has none; the owner's plans win. Tenant filter, scope ceiling and entitlement checks on every call stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few clients with keys and webhooks: entitlement gate, scope ceiling, status checks |
| Standard | Self-serve developer settings: plan rate limits, per-event scopes, pinned payload versions, usage shown, limits on keys and endpoints |
| Advanced | Partners and marketplaces: OAuth apps for third parties, IP allow-lists, partner keys acting on child tenants |

## Rules

### Minimum — always, never cut

- After the key is authenticated, one gate checks tenant status and `Feature.Api` on every public call (cached entitlements, `domains/saas/plans-limits.md`); missing entitlement → `403 FEATURE_DISABLED`.
- Tenant status (`domains/saas/tenant-offboarding.md`): `active` → normal; `canceled` or `suspended` → reads only, writes `403 TENANT_INACTIVE`; `pending_deletion` or `deleted` → `401 AUTH_INVALID`.
- Managing keys and endpoints needs `Integrations.Manage`; new keys and endpoints belong to a service account of the tenant (`backend/auth/service-accounts.md`), so removing the creator does not break the integration.
- Scopes are validated against the creator's current permissions at creation (`403` above them); a creator limited to some branches gives the key or endpoint the same `ScopeIds` (`backend/auth/scoped-access.md`).
- Every event type has one required read scope in code (`invoice.paid` → `Invoices.Read`); subscribing without it → `400 VALIDATION_FAILED` with `Code: "scope_missing"`; fan-out selects only endpoints whose scopes contain it, inside the event's tenant and branch scope.
- Payloads use the public schemas, never internal rows (`backend/api/public-vs-internal-api.md`).

### Standard — adds

- Rate limits from the plan (`ApiRequestsPerMinute`): one bucket per tenant and one per principal (key or service account) at half of it, so 50 keys do not multiply the allowance; over → `429 RATE_LIMITED` with `Retry-After` (`backend/reliability/tenant-fairness-noisy-neighbour.md`).
- Counts are plan limits taken by `TakeUnit`: `MaxApiKeys` (default 25) and `MaxWebhookEndpoints` (default 10); revoking or deleting releases the unit.
- Downgrade that removes `Feature.Api`: keys answer `403 FEATURE_DISABLED`, endpoints become `paused` and receive nothing; keys and endpoints are kept and resume on upgrade. Events during the pause are not delivered later unless the owner chose a buffer.
- Suspension pauses deliveries and keeps them pending for up to the 3-day retry window; reactivation resumes them; cancellation disables endpoints and the purge removes everything.
- Each endpoint pins `ApiVersion` at creation; payloads are rendered in that version until the tenant upgrades the endpoint (`backend/api/versioning.md`).
- API calls are metered per tenant (`domains/saas/usage-metering.md`, `EventKey = api:<RequestId>`) and shown in developer settings; delivery logs for 30 days per endpoint.
- Key and endpoint creation, scope changes, rotation and revocation are audited and visible in the tenant's audit log (`domains/saas/customer-facing-audit-log.md`).
- Test keys (`sk_test_`) belong to the tenant's sandbox, never to live data (`domains/saas/sandbox-test-mode.md`).

### Advanced — adds

- OAuth apps for third-party developers: the tenant admin grants an app a scope set; tokens are per tenant grant and revocable from settings.
- Per-key IP allow-lists and dedicated egress IPs for webhook deliveries.
- A reseller's keys act on a child tenant only through an explicit grant on that child (`domains/saas/reseller-partner-hierarchies.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Tenant A's key requests `GET /public/v1/orders/<B's order id>` | `404`, the same body as a missing id |
| Endpoint with only `Orders.Read` subscribes to `invoice.paid` | `400 VALIDATION_FAILED` with `Code: "scope_missing"`; nothing saved |
| Branch manager of Giza creates a webhook for `order.created` | Endpoint gets `ScopeIds = [Giza]`; Alexandria orders are never delivered to it |
| Tenant downgrades to a plan without API | Key calls `403 FEATURE_DISABLED`; endpoints `paused`; nothing deleted; upgrade restores both |
| Tenant suspended for non-payment; their ERP posts an order | `403 TENANT_INACTIVE`; `GET` calls still work; webhooks held up to 3 days |
| Employee who created the integration is removed | Key and endpoint belong to the service account and keep working; the removal is audited |
| 50 keys each sending at the per-key limit | Tenant bucket caps the total at the plan rate; extra calls `429 RATE_LIMITED` with `Retry-After` |
| Webhook URL `https://169.254.169.254/` or a host resolving to our private network | `400 WEBHOOK_URL_INVALID` at creation and again at delivery |
| Keys created before scopes existed | Migration gives each key its creator's role permissions at that moment and flags it "review scopes"; nothing is widened |
| Data at 100×: 10k tenants, 2M events a day, 30k endpoints | Fan-out is one query on `(TenantId)` plus a GIN index on `EventTypes`; entitlement and status cached per tenant for 60 s; deliveries capped per tenant in flight |
| Twice / parallel: "Create endpoint" double-clicked | Unique `(TenantId, Url)`: one endpoint, one unit taken; the second call returns the existing endpoint |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const WebhookEndpoints = pgTable("WebhookEndpoints", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull(),
  Url: text("Url").notNull(),
  Scopes: text("Scopes").array().notNull(),
  ScopeIds: uuid("ScopeIds").array(),
  EventTypes: text("EventTypes").array().notNull(),
  ApiVersion: text("ApiVersion").notNull(),
  Status: text("Status").notNull().default("active"),
  OwnerServiceAccountId: uuid("OwnerServiceAccountId").notNull(),
  CreatedAt: timestamp("CreatedAt", { withTimezone: true }).notNull().defaultNow(),
}, (T) => [uniqueIndex("WebhookEndpointsUrl").on(T.TenantId, T.Url), index("WebhookEndpointsEvents").using("gin", T.EventTypes)])

const WRITE = new Set(["POST", "PUT", "PATCH", "DELETE"])

export const PublicApiGate = createMiddleware<TEnv>(async (C, Next) => {
  const P = C.get("Principal")
  const Status = await TenantStatusCached(P.TenantId)
  if (Status === "deleted" || Status === "pending_deletion") throw new AppError("AUTH_INVALID", 401)
  if (Status !== "active" && WRITE.has(C.req.method)) throw new AppError("TENANT_INACTIVE", 403, { Status })
  const Ent = await Entitlements(P.TenantId)
  if (!Ent.Features.has("Feature.Api")) throw new AppError("FEATURE_DISABLED", 403, { Feature: "Feature.Api" })
  const PerMinute = Ent.Limits.get("ApiRequestsPerMinute") ?? 600
  const Tenant = await TakeToken(`Api:Tenant:${P.TenantId}`, PerMinute)
  const Key = Tenant.Ok ? await TakeToken(`Api:Principal:${P.Id}`, Math.ceil(PerMinute / 2)) : Tenant
  if (!Key.Ok) {
    C.header("Retry-After", String(Key.RetryAfter))
    throw new AppError("RATE_LIMITED", 429)
  }
  await Next()
})

export async function CreateEndpoint(Tx: TTx, TenantId: string, Row: TNewEndpoint) {
  const [Made] = await Tx.insert(WebhookEndpoints).values({ ...Row, TenantId }).onConflictDoNothing().returning()
  if (!Made) return (await Tx.select().from(WebhookEndpoints).where(and(eq(WebhookEndpoints.TenantId, TenantId), eq(WebhookEndpoints.Url, Row.Url))))[0]
  await TakeUnit(Tx, TenantId, "MaxWebhookEndpoints")
  return Made
}

export async function EndpointsFor(Tx: TTx, TenantId: string, EventType: string, BranchId: string | null) {
  const Scope = EVENT_SCOPES[EventType]
  if (!Scope) throw new AppError("EVENT_TYPE_UNKNOWN", 500)
  return Tx.select({ Id: WebhookEndpoints.Id, ApiVersion: WebhookEndpoints.ApiVersion }).from(WebhookEndpoints)
    .where(and(eq(WebhookEndpoints.TenantId, TenantId), eq(WebhookEndpoints.Status, "active"),
      arrayContains(WebhookEndpoints.EventTypes, [EventType]), arrayContains(WebhookEndpoints.Scopes, [Scope]),
      BranchId ? or(isNull(WebhookEndpoints.ScopeIds), arrayContains(WebhookEndpoints.ScopeIds, [BranchId])) : isNull(WebhookEndpoints.ScopeIds)))
}
```

`PublicApiGate` runs after the API key middleware on the public router only. `TenantStatusCached` and `Entitlements` are cached per tenant for 60 s and invalidated on plan or status change; `TakeToken` is the limiter of `backend/reliability/rate-limit.md`. `CreateEndpoint` runs in one transaction with the scope checks already done: the insert comes first, so a double click waits on the first insert's unique key, finds the row and takes no second unit, and a `402 PLAN_LIMIT_REACHED` from `TakeUnit` rolls the insert back. `EndpointsFor` runs in the fan-out job; `ScopeIds` `NULL` means all branches, and an event with no branch reaches only unscoped endpoints.

## Verify

- [ ] `[M]` A key of a tenant without `Feature.Api` gets `403 FEATURE_DISABLED` on every public route.
- [ ] `[M]` An endpoint never receives an event type its scopes could not read through the API.
- [ ] `[S]` Suspending a tenant turns writes into `403 TENANT_INACTIVE` and holds deliveries; reactivation delivers them.
- [ ] `[S]` Removing the employee who created a key leaves the integration working.
- [ ] `[A]` Revoking an OAuth app grant stops its tokens within a minute.

## Pitfalls

- **Keys owned by the employee** → integrations die when people leave, or ex-staff keep access → service-account ownership.
- **Webhooks subscribed to "all events"** → a low-privilege key reads payroll through webhooks → per-event scope check.
- **Deleting keys on downgrade** → the client's ERP needs reconfiguring after a one-week downgrade → disable by entitlement, keep the rows.
- **Per-key limits only** → a tenant multiplies its allowance with more keys → tenant bucket too.

## Related

`backend/auth/api-keys.md` · `backend/auth/service-accounts.md` · `backend/reliability/webhooks-outgoing.md` · `backend/api/public-vs-internal-api.md` · `domains/saas/plans-limits.md` · `domains/saas/tenant-offboarding.md`
