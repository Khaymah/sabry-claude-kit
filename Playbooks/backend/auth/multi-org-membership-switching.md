# One user in several organisations: membership and switching

- **Situation:** an accountant who works for three companies, "switch workspace" in the header, a consultant invited to a client's tenant, different roles in different companies, "I opened a link and got Not Found because I was in the other company", removed from one company but still in another.
- **Skip when:** every user belongs to exactly one tenant forever (then `TenantId` on the user is enough, `backend/data/multi-tenancy.md`). Inviting into a tenant: `backend/auth/invitations.md`.
- **Decision:** users are global identities; access to a tenant is a `Memberships (TenantId, UserId, Role, Status)` row; the active tenant is stored on the device session (`RefreshTokens.ActiveTenantId`) and copied into each access token as `Tid`, and every request re-checks that the membership is still active through a versioned cache; switching is a `POST` that checks membership and returns a new access token, and nothing else (header, URL, body) can choose the tenant. The active tenant is per device session, so all tabs of one browser share it. The project's existing convention (claim names, codes) wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Users can belong to more than one tenant: memberships, active tenant on the session, switch endpoint, per-request membership check |
| Standard | + per-tenant roles and 2FA policy, last-used tenant, deep links naming the tenant, tenant-scoped caches and realtime, removal takes effect at once |
| Advanced | Organisations with child workspaces, guest memberships with expiry, SSO-managed memberships |

## Rules

### Minimum — always, never cut

- `Memberships` unique `(TenantId, UserId)`; `Role` and permissions are per membership, never on the user. A user's own profile (name, password, 2FA) is global.
- The access token carries `Sub`, `Tid` and `PermissionsVersion`; the auth middleware loads the membership for `(Tid, Sub)` from a cache keyed by `(UserId, PermissionsVersion)` and rejects a missing or inactive one with `401 TENANT_ACCESS_ENDED`, so the client signs back into another membership.
- Switch: `POST /auth/switch-tenant { TenantId }` validates a uuid, checks an active membership, updates `ActiveTenantId` on the device's live refresh row (`ChainId` = the `Sid` claim, `ReplacedById IS NULL`), and returns a new access token. Refresh copies `ActiveTenantId` into the rotated row. A tenant the user is not in answers `404 TENANT_NOT_FOUND`, the same as a tenant that does not exist.
- The tenant for every query and for RLS (`set_config('app.tenant_id', …)`) comes from the verified `Tid` only (`backend/data/multi-tenancy.md`).
- Removing a membership, changing its role or suspending a tenant bumps the user's `PermissionsVersion` in the same transaction: every older token is rejected, the client refreshes silently, and the refresh re-checks the membership, so only the removed tenant is lost.
- The list of the user's tenants (`GET /me/tenants`) returns only active memberships: id, name, logo, role. No member counts or other tenants' data.

### Standard — adds

- Sign-in lands on the last active tenant still valid, else the first active membership by name; zero memberships → an empty "no workspace" screen, never an error page.
- Per-tenant security policy applies at switch time: a tenant requiring 2FA (`backend/auth/two-factor-totp.md`) or SSO (`backend/auth/sso-saml-oidc.md`) refuses the switch with `403 MFA_SETUP_REQUIRED` or `403 SSO_REQUIRED` until satisfied; a tenant with a shorter session lifetime caps the token for that tenant.
- Deep links carry the tenant slug (`/t/acme/orders/123`); when it differs from the active tenant and the user is a member, the frontend switches first, then loads; otherwise it shows the generic not-found page.
- Every cache key, SSE channel (`backend/api/realtime-sse.md`), job payload, file path and search key includes the tenant; switching closes and reopens the realtime stream.
- A tab still holding the old access token writes to the old tenant until its next refresh; the refresh mints a token for the row's current tenant and returns its `TenantId`, so the tab compares it with the tenant it shows and blocks saving on a mismatch; other tabs are told at switch time (`frontend/tenant-switcher.md`).
- Membership changes, switches into a tenant and removals are audit-logged in the tenant where they happen.

### Advanced — adds

- Guest memberships with `ExpiresAt` (an external accountant for the audit season), expired by a job, with reduced default roles.
- Parent organisations: a membership at the parent with `Inherit = true` grants a role in children, resolved in SQL by the tenant tree, never copied into each child.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User switches with a `TenantId` they are not a member of | `404 TENANT_NOT_FOUND`; nothing about the tenant is revealed; `Access.ReferenceNotFound` event |
| Request with header `X-Tenant-Id: <other tenant>` | Ignored: the tenant comes from `Tid` |
| User removed from tenant B while working in it | Next request: `401 TENANT_ACCESS_ENDED`; the client loads `/me/tenants` and lands on tenant A; their access to A is unchanged |
| Link to `/t/acme/invoices/9` opened while active in `beta` | User is a member of `acme`: the app switches, then shows the invoice; not a member: generic not-found |
| Two tabs: tab 1 switches to B, tab 2 submits a form shown for A | Before tab 2 refreshes, its token says A and the write goes to A; once it refreshes it receives `TenantId` B, and the tab blocks Save until the user switches back or reloads (`frontend/tenant-switcher.md`); nothing shown as A is written into B |
| Tenant B requires 2FA, user has none | Switch refused `403 MFA_SETUP_REQUIRED`; sign-in into A is unaffected |
| Same email invited to a tenant while already a user | The invite creates a membership for the existing user on accept; no second account |
| Data at 100×: a user with 400 memberships (accounting firm) | `/me/tenants` paginated and searchable; membership check is one cached primary-key lookup, not a scan of all 400 |
| Twice / parallel: switch called twice quickly (A→B, B→C) | Each updates the device's live refresh row; the last write wins and the client uses the last token it received; both are audited |

## Example — Standard, Bun + Hono + Drizzle

```ts
const SwitchBody = z.object({ TenantId: z.string().uuid() })

AuthRoutes.post("/switch-tenant", Auth, zValidator("json", SwitchBody), async (c) => {
  const Claims = c.get("Claims")
  const { TenantId } = c.req.valid("json")
  const [Member] = await db.select({ Role: Memberships.Role, TenantStatus: Tenants.Status, RequireMfa: Tenants.RequireMfa })
    .from(Memberships).innerJoin(Tenants, eq(Tenants.Id, Memberships.TenantId))
    .where(and(eq(Memberships.TenantId, TenantId), eq(Memberships.UserId, Claims.Sub), eq(Memberships.Status, "Active"), eq(Tenants.Status, "Active")))
  if (!Member) {
    LogSecurityEvent(c, "Access.ReferenceNotFound", { Kind: "Tenant" })
    throw new AppError("TENANT_NOT_FOUND", 404)
  }
  if (Member.RequireMfa && !(await UserHasSecondFactor(Claims.Sub))) throw new AppError("MFA_SETUP_REQUIRED", 403)
  const Row = await db.transaction(async (Tx) => {
    const [Live] = await Tx.update(RefreshTokens).set({ ActiveTenantId: TenantId })
      .where(and(eq(RefreshTokens.ChainId, Claims.Sid), eq(RefreshTokens.UserId, Claims.Sub), isNull(RefreshTokens.ReplacedById), isNull(RefreshTokens.RevokedAt)))
      .returning({ AuthTime: RefreshTokens.AuthTime, Amr: RefreshTokens.Amr })
    if (!Live) throw new AppError("AUTH_INVALID", 401)
    await WriteAudit(Tx, { TenantId, ActorId: Claims.Sub, Action: "Tenant.SwitchedIn", EntityType: "Membership", EntityId: Claims.Sub })
    return Live
  })
  const Version = await PermissionsVersionOf(Claims.Sub)
  return c.json({ AccessToken: await SignAccess(Claims.Sub, { Sid: Claims.Sid, Tid: TenantId, PermissionsVersion: Version, AuthTime: Row.AuthTime, Amr: Row.Amr }), TenantId })
})

export const TenantMember = createMiddleware<AppEnv>(async (c, Next) => {
  const Claims = c.get("Claims")
  const Member = await MembershipCache.fetch(`${Claims.Sub}:${Claims.PermissionsVersion}:${Claims.Tid}`)
  if (!Member || Member.Status !== "Active") throw new AppError("TENANT_ACCESS_ENDED", 401)
  c.set("Tenant", { Id: Claims.Tid, Role: Member.Role })
  await Next()
})
```

`MembershipCache` is an LRU (60 s TTL) loading one membership joined to an active tenant; because the key holds the version, a removal or role change misses the cache at once. A token whose `PermissionsVersion` is older than the user's current one is rejected earlier by the session middleware (`backend/auth/sessions.md`). Refresh reads `ActiveTenantId` from the row and re-runs the membership check before minting.

Other stacks: Clerk and WorkOS "organizations" store the active org on the session the same way; Laravel Jetstream "teams" keep `current_team_id` on the user (one per user, not per device: acceptable when users rarely work in two at once).

## Verify

- [ ] `[M]` Switching to a tenant the user is not in returns 404 and changes nothing.
- [ ] `[M]` After removal from tenant B, the next request with the old token returns 401 for B; tenant A still works.
- [ ] `[M]` A tenant header or body field never changes the tenant of a query (test with tenant B's id while active in A).
- [ ] `[S]` A tenant requiring 2FA refuses the switch for a user without it.
- [ ] `[S]` A deep link to another of the user's tenants switches and opens the record.
- [ ] `[A]` An expired guest membership loses access within a minute of `ExpiresAt`.

## Pitfalls

- **Active tenant from a request header the SPA sets** → any user reads any tenant by editing the header → `Tid` in the signed token plus a membership check.
- **Role stored on the user** → admin in one company becomes admin in all → role per membership.
- **Active tenant on the user row** → switching on the phone changes the laptop's tenant mid-form → per device session.

## Related

`backend/data/multi-tenancy.md` · `backend/auth/sessions.md` · `backend/auth/invitations.md` · `backend/auth/rbac.md` · `frontend/auth-ui.md` · `backend/api/realtime-sse.md`
