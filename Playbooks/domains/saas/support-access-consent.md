# Support access with the customer's consent

- **Situation:** "support may only open our account when we allow it", enterprise security questionnaires asking who at the vendor can see our data, "grant support access for 24 hours" in settings, support asking the client for access on a ticket, revoking access, emergency access during a security incident, "support looked at our data without asking".
- **Skip when:** staff never touch tenant data (only metadata and billing). Impersonation mechanics: `backend/auth/impersonation.md`; the staff console, roles and four-eyes approvals: `domains/saas/admin-console.md`; server break-glass for engineers: `devops/break-glass-access.md`.
- **Decision:** staff reach a tenant's data (record views in the console, impersonation, revealing masked fields, data exports) only while the tenant has an active `SupportAccessGrants` row created or approved by one of its admins: scoped `read` or `write`, time-boxed (default 24 h, at most 7 days), revocable at once and checked on every staff request; without one, staff see only account metadata. Emergency access without consent needs two staff, lasts at most 4 hours, notifies the tenant at once and is reviewed after. Every staff access shows in the tenant's audit log. Durations, policies and codes are defaults when the project has none; the owner's contracts win. The per-request grant check, audit and the tenant's ability to revoke stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Tenant admins can grant read access for a period; staff data routes check it |
| Standard | Staff request flow, write scope, per-tenant policy, impersonation bound to the grant, revocation, emergency path |
| Advanced | Region-restricted staff, grants per ticket and per staff member, customer-managed approval in their own SSO |

## Rules

### Minimum — always, never cut

- `SupportAccessGrants(TenantId, Scope, Source tenant|request|emergency, GrantedBy, StartsAt, ExpiresAt, RevokedAt)`; partial index `(TenantId, ExpiresAt) WHERE "RevokedAt" IS NULL`.
- Granting and revoking need `Support.Grant` in the tenant (owners and admins); the tenant comes from the session; duration 1–168 hours, else `400 VALIDATION_FAILED`.
- Every staff route that reads or writes tenant records calls `ActiveGrant(TenantId, Scope)` per request, uncached, so a revoke takes effect on the next request; none → `403 SUPPORT_ACCESS_REQUIRED` on the staff side, with a "request access" action.
- Without a grant, staff see a fixed metadata allowlist: tenant name, plan, status, seat and usage counters, our own invoices and payments, error counts. No customer records, messages, files or personal data of the tenant's customers.
- Each staff access under a grant writes audit rows on the tenant (`domains/saas/customer-facing-audit-log.md`), with the grant id.

### Standard — adds

- Tenant policy `SupportAccessPolicy`: `ask` (default), `always_read` (a standing read grant the tenant can turn off) or `never` (emergency only).
- Request flow: staff create `SupportAccessRequests` with scope, hours, reason (10–500 chars) and ticket id; tenant admins are notified in-app and by email; the email links to the app, approval happens only in a signed-in admin session, never by the link alone; requests expire after 72 h.
- Approval is a guarded `pending → approved` update that creates the grant in the same transaction; denial records who and when.
- Impersonation under a grant: the session's `ExpiresAt` is the earlier of 30 minutes and the grant's expiry; writes need a `write` grant (`403 IMPERSONATION_READ_ONLY` otherwise); the impersonation guard re-checks the grant on each request (`backend/auth/impersonation.md`).
- Emergency: `Source = emergency` needs a second staff approver with the security role (`domains/saas/admin-console.md`), lasts at most 4 h, the tenant owner is notified immediately unless a legal order forbids it (lawyer decides), and a review row must be closed within 5 working days (`security/breach-response-runbook.md`).
- Tenant settings list active and past grants with every access made under them; "Revoke" sets `RevokedAt` and ends open impersonation sessions.
- For a reseller's client, the client's own admins grant; partner staff are not platform staff and use the partner switch (`domains/saas/reseller-partner-hierarchies.md`).

### Advanced — adds

- Grants limited to named staff members or to staff in the tenant's data region (`architecture/data-residency-multi-region.md`).
- The tenant approves requests through its own SSO step-up (`backend/auth/step-up-auth.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Staff opens a tenant's orders with no active grant | `403 SUPPORT_ACCESS_REQUIRED`; metadata page still loads; "request access" offered |
| Grant expires during an impersonation session | Next request `401 IMPERSONATION_ENDED`; no extension without a new grant |
| Tenant admin revokes while staff has the record open | Next staff request `403 SUPPORT_ACCESS_REQUIRED`; impersonation ended |
| Read grant, staff submits a form while impersonating | `403 IMPERSONATION_READ_ONLY` |
| Admin sets 30 days | `400 VALIDATION_FAILED`, `Max: 168` hours |
| Admin of tenant A approves a request id of tenant B | Update filtered by session tenant: `404` |
| A member without `Support.Grant` follows the email link | Signs in, then `403`; the request stays pending |
| One staff member starts emergency access alone, or approves their own | `403`; a different approver is required |
| Policy `never` and an active security incident | Only the emergency path; tenant notified at once |
| Data at 100×: 100k tenants, 2,000 staff data requests a minute | Each check is one probe on the partial index `(TenantId, ExpiresAt)`; no cache, so revocation is immediate |
| Twice / parallel: admin clicks "Approve" twice | Guarded `pending → approved` matches once; one grant |
| Old tenants before the policy existed | Policy set by the owner's announced default (`ask`); open tickets get one request each; nothing silently `always_read` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const SupportAccessGrants = pgTable("SupportAccessGrants", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull(),
  Scope: text("Scope").$type<TScope>().notNull(),
  Source: text("Source").notNull(),
  GrantedBy: uuid("GrantedBy"),
  RequestId: uuid("RequestId"),
  StartsAt: timestamp("StartsAt", { withTimezone: true }).notNull().defaultNow(),
  ExpiresAt: timestamp("ExpiresAt", { withTimezone: true }).notNull(),
  RevokedAt: timestamp("RevokedAt", { withTimezone: true }),
}, (T) => [index("SupportGrantsActive").on(T.TenantId, T.ExpiresAt).where(sql`"RevokedAt" IS NULL`)])

export const SupportAccessRequests = pgTable("SupportAccessRequests", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull(),
  StaffId: uuid("StaffId").notNull(),
  Scope: text("Scope").$type<TScope>().notNull(),
  Reason: text("Reason").notNull(),
  Hours: integer("Hours").notNull(),
  Status: text("Status").notNull().default("pending"),
  ExpiresAt: timestamp("ExpiresAt", { withTimezone: true }).notNull(),
})

export async function ActiveGrant(TenantId: string, Needed: TScope) {
  const [Grant] = await db.select({ Id: SupportAccessGrants.Id, ExpiresAt: SupportAccessGrants.ExpiresAt }).from(SupportAccessGrants)
    .where(and(eq(SupportAccessGrants.TenantId, TenantId), isNull(SupportAccessGrants.RevokedAt),
      lte(SupportAccessGrants.StartsAt, sql`now()`), gt(SupportAccessGrants.ExpiresAt, sql`now()`),
      Needed === "write" ? eq(SupportAccessGrants.Scope, "write") : inArray(SupportAccessGrants.Scope, ["read", "write"])))
    .orderBy(SupportAccessGrants.ExpiresAt).limit(1)
  if (!Grant) throw new AppError("SUPPORT_ACCESS_REQUIRED", 403, { TenantId, Scope: Needed })
  return Grant
}

export async function ApproveRequest(TenantId: string, AdminId: string, RequestId: string) {
  return db.transaction(async (Tx) => {
    const [Req] = await Tx.update(SupportAccessRequests).set({ Status: "approved" })
      .where(and(eq(SupportAccessRequests.Id, RequestId), eq(SupportAccessRequests.TenantId, TenantId),
        eq(SupportAccessRequests.Status, "pending"), gt(SupportAccessRequests.ExpiresAt, sql`now()`)))
      .returning()
    if (!Req) throw new AppError("NOT_FOUND", 404)
    const Hours = Math.min(Math.max(Req.Hours, 1), 168)
    const [Grant] = await Tx.insert(SupportAccessGrants).values({
      TenantId, Scope: Req.Scope, Source: "request", GrantedBy: AdminId, RequestId: Req.Id,
      ExpiresAt: sql`now() + make_interval(hours => ${Hours})`,
    }).returning({ Id: SupportAccessGrants.Id })
    await WriteAudit(Tx, { TenantId, ActorId: AdminId, Action: "SupportAccess.Granted", EntityType: "SupportAccessGrant", EntityId: Grant.Id,
      Changes: { Scope: [null, Req.Scope], Hours: [null, Hours] }, Reason: Req.Reason })
    return Grant
  })
}
```

`ActiveGrant` is called by the staff middleware for every route marked as tenant data, with the tenant id of the console action (`domains/saas/admin-console.md`); `ApproveRequest` takes `TenantId` and `AdminId` from the admin's session after a `Support.Grant` check. The grant expiry is computed by the database clock, so app server skew cannot stretch it.

## Verify

- [ ] `[M]` Every staff route touching tenant records fails without a grant (route inventory test).
- [ ] `[M]` Revoking a grant blocks the very next staff request.
- [ ] `[S]` Impersonation under a read grant cannot write and ends at the grant's expiry.
- [ ] `[S]` Emergency access requires two different staff members and notifies the tenant.
- [ ] `[A]` A grant limited to the Egypt region refuses staff outside it.

## Pitfalls

- **Checking the grant only when the session starts** → access continues after revoke or expiry → check per request.
- **Approve-by-email-link** → anyone with the email grants access → approve in a signed-in admin session.
- **Caching the grant check** → revocation lags by the cache TTL → uncached indexed probe.
- **Metadata pages that embed customer records** → consent bypassed by "just the overview" → fixed allowlist.

## Related

`backend/auth/impersonation.md` · `domains/saas/admin-console.md` · `domains/saas/customer-facing-audit-log.md` · `devops/break-glass-access.md` · `security/breach-response-runbook.md` · `backend/data/audit-log.md`
