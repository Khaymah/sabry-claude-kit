# Sandbox and test mode for tenants

- **Situation:** "the client's developers need a test environment before going live", a "test mode" switch like Stripe, `sk_test_` keys, trying webhooks and imports without touching real data, "test invoices showed up in our revenue", a test email reached a real customer, resetting the sandbox.
- **Skip when:** only our own staging is needed (`devops/staging-environment.md`); a provider's sandbox for one integration (`integrations/provider-sandbox-testing.md` owns sandbox connections and `IsTest` on provider records).
- **Decision:** a tenant's sandbox is a separate tenant row (`Kind = 'sandbox'`, `LiveTenantId` pointing at the live tenant), so every existing isolation layer (tenant filter, RLS, cache keys, file paths, numbering) keeps test and live data apart with no `IsTest` flag to forget; access comes from the live tenant's membership with `Sandbox.Use`, test keys belong to the sandbox tenant, and every outbound side effect (email, SMS, payments, e-invoice submission, usage billing) checks the tenant kind and goes to a sink or a provider sandbox, never to the real world. Names, limits and codes are defaults when the project has none; the owner's rules win. Separate tenant ids, no live credentials in a sandbox and sandbox data excluded from every business number stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Integrators need test keys: one sandbox per live tenant, outbound sinks, excluded from billing |
| Standard | Self-serve sandbox: reset, small limits, captured emails visible, promote configuration to live |
| Advanced | Several sandboxes per tenant, masked copies of live data, sandbox clocks to fast-forward subscriptions |

## Rules

### Minimum — always, never cut

- `Tenants.Kind` = `live | sandbox`; a sandbox row has `LiveTenantId`; partial unique index on `LiveTenantId WHERE "Kind" = 'sandbox'` (one sandbox per live tenant).
- Access: membership is resolved through `LiveTenantId` (no separate memberships, no seats); without `Sandbox.Use` on the live tenant → `404`. Switching is the explicit tenant switch of `backend/auth/multi-org-membership-switching.md`.
- `sk_test_` keys exist only on sandbox tenants and `sk_live_` only on live ones; a mismatch found at lookup → `401 AUTH_INVALID` (`backend/auth/api-keys.md`).
- Outbound adapters branch on `Kind` in one place: email goes to the sandbox inbox, SMS and WhatsApp are recorded but not sent, payments only through `Sandbox` connections (`400 CONNECTION_MODE_MISMATCH` for a live one), customer webhooks are delivered (they are what integrators test).
- E-invoice submission from a sandbox goes to the tax authority's pre-production environment or nowhere, never to production (`domains/accounting/e-invoice-egypt.md`).
- Platform revenue, MRR, usage billing, health scores and analytics filter `Kind = 'live'`; sandbox usage is never invoiced (`domains/saas/usage-metering.md`).
- Live data is never copied into a sandbox by default; personal data in a sandbox is whatever the integrator typed.

### Standard — adds

- Sandbox limits are their own entitlements (default 1,000 creates of each kind a day, 100 MB storage, 10 webhook endpoints) enforced by `TakeUnit` (`domains/saas/plans-limits.md`); over → `402 PLAN_LIMIT_REACHED`.
- `SendingTier = 'held'` on sandboxes, so even a bug in an adapter cannot send through the live path (`domains/saas/signup-fraud-abuse.md`).
- Reset: status `resetting` by a guarded update, the purge of `domains/saas/tenant-offboarding.md` deletes the sandbox's rows and files in batches, defaults are reseeded, status back to `active`; jobs for a `resetting` tenant exit. Keys survive only if the admin ticks "keep keys".
- Promote to live: configuration objects only (settings, templates, custom field definitions, roles) with a diff preview; each item applies with the live row's `Version` (`409 EDIT_CONFLICT` per item); data rows, keys and webhook endpoints are never promoted.
- The UI shows a permanent "TEST" banner from the session's tenant kind; captured emails and SMS are listed in the sandbox for 7 days.
- Sandboxes with no activity for 90 days are purged after two notices; the live tenant's cancellation and purge include its sandbox.

### Advanced — adds

- Several named sandboxes per live tenant (`MaxSandboxes`), each its own tenant.
- Masked copy of live data into a sandbox on request, through `backend/data/data-masking-nonprod.md`, audited.
- Test clocks: a per-sandbox time offset used by subscription and reminder jobs to simulate renewals.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `sk_test_` key requests a live order id | Different `TenantId`: `404` |
| Sandbox order confirmation addressed to a real customer email | Stored in the sandbox inbox; nothing sent |
| Admin adds a live Paymob key to the sandbox | `400 CONNECTION_MODE_MISMATCH`; sandbox holds sandbox connections only |
| Sandbox issues 500 invoices | Not in revenue, VAT reports, MRR or usage invoices; numbered by the sandbox's own `DocumentCounters` |
| User removed from the live tenant | Sandbox access gone on the next request (membership resolved through `LiveTenantId`) |
| Reset clicked while an import job is running in the sandbox | Guarded `active → resetting`; the import sees the status at its next chunk and stops; purge runs after |
| Promote a template edited in live since the sandbox copy | That item `409 EDIT_CONFLICT` with both versions; other items apply |
| Live tenant canceled | Sandbox is read-only with it and purged with it |
| Old tenants whose test data sits in live tables with `IsTest = true` | Left as is and still filtered by `IsTest`; new testing moves to the sandbox tenant |
| Data at 100×: 10k sandboxes, mostly idle | Same tables and indexes; platform reports filter `Kind` through the tenant join; inactive purge runs in batches per tenant |
| Twice / parallel: "Create sandbox" clicked twice | Partial unique index: one sandbox; the second call returns its id |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function GetOrCreateSandbox(LiveTenantId: string) {
  return db.transaction(async (Tx) => {
    const [Live] = await Tx.select({ Id: Tenants.Id, Name: Tenants.Name, Kind: Tenants.Kind, Status: Tenants.Status }).from(Tenants)
      .where(and(eq(Tenants.Id, LiveTenantId), eq(Tenants.Kind, "live")))
    if (!Live || Live.Status !== "active") throw new AppError("NOT_FOUND", 404)
    const [Created] = await Tx.insert(Tenants)
      .values({ Name: `${Live.Name} (sandbox)`, Kind: "sandbox", LiveTenantId: Live.Id, Status: "active", SendingTier: "held" })
      .onConflictDoNothing({ target: Tenants.LiveTenantId, where: sql`"Kind" = 'sandbox'` }).returning({ Id: Tenants.Id })
    if (Created) {
      await SeedTenantDefaults(Tx, Created.Id)
      return Created.Id
    }
    const [Existing] = await Tx.select({ Id: Tenants.Id }).from(Tenants)
      .where(and(eq(Tenants.LiveTenantId, Live.Id), eq(Tenants.Kind, "sandbox")))
    return Existing.Id
  })
}

export async function SandboxMembership(SandboxId: string, UserId: string) {
  const [Row] = await db.select({ Role: Memberships.Role }).from(Tenants)
    .innerJoin(Memberships, and(eq(Memberships.TenantId, Tenants.LiveTenantId), eq(Memberships.UserId, UserId), eq(Memberships.Status, "active")))
    .where(and(eq(Tenants.Id, SandboxId), eq(Tenants.Kind, "sandbox")))
  if (!Row || !HasPermission(Row.Role, "Sandbox.Use")) throw new AppError("NOT_FOUND", 404)
  return Row.Role
}

export async function SendMail(Tenant: { Id: string; Kind: string }, Message: TMail) {
  if (Tenant.Kind === "sandbox") return SandboxInbox.Store(Tenant.Id, Message)
  return Mail.Send(Message)
}
```

`LiveTenantId` passed to `GetOrCreateSandbox` is the session's tenant after a `Sandbox.Use` check, never a body field. The conflict target names the partial unique index, so a clash on any other unique key (a slug) still raises instead of returning no id. The same `Kind` branch as `SendMail` sits in the SMS, WhatsApp, payment and e-invoice adapters, and an adapter test asserts that a sandbox tenant never reaches a live client.

## Verify

- [ ] `[M]` A test key cannot read any live row; a live key cannot read sandbox rows.
- [ ] `[M]` No email, SMS or live payment call leaves the system for a sandbox tenant (adapter test per channel).
- [ ] `[M]` Revenue, MRR and usage invoices exclude sandbox tenants.
- [ ] `[S]` Reset removes all sandbox rows and files and leaves the live tenant untouched.
- [ ] `[A]` A test clock advanced 31 days renews a sandbox subscription without touching live billing.

## Pitfalls

- **`IsTest` column on every table** → one forgotten filter puts test invoices in revenue → sandbox as its own tenant.
- **Test mode as a session toggle on the live tenant** → writes land in live data → switch tenants.
- **Adapters that read "test mode" from settings** → a misconfigured setting sends real SMS → branch on the tenant kind in code.
- **Promoting data rows** → test customers and orders appear in live → configuration only.

## Related

`integrations/provider-sandbox-testing.md` · `backend/auth/api-keys.md` · `backend/data/multi-tenancy.md` · `domains/saas/tenant-offboarding.md` · `domains/saas/plans-limits.md` · `devops/staging-environment.md`
