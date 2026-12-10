# Enterprise identity: LDAP, AD and SSO

- **Situation:** "the bank wants login with their Active Directory", "staff must not have a second password", LDAP bind account, "disable the user when they leave", SAML or OIDC with Entra ID, ADFS or Keycloak, group-to-role mapping.
- **Skip when:** the client is fine with local accounts; SaaS multi-tenant SSO per tenant is `backend/auth/sso-saml-oidc.md`, which this file extends for installs that must also work offline from our cloud.
- **Decision:** local accounts always exist. Directory users authenticate against the client's directory on every login; we never store or hash their password. LDAP/AD uses LDAPS only with a service-account bind and a search-then-bind flow; SAML or OIDC uses the client's IdP. Users are created just-in-time at first login, roles come from a group-to-role map, and a scheduled sync deprovisions users removed from the directory. A local break-glass admin is always kept and sits outside the directory. Timeouts and intervals are defaults when the project has none.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One client with AD: LDAPS login, JIT users, group-to-role map, break-glass admin |
| Standard | Deprovisioning sync, SAML or OIDC, attribute mapping, login audit, a test-connection screen |
| Advanced | Nested groups, several directories or domains, SCIM from the IdP, certificate pinning for the directory |

## Rules

### Minimum — always, never cut

- LDAPS only (port 636) or StartTLS with certificate verification on. Plain `ldap://` is refused at save with `400 LDAP_TLS_REQUIRED`. The client's CA certificate is uploaded in settings and trusted for this connection only, never disabling verification globally.
- Bind with a read-only service account; a failed service bind (wrong password, unreachable, TLS error) returns `503 LDAP_UNAVAILABLE`, never the raw library error, and is not counted as a user failure; its password is stored encrypted in `SystemSettings` (`onprem/config-first-run.md`), write-only in the API.
- Search-then-bind: find the user DN with the service account (filter built with escaped input, RFC 4515, never string-concatenated), then bind as that DN with the password the user typed. An empty password is rejected before the bind, because many servers treat an empty bind as anonymous success.
- Never store, hash or log a directory user's password. `Users.PasswordHash` is null for `AuthSource = "Ldap"`.
- A local admin with `AuthSource = "Local"` always exists, with TOTP, and is never touched by sync. The directory being down must not lock the client out (`devops/break-glass-access.md`).
- Group-to-role map is a table the admin edits; no match means no login (`403 NO_ROLE_MAPPED`), never a default admin role.

### Standard — adds

- JIT provisioning on first successful login: create the `Users` row with the install's `TenantId` and a `DirectoryIdentities` row keyed `(ConnectionId, Subject)` (`Subject` is `objectGUID` as a GUID string, or the IdP `sub`; never email), as in `backend/auth/sso-saml-oidc.md`. Email and display name come from mapped attributes. Match by `(ConnectionId, Subject)`, so a renamed user keeps their account.
- Role is re-evaluated at every login; a removed group removes the role on the next login.
- Sync job every 15 minutes (`backend/reliability/background-jobs.md`): list members of the mapped groups, disable any `Ldap` user not found or whose account is disabled (`userAccountControl` bit 2), revoke their sessions at once. Disabled, never deleted (audit history stays). If the directory returns zero users, the sync aborts and alerts instead of disabling everyone.
- LDAP timeouts: connect 5 s, search 10 s; two consecutive failures show "directory unreachable" and local login stays available.
- SAML or OIDC: use the client's metadata URL or an uploaded metadata file; validate signature, audience, `NotOnOrAfter` and `InResponseTo`; OIDC with PKCE and `state` (`security/oauth-flow-attacks.md`). Redirect URIs are exactly the install's configured base URL.
- A settings screen with "Test connection" and "Test user lookup" before saving enables the mode; failures show the LDAP result code, not the password or full filter.
- Every login (success, failure, source) is audited (`backend/auth/login-history.md`).

### Advanced — adds

- Nested groups via `LDAP_MATCHING_RULE_IN_CHAIN` (`1.2.840.113556.1.4.1941`) with a cap on depth and result size.
- Multiple directories ordered by priority, each with its own map; SCIM 2.0 `/Users` endpoint with a per-install bearer token for IdP-driven deprovisioning.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Login with empty password | `401 INVALID_CREDENTIALS` before any bind; never an anonymous bind |
| Username `*)(uid=*` | Escaped; matches nothing; `401 INVALID_CREDENTIALS`, the same body as a wrong password. Timing is not equalised (an unknown user skips the second bind); the per-username and per-IP login rate limit is the control |
| Service account password wrong or directory down | `503 LDAP_UNAVAILABLE`; local login still works |
| Two users share one email in AD | Matching is by `(ConnectionId, Subject)`; the second JIT creates its own account |
| User is renamed in AD | Same `Subject`, same account, email and name refreshed at login |
| Sync finds 0 users or the directory errors | No deprovisioning; alert; next run retries |
| Admin deletes the group mapping of their own role | Blocked with `409 LAST_ADMIN_PATH`; at least one mapping or local admin must remain |
| Data at 100× (50,000 directory users) | Sync pages with the LDAP paged-results control (1,000 per page), diffs by `Subject` in one set query, never one query per user |
| Twice / in parallel: same user logs in twice at first login | Unique `(ConnectionId, Subject)`; `INSERT ... ON CONFLICT DO NOTHING` then select; one row |
| Two directories contain the same `objectGUID` or `sub` | Different `ConnectionId`, so two identities; never merged |
| Client IdP certificate rotated | Metadata refreshed daily; the old and new signing cert both accepted during overlap |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const EscapeLdapFilter = (S: string) =>
  S.replace(/[\\*()\0]/g, (C) => "\\" + C.charCodeAt(0).toString(16).padStart(2, "0"))

export function GuidToString(B: Buffer) {
  const H = Buffer.from([B[3], B[2], B[1], B[0], B[5], B[4], B[7], B[6], ...B.subarray(8)]).toString("hex")
  return `${H.slice(0, 8)}-${H.slice(8, 12)}-${H.slice(12, 16)}-${H.slice(16, 20)}-${H.slice(20)}`
}

export async function LdapLogin(Username: string, Password: string) {
  if (Password.length === 0) throw new AppError("INVALID_CREDENTIALS", 401)
  const Cfg = await GetLdapSettings()
  const Svc = new Client({ url: Cfg.Url, tlsOptions: { ca: Cfg.CaPem, rejectUnauthorized: true }, timeout: 10_000, connectTimeout: 5_000 })
  try {
    try { await Svc.bind(Cfg.BindDn, Cfg.BindPassword) } catch { throw new AppError("LDAP_UNAVAILABLE", 503) }
    const { searchEntries } = await Svc.search(Cfg.BaseDn, {
      scope: "sub",
      filter: `(&(objectClass=user)(sAMAccountName=${EscapeLdapFilter(Username)}))`,
      attributes: ["objectGUID", "mail", "displayName", "memberOf", "userAccountControl"],
      explicitBufferAttributes: ["objectGUID"],
      sizeLimit: 2,
    })
    if (searchEntries.length !== 1) throw new AppError("INVALID_CREDENTIALS", 401)
    const Entry = searchEntries[0]
    const User = new Client({ url: Cfg.Url, tlsOptions: { ca: Cfg.CaPem, rejectUnauthorized: true }, timeout: 10_000 })
    try { await User.bind(Entry.dn, Password) } catch { throw new AppError("INVALID_CREDENTIALS", 401) } finally { await User.unbind() }
    const Role = await MapGroupsToRole(Entry.memberOf)
    if (!Role) throw new AppError("NO_ROLE_MAPPED", 403)
    return UpsertDirectoryUser({ ConnectionId: Cfg.ConnectionId, Subject: GuidToString(Entry.objectGUID as Buffer), Entry, Role })
  } finally {
    await Svc.unbind()
  }
}
```

`objectGUID` is binary: it is requested as a buffer attribute and formatted as a GUID, never `String(...)`. `UpsertDirectoryUser` inserts into `DirectoryIdentities` with `onConflictDoNothing` on `(ConnectionId, Subject)`, re-reads, and starts a normal session (`backend/auth/sessions.md`).

## Verify

- [ ] `[M]` Saving `ldap://` fails with `LDAP_TLS_REQUIRED`; with a wrong CA the test-connection fails, not silently passes.
- [ ] `[M]` Empty password and `*)(` usernames return 401; a wrong service password returns `503 LDAP_UNAVAILABLE`; the local admin still logs in with the directory unplugged.
- [ ] `[M]` `PasswordHash` is null for directory users; no password appears in logs.
- [ ] `[S]` Removing a user from the group disables them within one sync and kills their sessions.
- [ ] `[S]` Parallel first logins create one row; sync with 0 results disables nobody.
- [ ] `[A]` A nested-group member gets the role; 50,000-user sync finishes under 2 minutes.

## Pitfalls

- **Anonymous bind accepted on empty password** → anyone logs in as anyone → reject empty password first.
- **Filter built by string concat** → LDAP injection → escape every value.
- **Matching users by email** → rename or reuse hijacks an account → `(ConnectionId, Subject)`.
- **`String(objectGUID)` on a binary attribute** → mangled key, duplicate users → buffer attribute and GUID format.
- **Deleting users on sync** → audit trail and ownership lost → disable.
- **`rejectUnauthorized: false` "to make it work"** → credentials sniffed on the client LAN → upload their CA.
- **No local admin** → directory outage locks the client out → keep break-glass.

## Related

`backend/auth/sso-saml-oidc.md` · `backend/auth/rbac.md` · `backend/auth/sessions.md` · `backend/auth/login-history.md` · `devops/break-glass-access.md` · `security/oauth-flow-attacks.md` · `security/secrets.md` · `onprem/config-first-run.md`
