# Delegated access: acting on behalf of another user

- **Situation:** "my assistant manages my calendar and replies to my clients", a manager on leave lets a deputy handle their requests, an accountant working inside the owner's account, a parent managing a child's account, "give him access to my stuff until Thursday".
- **Skip when:** support staff viewing a customer's account (`backend/auth/impersonation.md`); only approvals or assigned work are handed over during an absence (`Delegations` with a `Scope`, `backend/workflows/out-of-office-delegation.md`, which `backend/workflows/approvals.md` uses); an integration acting for the tenant (`backend/auth/service-accounts.md`).
- **Decision:** a delegation is a row granting a named delegate a listed subset of the grantor's permissions for a time window; the delegate keeps their own login and picks "act as" per request, the server re-checks the active delegation every time, the effective permissions are the delegation's list intersected with the grantor's **current** permissions, security-sensitive actions are never delegable, and every action is recorded with both people. The project's existing convention (permission names, error codes) wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One delegation type (assistant, deputy): grant, revoke, expiry, per-request check, both ids in audit |
| Standard | Permission subsets, grantor's activity view, notifications, admin-created delegations, blocked-action list tested |
| Advanced | Approval of the grant by an admin, delegation across tenants for family or agency accounts, per-record scope |

## Rules

### Minimum — always, never cut

- `AccessDelegations (TenantId, Id, GrantorId, DelegateId, Permissions text[], StartsAt, EndsAt, RevokedAt, CreatedBy)`; partial unique `(TenantId, GrantorId, DelegateId) WHERE RevokedAt IS NULL`; `CHECK (GrantorId <> DelegateId)` and `CHECK (EndsAt > StartsAt)`.
- The grantor can delegate only permissions they hold, and never these: change email, phone or password, 2FA and passkeys, sessions and devices, API keys, delegations themselves (no re-delegation), account deletion, payout or bank details, role management.
- The delegate sends `OnBehalfOf: <GrantorId>` on a request; the middleware loads the active delegation for `(TenantId, GrantorId, DelegateId)` at `now()` and computes `Delegation.Permissions ∩ PermissionsOf(Grantor)`; no row → `403 DELEGATION_NOT_ACTIVE`, a grantor in another tenant → the same `403`, nothing revealed.
- While acting, ownership filters use the grantor's id ("my orders" means the grantor's); the actor's own data is not mixed in.
- Audit rows and "last edited by" carry `ActorId` = delegate and `OnBehalfOf` = grantor (`backend/data/audit-log.md`); the UI shows "Sara for Ahmed".
- Revoking, deactivating or deleting either user, or the grantor losing a permission, takes effect on the next request (versioned cache key, no long-lived token holds the delegation).
- `EndsAt` given as a date means the end of that day in the tenant's zone (`DayBounds`, `backend/data/time-zones.md`), stored in UTC; windows at most 366 days.

### Standard — adds

- Grant screen: pick the delegate (a member of the same tenant), tick permissions from the grantor's own, set dates; the delegate is notified; both see the delegation in settings.
- The grantor sees an activity list of actions taken on their behalf (from the audit log, paginated, 90 days) and can revoke at once.
- A tenant admin with `Delegations.Manage` can create a delegation for a user on leave, with a reason, audited; the grantor is notified.
- Messages sent while acting (emails to clients) show the delegate's name "on behalf of" the grantor, never pretend to be the grantor.
- A route test enumerates the non-delegable routes and asserts `403 DELEGATION_FORBIDDEN_ACTION` with an active delegation holding every permission.

### Advanced — adds

- Grants above a sensitivity level (finance permissions) need an admin approval before `StartsAt` (`backend/workflows/approvals.md`).
- Per-record delegation (only these three clients) through `AccessDelegationItems (DelegationId, EntityType, EntityId)` applied as an extra filter.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Delegate acts on behalf of a user who never granted them anything | `403 DELEGATION_NOT_ACTIVE`, `Access.Denied` security event |
| `OnBehalfOf` set to a user id from another tenant | `403 DELEGATION_NOT_ACTIVE`, identical to the case above; no hint that the id exists |
| Grantor loses `Orders.Refund` while the delegation lists it | Effective set is the intersection: the delegate's next refund gets `403 FORBIDDEN` |
| Delegation "until Thursday" and the delegate acts Thursday 23:30 Cairo | Allowed: `EndsAt` is Friday 00:00 Africa/Cairo in UTC; at 00:01 `403 DELEGATION_NOT_ACTIVE` |
| Delegate tries to change the grantor's password or add a delegation for a third person | `403 DELEGATION_FORBIDDEN_ACTION`, whatever the permission list says |
| Delegate approves their own purchase request on behalf of the manager | Refused by the approvals rule: `403 SELF_APPROVAL_FORBIDDEN` |
| Grant with `Permissions` of 500 items or unknown strings | `400 VALIDATION_FAILED`: at most 50, each in the `PERMISSIONS` registry |
| Data at 100×: 20,000 active delegations, every request of 300 assistants carries `OnBehalfOf` | Index on `(TenantId, DelegateId, GrantorId) WHERE RevokedAt IS NULL`; the effective set cached by `(DelegationId, GrantorPermissionsVersion, DelegationVersion)` for 60 s |
| Twice / parallel: the grantor submits the same grant twice | Partial unique index: one active row; the second returns `409 DELEGATION_EXISTS` with the existing one |

## Example — Standard, Bun + Hono + Drizzle

```ts
const NonDelegable = new Set<TPermission>(["Account.ChangeEmail", "Account.ChangePassword", "Account.Mfa", "Account.Sessions", "ApiKeys.Manage", "Delegations.Manage", "Account.Delete", "Payouts.EditDestination", "Roles.Manage"])

export const ActOnBehalf = createMiddleware<AppEnv>(async (c, Next) => {
  const Header = c.req.header("OnBehalfOf")
  if (!Header) return Next()
  const GrantorId = z.string().uuid().safeParse(Header)
  if (!GrantorId.success) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "OnBehalfOf", Code: "invalid_uuid" }])
  const Tenant = c.get("Tenant")
  const Delegate = c.get("User")
  const [Row] = await db.select({ Id: AccessDelegations.Id, Permissions: AccessDelegations.Permissions })
    .from(AccessDelegations)
    .innerJoin(Memberships, and(eq(Memberships.TenantId, AccessDelegations.TenantId), eq(Memberships.UserId, AccessDelegations.GrantorId), eq(Memberships.Status, "Active")))
    .where(and(eq(AccessDelegations.TenantId, Tenant.Id), eq(AccessDelegations.DelegateId, Delegate.Id), eq(AccessDelegations.GrantorId, GrantorId.data),
      isNull(AccessDelegations.RevokedAt), lte(AccessDelegations.StartsAt, sql`now()`), gt(AccessDelegations.EndsAt, sql`now()`)))
  if (!Row) throw new AppError("DELEGATION_NOT_ACTIVE", 403)
  const GrantorHas = await PermissionsOfMember(Tenant.Id, GrantorId.data)
  const Effective = new Set(Row.Permissions.filter((P) => GrantorHas.has(P as TPermission) && !NonDelegable.has(P as TPermission)))
  c.set("Acting", { DelegationId: Row.Id, OnBehalfOf: GrantorId.data, Permissions: Effective })
  await Next()
})
```

`Require(Permission)` checks `c.get("Acting")?.Permissions` when present instead of the delegate's own set, and throws `403 DELEGATION_FORBIDDEN_ACTION` for any permission in `NonDelegable`. Services read `Acting.OnBehalfOf` as the owner id for ownership filters, and `WriteAudit` stores both ids. The example queries on each request for clarity; production reads the same row through the 60-second cache keyed with both versions.

Other stacks: Google Workspace mail delegation and Microsoft 365 "send on behalf" follow the same grant-and-intersect model; Laravel policies receive the acting context as a second argument.

## Verify

- [ ] `[M]` Acting for a user without an active delegation returns 403; so does acting after `EndsAt`.
- [ ] `[M]` A delegation listing every permission still cannot change the grantor's password or 2FA.
- [ ] `[M]` Audit rows for actions while acting hold both the delegate and the grantor.
- [ ] `[S]` Removing a permission from the grantor removes it from the delegate on the next request.
- [ ] `[S]` The grantor's activity view lists the delegate's actions and nothing from other tenants.
- [ ] `[A]` A finance delegation is inactive until an admin approves it.

## Pitfalls

- **Copying the grantor's role to the delegate** → powers outlive the window and grow with later role changes → per-request intersection.
- **Delegation stored in a long-lived token** → revocation waits for expiry → check the row (cached with a version) per request.
- **Delegate writes recorded as the grantor** → nobody can tell who did what → both ids everywhere.

## Related

`backend/auth/impersonation.md` · `backend/workflows/approvals.md` · `backend/auth/rbac.md` · `backend/data/audit-log.md` · `backend/data/time-zones.md` · `backend/auth/abac-policies.md`
