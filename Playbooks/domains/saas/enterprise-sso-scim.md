# SCIM provisioning for enterprise SSO tenants

- **Situation:** "the client's IT wants users created and removed automatically from Azure AD / Entra ID / Okta", SCIM provisioning per enterprise tenant, "an employee was fired but could still sign in for an hour", group-to-role mapping, seats filling up from the IdP, the first full sync of 5,000 users.
- **Skip when:** the tenant uses SSO without provisioning (`backend/auth/sso-saml-oidc.md` owns connections, domains, JIT and enforcement); or a managed auth service (WorkOS, Auth0) runs SCIM and calls us with webhooks: then apply only the deprovisioning and race rules below.
- **Decision:** each SSO connection may have one SCIM 2.0 endpoint whose bearer token (hashed, rotatable) alone decides the tenant; SCIM users are keyed by `(TenantId, ConnectionId, ExternalId)` and that `ExternalId` is the same IdP id the SSO login uses as `Subject`, so one person never becomes two users; deactivation disables the membership, frees the seat, revokes that tenant's refresh tokens and personal keys and bumps the user's `PermissionsVersion` in one transaction that locks the membership row, and SSO session issuance takes a share lock on the same row, so a sign-in racing a deactivation either fails or is revoked. Names and codes are defaults when the project has none; tenant from the token, no deletion of data and the lock order stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One enterprise tenant with SCIM: users create, update, deactivate, seat checks, lock order |
| Standard | Several SCIM tenants: token rotation, rate limits, supported filters, unmatched-user report |
| Advanced | Groups with role mapping, large initial syncs, deprovisioning SLA reports |

## Rules

### Minimum — always, never cut

- Endpoint `/scim/v2/*` on its own router; `Authorization: Bearer scim_<random>` looked up by SHA-256 hash (`backend/auth/api-keys.md`); the connection and its `TenantId` come from the token, and any tenant or connection id in the URL is ignored.
- `ScimUsers(TenantId, ConnectionId, ExternalId, UserId, Active)`: unique `(TenantId, ConnectionId, ExternalId)` and `(TenantId, ConnectionId, UserId)`; create with an existing `ExternalId` → SCIM `409` with `scimType: "uniqueness"`.
- The connection's `SubjectClaim` makes SSO `Subject` equal the SCIM `externalId` (Entra ID: `oid`, since its OIDC `sub` is pairwise per app; Okta: the user id). The setup test sign-in fails if the two do not join.
- An existing user is linked only inside the same tenant and on a verified domain of that tenant (`sso-saml-oidc.md`); otherwise a new identity is created.
- Deactivate (`PATCH active: false`) and `DELETE` both: lock `ScimUsers` and `Memberships` rows `FOR UPDATE`, set the membership `disabled`, bump the user's `PermissionsVersion`, free a billable seat, revoke refresh tokens whose `ActiveTenantId` is this tenant and personal API keys the user created there, audit; data and authorship stay.
- Access tokens die at once: every request compares the token's `PermissionsVersion` and re-checks the membership through the versioned cache (`backend/auth/multi-org-membership-switching.md`), so the next call gets `401 TENANT_ACCESS_ENDED`; no waiting for the 15-minute token expiry.
- SSO session issuance reads the membership `FOR SHARE` in the transaction that inserts the refresh token, and refuses a non-active membership with `401 SSO_FAILED`.
- Reactivation takes a seat by the conditional increment; none free → SCIM `409` with `detail: "NO_SEATS"` and nothing changed (`domains/saas/seats-licensing.md`).
- SCIM never creates, disables or demotes an owner, and never assigns owner or any platform role: `409` with `detail: "OWNER_NOT_SCIM_MANAGED"`.
- Errors use the SCIM shape `{ schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"], status, scimType?, detail }`; details never echo tokens.

### Standard — adds

- Filters supported: `userName eq` and `externalId eq` only (others → `400 invalidFilter`); `count` at most 100.
- Token rotation with two valid tokens for 24 h; each token rate-limited (default 600 requests a minute).
- App users on the tenant's verified domains with no SCIM record are listed for the admin after the first sync, never disabled automatically.

### Advanced — adds

- Groups: `ScimGroupRoles(TenantId, ConnectionId, GroupExternalId, Role)`; a user's role is the highest mapped role among their groups, capped below owner; group removal re-evaluates in the same transaction.
- A daily report per tenant: users deactivated, sessions revoked, time from IdP call to revocation.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Deactivation arrives while the user's SSO callback is between identity lookup and session insert | Lock order decides: callback first → its token exists before the revoke runs and is revoked; deactivation first → callback sees `disabled` and returns `401 SSO_FAILED` |
| Deactivated user still holds a 15-minute access token | Next request: its `PermissionsVersion` is old, the refresh finds the membership `disabled`: `401 TENANT_ACCESS_ENDED` |
| User is a member of tenants A and B; A's IdP deactivates them | Only A's membership, A's refresh tokens and A's personal keys are affected; B works |
| IdP retries an old `active: false` after a newer `active: true` | Row lock serialises them; the last processed wins; the IdP's next sync restores the intended state; nothing is deleted either way |
| Entra ID with SSO on `sub` and SCIM on `objectId` | Test sign-in reports "subject does not match SCIM externalId"; SCIM cannot be enabled until `SubjectClaim = oid` |
| Tenant A's SCIM token with a URL naming tenant B's connection, or B's SCIM id | URL ignored; lookup inside A's connection finds nothing: SCIM `404` |
| Group mapping set to `owner` | Save refused with `400 VALIDATION_FAILED`; SCIM cannot grant owner |
| Seats full, IdP creates a new user | SCIM `409 NO_SEATS`; no user, identity or membership left behind; tenant admin notified once a day |
| Users who joined by JIT before SCIM was enabled | First sync matches them by connection and `Subject = externalId`; unmatched app users are listed for the admin, never auto-disabled |
| Data at 100×: initial sync of 20k users at 600 requests a minute | About 35 minutes; each create is one transaction with a conditional seat increment; index probes only, no full scans |
| Twice / parallel: the IdP sends the same create twice at once | Unique `(TenantId, ConnectionId, ExternalId)`: one row; the other gets SCIM `409 uniqueness` and the IdP fetches the existing user |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const ScimUsers = pgTable("ScimUsers", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull(),
  ConnectionId: uuid("ConnectionId").notNull(),
  ExternalId: text("ExternalId").notNull(),
  UserId: uuid("UserId").notNull(),
  Active: boolean("Active").notNull(),
  UpdatedAt: timestamp("UpdatedAt", { withTimezone: true }).notNull().defaultNow(),
}, (T) => [uniqueIndex("ScimUsersExternal").on(T.TenantId, T.ConnectionId, T.ExternalId), uniqueIndex("ScimUsersUser").on(T.TenantId, T.ConnectionId, T.UserId)])

export async function ScimSetActive(Conn: TConn, ScimId: string, Active: boolean) {
  return db.transaction(async (Tx) => {
    const [Row] = await Tx.select().from(ScimUsers)
      .where(and(eq(ScimUsers.Id, ScimId), eq(ScimUsers.ConnectionId, Conn.Id), eq(ScimUsers.TenantId, Conn.TenantId))).for("update")
    if (!Row) throw new AppError("SCIM_NOT_FOUND", 404)
    const [Member] = await Tx.select().from(Memberships)
      .where(and(eq(Memberships.TenantId, Conn.TenantId), eq(Memberships.UserId, Row.UserId))).for("update")
    if (!Member) throw new AppError("SCIM_NOT_FOUND", 404)
    await Tx.update(ScimUsers).set({ Active, UpdatedAt: sql`now()` }).where(and(eq(ScimUsers.Id, Row.Id), eq(ScimUsers.TenantId, Conn.TenantId)))
    if (!Active && Member.Status === "active") {
      if (Member.Role === "owner") throw new AppError("OWNER_NOT_SCIM_MANAGED", 409)
      await Tx.update(Memberships).set({ Status: "disabled" }).where(and(eq(Memberships.Id, Member.Id), eq(Memberships.TenantId, Conn.TenantId)))
      await Tx.update(Users).set({ PermissionsVersion: sql`${Users.PermissionsVersion} + 1` }).where(eq(Users.Id, Row.UserId))
      if (IsBillable(Member.Role)) await Tx.execute(sql`UPDATE "Tenants" SET "SeatsUsed" = "SeatsUsed" - 1 WHERE "Id" = ${Conn.TenantId} AND "SeatsUsed" > 0`)
      await Tx.update(RefreshTokens).set({ RevokedAt: sql`now()` })
        .where(and(eq(RefreshTokens.UserId, Row.UserId), eq(RefreshTokens.ActiveTenantId, Conn.TenantId), isNull(RefreshTokens.RevokedAt)))
      await Tx.update(ApiKeys).set({ RevokedAt: sql`now()` })
        .where(and(eq(ApiKeys.TenantId, Conn.TenantId), eq(ApiKeys.CreatedBy, Row.UserId), isNull(ApiKeys.PrincipalId), isNull(ApiKeys.RevokedAt)))
      await WriteAudit(Tx, { TenantId: Conn.TenantId, ActorType: "System", Action: "Member.Deprovisioned", EntityType: "Membership", EntityId: Member.Id, Changes: { Status: ["active", "disabled"] } })
    }
    if (Active && Member.Status === "disabled") {
      if (IsBillable(Member.Role)) {
        const Taken = await Tx.execute(sql`UPDATE "Tenants" SET "SeatsUsed" = "SeatsUsed" + 1 WHERE "Id" = ${Conn.TenantId} AND "SeatsUsed" < "SeatLimit" RETURNING "Id"`)
        if (!Taken.length) throw new AppError("NO_SEATS", 409)
      }
      await Tx.update(Memberships).set({ Status: "active" }).where(and(eq(Memberships.Id, Member.Id), eq(Memberships.TenantId, Conn.TenantId)))
    }
    return { Id: Row.Id, Active }
  })
}

export async function IssueSsoSession(Conn: TConn, UserId: string) {
  return db.transaction(async (Tx) => {
    const [Member] = await Tx.select({ Status: Memberships.Status }).from(Memberships)
      .where(and(eq(Memberships.TenantId, Conn.TenantId), eq(Memberships.UserId, UserId))).for("share")
    if (Member?.Status !== "active") throw new AppError("SSO_FAILED", 401)
    return InsertRefreshToken(Tx, UserId, Conn.TenantId)
  })
}
```

Both functions lock the membership row, so `ScimSetActive` (`FOR UPDATE`) and `IssueSsoSession` (`FOR SHARE`) never interleave. The router maps `AppError` codes to the SCIM error body. `ApiKeys.PrincipalId` (set for keys owned by a service account) is the column of `backend/auth/service-accounts.md`; keys with it stay alive when their creator leaves. `InsertRefreshToken` is the session helper of `backend/auth/sessions.md` with `ActiveTenantId` set.

## Verify

- [ ] `[M]` Deactivating a user ends their API access on the next request and revokes every refresh token for that tenant only.
- [ ] `[M]` A test that pauses the SSO callback while SCIM deactivates leaves no live session.
- [ ] `[M]` A SCIM token can never read or change users of another connection or tenant.
- [ ] `[M]` Reactivation with no free seat returns `409 NO_SEATS` and changes nothing.
- [ ] `[S]` An unsupported filter returns `400 invalidFilter`; an old token still works for 24 h after rotation, then `401`.
- [ ] `[A]` A user removed from the "Admins" group drops to the next mapped role in the same request.

## Pitfalls

- **Deleting the user on SCIM `DELETE`** → orders, invoices and audit lose their author → disable the membership.
- **Revoking sessions without locking against sign-in** → a callback mid-flight mints a session after the revoke → shared row lock.
- **Joining SCIM and SSO users by email** → renamed emails create twins or merge strangers → one immutable IdP id for both.
- **Tenant from the SCIM URL** → one leaked token reaches every tenant → tenant from the token.

## Related

`backend/auth/sso-saml-oidc.md` · `domains/saas/seats-licensing.md` · `backend/auth/sessions.md` · `backend/auth/multi-org-membership-switching.md` · `backend/auth/api-keys.md` · `backend/data/audit-log.md`
