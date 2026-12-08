# Service accounts (non-human users)

- **Situation:** "a user for the ERP integration", a bot that posts orders, a nightly sync, Zapier or n8n acting in a tenant, machine-to-machine access with OAuth client credentials, "the integration stopped when the employee who set it up left".
- **Skip when:** the integration acts as a specific person who granted it (that is delegated OAuth or `backend/auth/delegated-access.md`). Key format, hashing, rotation and per-key limits: `backend/auth/api-keys.md`; this file is the principal that owns those keys.
- **Decision:** a service account is a principal of its own (a `ServiceAccounts` row, not a fake user), owned by the tenant, never by the employee who made it; it has roles like a user but no password, no sign-in, no 2FA and no seat, authenticates only with its API keys or client credentials, and every action is audited with `ActorType = 'Service'` and the account's name. The project's existing convention (role tables, error codes) wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One or two integrations per tenant: service principal, roles, keys belong to it, audit actor type |
| Standard | Tenants create their own: management screen, scoped roles, owner of record, expiry, inactivity alerts |
| Advanced | Public API platform: OAuth client credentials with short-lived tokens, IP allow-lists, per-account quotas |

## Rules

### Minimum — always, never cut

- `ServiceAccounts (TenantId, Id, Name, Description, CreatedBy, ResponsibleUserId, Status, DisabledAt)`; the name is unique per tenant and shown wherever an actor name appears.
- Roles come from the same `Roles` table as users (`backend/auth/rbac.md`), linked through `ServiceAccountRoles (TenantId, ServiceAccountId, RoleId)`, the same shape as rbac's `UserRoles` and only for roles of the same tenant; the creator can grant only permissions they hold, and `Users.Manage`, `Roles.Manage`, `Users.Impersonate`, `Billing.Manage` and any platform role are never grantable to a service account.
- API keys reference the service account (`ApiKeys.PrincipalId`), not the user who created them; removing that user from the tenant leaves the integration running.
- Service accounts cannot sign in: no password, no session, no refresh token, no invitation; every session route rejects them.
- The auth middleware loads the principal's status and permissions version with the key; a disabled account answers `401 AUTH_INVALID` on its next request (within the key cache TTL).
- Audit rows carry `ActorType: "Service"` and `ActorId` = the service account id (`backend/data/audit-log.md`); "created by" in the UI shows "ERP sync (integration)".
- All tenant filters apply exactly as for users: the tenant comes from the key's row, never from a header.

### Standard — adds

- Management screen behind `Integrations.Manage`: create, edit roles, disable, list keys with prefix and last use; creating and changing roles are audit-logged.
- `ResponsibleUserId` is required: the human who gets alerts; when that user leaves, the tenant admin is asked to reassign it (the account keeps working).
- Keys default to an expiry (365 days, setting), with warnings 30 and 7 days before; a key unused for 90 days is flagged to the responsible user.
- Rate limits and quotas per service account, separate from human traffic (`backend/reliability/rate-limit.md`), so a looping sync cannot starve staff.
- Service accounts are excluded from seat counts (`domains/saas/seats-licensing.md`) but capped per plan (default 10).
- Notifications that would go "to the actor" (mentions, assignment emails) are not sent to service accounts.

### Advanced — adds

- OAuth 2.0 client credentials: `client_id` + secret (hashed like an API key) exchanged at `POST /oauth/token` for a 15-minute access JWT with `sub` = service account id, `typ`/`aud` of its own (`security/jwt-pitfalls.md`); no refresh token.
- IP allow-list per service account; requests from other IPs get `401 AUTH_INVALID` and a security event.

## Edge cases

| Case | Expected behaviour |
|---|---|
| The employee who created the ERP integration leaves | Their user is removed; the service account and its keys keep working; the admin is asked to set a new responsible user |
| Role id from another tenant in `RoleIds` | `400 VALIDATION_FAILED` with `Code: "unknown_role"`; nothing saved, no cross-tenant link |
| Admin tries to grant a service account `Users.Manage` | `400 VALIDATION_FAILED` with `Code: "permission_not_grantable"`; nothing saved |
| Creator holds `Orders.View` only and grants `Orders.Refund` | `403 FORBIDDEN`: cannot grant what you lack |
| Service-account key used on `POST /auth/refresh` or the web sign-in | `401 AUTH_INVALID`: no session for service principals |
| A key of tenant A's service account calls `GET /orders/<tenant B order id>` | Tenant from the key's row: `404 ORDER_NOT_FOUND` |
| Service account disabled while a sync job is mid-run | Requests after the cache TTL (≤ 60 s) get 401; the job's partial work stays, as with any client |
| Two service accounts named "ERP" | Unique `(TenantId, lower(Name))`: `409 NAME_TAKEN` |
| Data at 100×: one sync account sending 500 requests/s | Principal and permissions cached with the key (60 s LRU), per-account limiter in Redis, `LastUsedAt` batched per minute |
| Twice / parallel: the admin clicks "create" twice | Unique name per tenant: one row; the second gets `409 NAME_TAKEN` (or the idempotency key returns the first, `backend/reliability/idempotency.md`) |

## Example — Standard, Bun + Hono + Drizzle

```ts
const NeverForServices = new Set<TPermission>(["Users.Manage", "Roles.Manage", "Users.Impersonate", "Billing.Manage"])

export async function CreateServiceAccount(Actor: TUser, Input: { Name: string; RoleIds: string[]; ResponsibleUserId: string }) {
  const Name = Input.Name.trim()
  const RoleIds = [...new Set(Input.RoleIds)]
  if (Name.length < 2 || Name.length > 80 || RoleIds.length > 20) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Name", Code: "out_of_range" }])
  const { Found, Granted } = await PermissionsOfRoles(Actor.TenantId, RoleIds)
  if (Found.length !== RoleIds.length) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "RoleIds", Code: "unknown_role" }])
  if ([...Granted].some((P) => NeverForServices.has(P))) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "RoleIds", Code: "permission_not_grantable" }])
  const Mine = await PermissionsOf(Actor.Id, Actor.PermissionsVersion)
  if ([...Granted].some((P) => !Mine.has(P))) throw new AppError("FORBIDDEN", 403)
  return db.transaction(async (Tx) => {
    const [Responsible] = await Tx.select({ Id: Memberships.UserId }).from(Memberships)
      .where(and(eq(Memberships.TenantId, Actor.TenantId), eq(Memberships.UserId, Input.ResponsibleUserId), eq(Memberships.Status, "Active")))
    if (!Responsible) throw new AppError("USER_NOT_FOUND", 404)
    const [Account] = await Tx.insert(ServiceAccounts)
      .values({ TenantId: Actor.TenantId, Name, CreatedBy: Actor.Id, ResponsibleUserId: Responsible.Id, Status: "Active" })
      .onConflictDoNothing().returning({ Id: ServiceAccounts.Id })
    if (!Account) throw new AppError("NAME_TAKEN", 409)
    if (Found.length) await Tx.insert(ServiceAccountRoles).values(Found.map((RoleId) => ({ TenantId: Actor.TenantId, ServiceAccountId: Account.Id, RoleId })))
    await WriteAudit(Tx, { TenantId: Actor.TenantId, ActorId: Actor.Id, Action: "ServiceAccount.Created", EntityType: "ServiceAccount", EntityId: Account.Id, Changes: { RoleIds: Found } })
    return Account
  })
}
```

`PermissionsOfRoles` loads the roles with `inArray` filtered by the tenant and returns the role ids it found plus their permissions, so a role id from another tenant is a `400`, never linked. The key middleware from `backend/auth/api-keys.md` sets `c.set("Principal", { Type: "Service", Id, TenantId, Permissions })` after joining the key to an active service account; `Require(...)` checks `Principal.Permissions` the same way for users and services.

Other stacks: Google Cloud and Kubernetes use the same model (service account + keys or short-lived tokens); Laravel Passport client credentials grant for the Advanced level.

## Verify

- [ ] `[M]` Removing the creating user from the tenant leaves the integration's key working.
- [ ] `[M]` A service-account key on any session route returns 401.
- [ ] `[M]` An action by a service account appears in the audit log as `ActorType = Service` with its name.
- [ ] `[S]` Granting `Users.Manage` to a service account is refused.
- [ ] `[A]` A client-credentials token expires in 15 minutes and has no refresh token.

## Pitfalls

- **API key owned by an employee** → integration dies when they leave, or keeps their personal powers forever → key owned by a service principal.
- **A fake "integration@company.com" user with a password** → a shared password nobody rotates, a paid seat, a sign-in target → service principal without sign-in.
- **Admin-level role "to make the sync work"** → a leaked key is a full takeover → the few permissions the sync needs.

## Related

`backend/auth/api-keys.md` · `backend/auth/rbac.md` · `backend/data/audit-log.md` · `backend/reliability/rate-limit.md` · `security/jwt-pitfalls.md` · `domains/saas/seats-licensing.md`
