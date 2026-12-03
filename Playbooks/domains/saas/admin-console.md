# Internal admin console

- **Situation:** a back office for our own staff ("لوحة تحكم للفريق"), look up any tenant, change a plan, extend a trial, refund, unlock an account, see errors for one customer, "login as" a customer, who on our team did what.
- **Skip when:** the team is one or two founders using SQL with a written runbook (still log what you change). Impersonation mechanics: `backend/auth/impersonation.md`.
- **Decision:** the admin console is a separate surface (own routes, own staff identities with MFA, own roles) that reaches tenant data only through named, permission-checked actions, each requiring a reason and writing an audit row with the staff member, tenant and before/after; raw SQL and free-form editing of tenant rows are not features. Role names, routes and codes below are defaults when the project has none; the owner's rules and existing code win. Staff MFA, audit of every action, tenant context per action and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few staff, read views of tenants plus a handful of actions |
| Standard | Support, billing and engineering roles, impersonation, approvals for risky actions |
| Advanced | Large support team, regulated data, four-eyes approvals, access reviews, just-in-time access |

## Rules

### Minimum — always, never cut

- Staff accounts are separate from customer accounts (`StaffUsers`, or a platform flag that no tenant can grant); MFA required; sign-in from SSO when the company has one.
- Admin routes live under their own prefix and middleware (`/admin/*`), on a separate host if possible; customer sessions are rejected there, staff sessions are rejected on customer routes except through impersonation.
- Every action is a named endpoint (`ExtendTrial`, `ChangePlan`, `UnlockUser`, `IssueCredit`) with a Zod schema, a permission (`backend/auth/rbac.md`) and a required `Reason` (and ticket id if the project has tickets); missing reason → `400 REASON_REQUIRED`.
- Every action writes `AuditLogs` with `StaffId`, `TenantId`, action, before and after, reason, request id, in the same transaction (`backend/data/audit-log.md`). Reads of sensitive data (personal fields, payment details) are audited too.
- Actions load the tenant explicitly by id and set the tenant context for the duration; no query in the console runs without either an explicit tenant or a platform-wide permission.

### Standard — adds

- Staff roles: `support` (read, unlock, resend emails, impersonate read-only), `billing` (plans, credits, refunds), `engineering` (job retries, flags), `admin` (staff management). Least privilege by default.
- Search across tenants takes a query of 2–100 chars, returns limited fields (name, slug, plan, status, owner email masked) and is keyset-paginated, 50 per page; full detail opens one tenant at a time and is audited.
- Risky actions (refund above a threshold, delete tenant, change owner, export a tenant's data, disable MFA for a user) need a second staff approval: the request is stored, another staff member with the role approves, then it runs once.
- Money actions go through the same services as the product (`domains/billing/refunds.md`, `domains/billing/coupons.md`), with idempotency keys; the console never writes balances or invoice rows directly.
- Impersonation per `backend/auth/impersonation.md`: read-only by default, time-boxed, bannered, visible to the tenant.
- Customer-visible effects of staff actions say "by support" in the tenant's own audit view, without exposing the staff member's identity unless the owner wants it.
- The console masks personal data by default (`security/personal-data.md`); revealing a full value is a click with a reason and an audit row.
- Staff sessions expire after a short idle time (default 30 minutes) and staff removal revokes all sessions at once.
- Operational tools (retry a failed job, resend a webhook) are idempotent and audited like data changes.

### Advanced — adds

- Just-in-time access: support gets access to a tenant only after the tenant grants it or a ticket links them, for a time window.
- Quarterly access review lists every staff member, role and last use.
- Console on a private network or behind an identity-aware proxy; IP allow-list.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Support agent calls `ChangePlan` without the billing role | `403`; attempt audited |
| Action submitted with an empty or one-word reason | `400 REASON_REQUIRED` (minimum length from settings) |
| Staff member approves their own risky request | `403`; a different approver is required |
| Two staff extend the same trial at the same time | Each action is an atomic update with the expected current value; the second gets `409` with the new value |
| Staff member is removed while logged in | All staff sessions revoked; next request `401` |
| Console action on a tenant in deletion | Refused with `409 TENANT_DELETING` except actions allowed by offboarding (cancel deletion, export) |
| Customer's own admin views their audit log | Sees "Support changed plan from Basic to Pro, reason …"; never other tenants' rows |
| Old manual SQL fixes done before the console existed | Not migrated; a runbook rule says production fixes go through console actions or reviewed scripts that write audit rows |
| Data at 100×: 100k tenants, 10M audit rows | Search uses trigram and slug indexes, paginated; audit table indexed by `(TenantId, CreatedAt)` and `(StaffId, CreatedAt)`; no unbounded lists |
| Twice / parallel: a refund approval is clicked twice | The approval transition `pending → approved` succeeds once; the refund runs once with its idempotency key |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function AdminAction<S extends z.ZodTypeAny>(Name: string, Permission: TStaffPermission, Schema: S,
  Run: (Tx: TTx, Input: z.infer<S>, Staff: TStaff) => Promise<{ Before: unknown; After: unknown }>) {
  return async (C: Context) => {
    const Staff = RequireStaff(C, Permission)
    const Body = Schema.and(z.object({ TenantId: z.string().uuid(), Reason: z.string().trim().min(10).max(2000) })).parse(await C.req.json())
    const Result = await InTenant(Body.TenantId, async (Tx) => {
      const Change = await Run(Tx, Body, Staff)
      await Tx.insert(AuditLogs).values({
        TenantId: Body.TenantId, ActorType: "Admin", ActorId: Staff.Id, Action: Name,
        Before: Change.Before, After: Change.After, Reason: Body.Reason, RequestId: C.get("RequestId"),
      })
      return Change.After
    })
    return C.json(Result)
  }
}

AdminRoutes.post("/tenants/extend-trial", AdminAction("trial.extend", "Trials.Extend",
  z.object({ NewEndsAt: z.string().datetime({ offset: true }).transform((V) => new Date(V)) }),
  (Tx, Input) => ExtendTrial(Tx, Input.TenantId, Input.NewEndsAt)))
```

`NewEndsAt` is a strict ISO string, never `z.coerce.date()` (it turns `null` into 1970); `ExtendTrial` refuses a date in the past or more than 90 days ahead with `400`. A Zod failure maps to `400 VALIDATION_FAILED` (or the project's validation status) through the error handler (`backend/api/error-format.md`), with a missing or short `Reason` reported as `REASON_REQUIRED`; `RequireStaff` rejects customer sessions and checks MFA.

## Verify

- [ ] `[M]` A customer session gets 401/403 on every `/admin/*` route.
- [ ] `[M]` Every console action writes one audit row with staff id, tenant, reason, before and after.
- [ ] `[S]` A risky action cannot run without a second, different approver.
- [ ] `[S]` Personal fields are masked until revealed, and each reveal is audited.
- [ ] `[A]` Access review report lists every staff member with role and last use.

## Pitfalls

- **Admin flag on the customer user table** → a tenant bug grants platform access → separate staff identities.
- **Generic "edit any row" screens** → unaudited, unvalidated changes to money and status → named actions.
- **Console writing balances directly** → ledgers and invoices disagree → go through product services.

## Related

`backend/auth/impersonation.md` · `backend/data/audit-log.md` · `backend/auth/rbac.md` · `security/personal-data.md` · `domains/saas/feature-flags.md` · `domains/billing/refunds.md`
