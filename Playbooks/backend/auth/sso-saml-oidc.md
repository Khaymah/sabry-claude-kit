# Enterprise SSO per tenant (OIDC and SAML)

- **Situation:** "the client wants their staff to sign in with Microsoft / Okta / Google Workspace", SAML or OIDC per company, "force SSO for our domain", just-in-time user creation, an employee who left still has access, IdP certificate rotation.
- **Skip when:** only consumer "Sign in with Google / Apple" (`backend/auth/oauth.md`); auth is a managed service with enterprise connections (WorkOS, Auth0, Clerk): configure it there and keep only the tenant-mapping rules below.
- **Decision:** each tenant has its own `SsoConnections` row (OIDC preferred, SAML when the client's IdP requires it); a connection may claim only email domains the tenant proved by DNS TXT; users from SSO are keyed by `(ConnectionId, Subject)` and provisioned into that tenant only; after the IdP answers we issue our own session, and enforcing SSO always leaves one break-glass owner who can sign in without it. The project's existing auth convention (session type, error codes) wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One enterprise client on OIDC: per-tenant connection, verified domain, `(ConnectionId, Subject)` identities |
| Standard | Several SSO tenants, SAML too, JIT provisioning with a default role, SSO enforcement, certificate rotation |
| Advanced | SCIM deprovisioning, group-to-role mapping, IdP-initiated SAML for a client that insists |

## Rules

### Minimum — always, never cut

- `SsoConnections`: `TenantId`, `Protocol` (`Oidc` / `Saml`), issuer or IdP entity id, client id, client secret or IdP certificates (secrets encrypted, `security/secrets.md`), `Status`, `DefaultRole`. One tenant, many connections; one connection, one tenant.
- `SsoDomains (TenantId, Domain, VerifiedAt, VerifyToken)`: a domain routes to SSO only after a DNS TXT record `app-verify=<token>` is found; unique on `Domain WHERE VerifiedAt IS NOT NULL`, so two tenants can never both own `client.com`.
- Sign-in by email: the domain after `@` (lowercased, punycode) picks the verified connection; an unknown domain falls back to the normal sign-in without revealing whether a tenant exists.
- OIDC: Authorization Code + PKCE, `state` and `nonce` in short-lived `httpOnly` cookies, ID token verified (`iss` = the connection's issuer, `aud` = its client id, `exp`, `nonce`) by `openid-client`; discovery metadata is fetched once and cached, never per sign-in.
- SAML: a maintained library (`@node-saml/node-saml`), signed assertions required, audience and recipient checked, clock skew at most 3 minutes, `InResponseTo` matched to a request we sent, and each assertion `ID` accepted once (stored until its `NotOnOrAfter`). Never parse SAML XML yourself (signature wrapping).
- Identity is `SsoIdentities (ConnectionId, Subject)` unique. Never link an SSO login to an existing account by email unless that account is in the same tenant and its email is on a verified domain of that tenant.
- The user is provisioned or matched only inside the connection's tenant; the IdP never chooses the tenant, the role above `DefaultRole`, or a platform role.
- After the callback we issue our own session (`backend/auth/sessions.md`); IdP tokens are not our session and are not stored unless a feature calls the IdP's API.
- Callback failures answer one generic `401 SSO_FAILED`; the reason (bad signature, expired assertion, wrong audience) goes to the security log, never to the browser.

### Standard — adds

- JIT provisioning creates the membership with the connection's `DefaultRole`, under the tenant's seat limit (`domains/saas/seats-licensing.md`); no free seat → `409 SEATS_EXHAUSTED` and the tenant admin is notified.
- Enforcement: a tenant setting `SsoRequired` blocks password, magic-link and social sign-in for users on its verified domains (`403 SSO_REQUIRED` with the connection's start URL); the tenant owner keeps a break-glass password + 2FA sign-in that is audited and alerts on each use.
- Turning on enforcement revokes existing non-SSO sessions of the affected users after a confirmation that lists how many will be signed out.
- SAML IdP certificate rotation: the connection holds up to two certificates; both validate during the overlap; an expiry job warns the tenant admin 30 and 7 days ahead.
- Session lifetime for SSO users is the tenant's setting (default 12 hours), so a user disabled in the IdP loses access within a working day even without SCIM.
- Connection setup, test sign-in, domain verification and enforcement changes are audit-logged (`backend/data/audit-log.md`).

### Advanced — adds

- SCIM 2.0 provisioning and deprovisioning per connection (token, `ExternalId` = `Subject`, deactivation, group-to-role mapping): `domains/saas/enterprise-sso-scim.md` owns it; do not build a second version here.
- IdP-initiated SAML only when the client insists: off by default, then accepted only with a fresh assertion `ID` and a fixed post-login path, never a `RelayState` URL (`security/open-redirect.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Tenant B adds a connection for `bigclient.com` that tenant A already verified | B cannot publish the TXT record on a domain it does not control; if it can (the domain changed hands), the unique verified-domain index still makes B's verification `409 DOMAIN_TAKEN` until A's claim is released by A or platform support |
| Malicious tenant configures its own IdP that returns `email: ceo@victim.com` | Identity is `(ConnectionId, Subject)` inside the attacker's tenant; never linked to the victim's account in another tenant |
| SAML response replayed from browser history | Assertion `ID` already stored: `401 SSO_FAILED` |
| SAML response with a valid signature on one element and a forged unsigned assertion | The library validates the assertion it returns; unsigned assertion rejected: `401 SSO_FAILED` |
| IdP clock 5 minutes ahead | Outside the 3-minute skew: `401 SSO_FAILED`, the tenant admin sees "clock skew" in the connection's test log |
| Employee disabled in the IdP, no SCIM | Can no longer start a new SSO sign-in; current session ends at the tenant's session lifetime (default 12 h) |
| Enforced SSO and the IdP is down | Users wait; the owner's break-glass sign-in works and alerts |
| Data at 100×: 2,000 SSO tenants, 300 sign-ins/s at 9:00 Cairo | Discovery and JWKS cached per connection (1 h); domain lookup is a unique index probe; no outbound call except the code exchange |
| Twice / parallel: two first sign-ins of the same new employee at once | Unique `(ConnectionId, Subject)` and unique membership make one insert win; the other re-reads and signs in |

## Example — Standard, Bun + Hono + openid-client

```ts
import * as Oidc from "openid-client"

const Configs = new LRUCache<string, Oidc.Configuration>({ max: 5_000, ttl: 3_600_000 })

async function ConfigFor(Conn: TSsoConnection) {
  const Hit = Configs.get(Conn.Id)
  if (Hit) return Hit
  const Config = await Oidc.discovery(new URL(Conn.Issuer), Conn.ClientId, await DecryptField(Conn.TenantId, "SsoConnections.ClientSecretEnc", Conn.Id, Conn.ClientSecretEnc))
  Configs.set(Conn.Id, Config)
  return Config
}

export async function SsoCallback(c: Context, Conn: TSsoConnection) {
  const Saved = { Verifier: getCookie(c, "SsoVerifier"), State: getCookie(c, "SsoState"), Nonce: getCookie(c, "SsoNonce") }
  for (const Name of ["SsoVerifier", "SsoState", "SsoNonce"]) deleteCookie(c, Name, { path: "/api/v1/auth/sso" })
  if (!Saved.Verifier || !Saved.State || !Saved.Nonce) throw new AppError("SSO_FAILED", 401)
  const Current = new URL(`${GetSetting("Auth.SsoCallbackUrl")}${new URL(c.req.url).search}`)
  const Tokens = await Oidc.authorizationCodeGrant(await ConfigFor(Conn), Current, {
    pkceCodeVerifier: Saved.Verifier, expectedState: Saved.State, expectedNonce: Saved.Nonce, idTokenExpected: true,
  }).catch((E) => { LogSecurityEvent(c, "Auth.SignInFailed", { ConnectionId: Conn.Id, Reason: String(E.code ?? "oidc").slice(0, 64) }); return null })
  const Claims = Tokens?.claims()
  if (!Claims?.sub) throw new AppError("SSO_FAILED", 401)
  const UserId = await db.transaction(async (Tx) => {
    const Found = await Tx.query.SsoIdentities.findFirst({ columns: { UserId: true }, where: and(eq(SsoIdentities.ConnectionId, Conn.Id), eq(SsoIdentities.Subject, Claims.sub)) })
    if (Found) return Found.UserId
    return ProvisionSsoUser(Tx, Conn, { Subject: Claims.sub, Email: typeof Claims.email === "string" ? Claims.email : null, Name: typeof Claims.name === "string" ? Claims.name.slice(0, 200) : null })
  })
  await IssueSession(c, UserId, { TenantId: Conn.TenantId, Lifetime: Conn.SessionHours })
  return c.redirect(GetSetting("App.WebUrl"))
}
```

`ProvisionSsoUser` inserts the identity and the membership with `onConflictDoNothing` and re-reads on conflict, links an existing user only under the same-tenant verified-domain rule, and takes a seat with the conditional counter. Cookie start values come from `Oidc.randomPKCECodeVerifier()`, `Oidc.randomState()`, `Oidc.randomNonce()`, and the authorization URL from `Oidc.buildAuthorizationUrl` with `code_challenge` from `Oidc.calculatePKCECodeChallenge`. These are `openid-client` v6 names (v5 used `Issuer.discover` and `client.callback`); check the installed major. `openid-client` sends the current URL without its query as `redirect_uri`, so the callback URL comes from `SystemSettings`, never from `c.req.url` (behind Nginx that is `http://127.0.0.1:…` and the code exchange fails). SAML uses `new SAML({ callbackUrl, entryPoint, issuer, idpCert, audience, wantAssertionsSigned: true, acceptedClockSkewMs: 180_000, validateInResponseTo: "always", cacheProvider })` and `validatePostResponseAsync` (node-saml's clock skew default is 0); the `InResponseTo` cache and the assertion-ID cache are shared across servers (a table with a unique index, not process memory).

Other stacks: `python3-saml` / `Authlib`; `Sustainsys.Saml2` and `Microsoft.Identity.Web` on .NET; Laravel Socialite providers for OIDC.

## Verify

- [ ] `[M]` A connection cannot claim an unverified domain; two tenants cannot verify the same domain.
- [ ] `[M]` An IdP returning another tenant's user's email creates a separate identity in its own tenant only.
- [ ] `[M]` Wrong `state`, replayed code or expired ID token → 401, reason only in logs.
- [ ] `[S]` A replayed SAML response is refused; a response signed by the old certificate works during the overlap.
- [ ] `[S]` With enforcement on, password sign-in for a domain user returns `403 SSO_REQUIRED`; break-glass sign-in alerts.
- [ ] `[A]` A SCIM deactivate ends the user's sessions within a minute.

## Pitfalls

- **Matching SSO users by email across the whole app** → any tenant with its own IdP can take over accounts → `(ConnectionId, Subject)`, same-tenant verified domains only.
- **Tenant id or role from the IdP's claims** → the IdP admin grants themselves platform access → tenant from the connection, role from the tenant's mapping.
- **Enforcing SSO with no break-glass** → IdP misconfiguration locks the whole client out → audited owner fallback.
- **Assertion-ID cache in process memory** → replay works on the other server → shared table.

## Related

`backend/auth/oauth.md` · `backend/auth/sessions.md` · `backend/data/multi-tenancy.md` · `backend/auth/invitations.md` · `domains/saas/seats-licensing.md` · `security/jwt-pitfalls.md` · `security/open-redirect.md`
