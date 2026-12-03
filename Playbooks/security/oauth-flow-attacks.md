# OAuth flow attacks

- **Situation:** a pentest finding on "Sign in with Google / Microsoft / Apple", "someone got into an account through Google sign-in", account linking by email, a "Connect Google" button in settings, several providers on one callback, the mobile app sends a Google token to our API, restricting sign-in to the client's Google Workspace domain.
- **Skip when:** no social or OIDC sign-in exists. The base flow (PKCE, `state`, ID token checks, `(Provider, Subject)` identities): `backend/auth/oauth.md`; per-tenant enterprise SSO: `backend/auth/sso-saml-oidc.md`; `redirect_uri` and `returnTo` matching: `security/open-redirect.md`. This file covers the attacks those flows still allow.
- **Decision:** each flow starts with a server-stored, single-use `OAuthStates` row (provider, intent, user for linking, PKCE verifier, nonce, return path) bound to the browser by a cookie; the callback accepts only the provider that row names, and an identity is linked to an existing account only when both the provider's email claim is trustworthy and our own account's email was verified by us; otherwise the unverified local credentials are revoked before linking. Codes and table names are defaults when the project has none; single-use state, intent binding and the verified-on-both-sides linking rule stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any social sign-in: server-side state, per-provider callbacks, no access tokens as identity, pre-hijacking rule |
| Standard | Several providers, account linking in settings, mobile sign-in, Microsoft accounts |
| Advanced | Workspace-restricted sign-in for clients, provider tokens kept to call provider APIs, high-value accounts |

## Rules

### Minimum — always, never cut

- `state` is 32 random bytes; only its SHA-256 is stored in `OAuthStates` with `Provider`, `Intent` (`SignIn` or `Link`), `UserId` (link only), `CodeVerifier`, `Nonce`, `ReturnTo`, `ExpiresAt` (10 min) and `UsedAt`. The callback consumes it with one conditional `UPDATE … WHERE "UsedAt" IS NULL AND "ExpiresAt" > now()`.
- The same `state` value is also in a `__Host-` cookie set when the flow starts; the callback requires both to match, so a callback link sent to a victim's browser fails (login CSRF).
- One callback path per provider (`/auth/oauth/google/callback`), and the state row's `Provider` must equal the path's provider; the code is exchanged only at that provider's token endpoint (mix-up attack). When the provider returns an `iss` parameter (RFC 9207), it must equal the expected issuer.
- PKCE with `S256` only; `response_type=code` only. Never the implicit flow, never tokens in the URL fragment.
- The user's identity comes only from a verified ID token (signature, `iss`, `aud` = our client id, `exp`, `nonce` = the state row's nonce). Never from an access token sent by a client to a `userinfo` endpoint: any app the user signed into holds a valid Google access token for them.
- Account pre-hijacking: a provider sign-in whose verified email matches a local account whose email we never verified does not just link. The local password is cleared, its sessions, reset tokens, other linked identities and MFA factors are removed, then the identity is linked and the email marked verified.
- The callback is a server route that redirects at once; it renders no HTML and loads no third-party script while `code` is in the URL (`Referrer-Policy: no-referrer` on it).

### Standard — adds

- Linking from settings uses `Intent = Link` with the signed-in `UserId` in the state row, requires a re-authentication in the last 10 minutes (`backend/auth/step-up-auth.md`), and the callback checks the current session's user equals that `UserId`. An attacker cannot finish a link in the victim's browser.
- If the identity being linked already belongs to another user, the link is refused with `409 OAUTH_IDENTITY_IN_USE`; identities never move between accounts silently.
- Each link, unlink and sign-in from a new provider writes a security event and emails the account's address (`security/security-events.md`).
- Email trust per provider is a table, not a guess (re-check each provider's current docs when you build it): Google `email_verified` true; Apple `email_verified` true or the string `"true"`; Microsoft Entra only when the optional claim `xms_edov` (email domain owner verified) is true, otherwise never link by email. Entra identities are keyed by `tid` + `oid`, not by `email` or `preferred_username`.
- Mobile ID tokens: `aud` must be one of our listed mobile client ids, `iat` within 10 minutes, and the `nonce` checked whenever the SDK supports it.

### Advanced — adds

- Workspace-restricted sign-in checks the ID token's `hd` claim against the tenant's verified domain; the `hd` query parameter on the authorize URL is only a UI hint.
- Provider refresh tokens kept for API calls are encrypted (`security/encryption-at-rest-key-rotation.md`), scoped to the minimum, and revoked at the provider on unlink and account deletion.
- Sign-ins through a provider for staff or admin accounts still require our own second factor.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker sends a victim a callback URL with the attacker's `code` and a valid `state` the attacker started | The victim's browser has no matching `__Host-` state cookie → `400 AUTH_OAUTH_STATE`; no session |
| Attacker registers `victim@gmail.com` with a password (never verified), victim later signs in with Google | Google's verified email matches: the attacker's password, sessions, other linked identities and MFA factors are removed, the Google identity is linked, the email marked verified |
| Local account with an email we verified, Google says the same email is verified | Linked automatically; security event and notification email |
| Microsoft account whose `email` claim names a domain the user does not own (`xms_edov` missing) | Not linked by email; a new account is created only if no local account has that email, else `409 ACCOUNT_EXISTS_SIGN_IN_TO_LINK` |
| Code from Provider A replayed at Provider B's callback, or state row created for Google used on the Apple path | State provider mismatch → `400 AUTH_OAUTH_STATE`; the code is never sent to another provider |
| Same callback URL opened twice (refresh or a back button) | The state row is already used → `400 AUTH_OAUTH_STATE`; if the browser has a session it goes to the app instead |
| Mobile app posts a Google access token, or an ID token issued to another app | Access tokens are not accepted (`400 VALIDATION_FAILED`); an ID token with a foreign `aud` → `401 AUTH_INVALID_TOKEN` |
| Victim clicks a "Connect Google" link the attacker started | The victim's browser has no matching state cookie → `400 AUTH_OAUTH_STATE`; if a cookie does match but the row's `UserId` differs from the session user → `403 OAUTH_LINK_MISMATCH`; nothing linked either way |
| Users are per tenant and an identity linked at tenant A signs in on tenant B's host | Lookup is `(TenantId, Provider, Subject)` with the tenant from the host; no match → normal new-account flow at B, never A's user |
| Huge or malformed `state` or `code` query values (10 KB, non-base64url) | `400 AUTH_OAUTH_STATE` before any database or provider call; length capped at 512 |
| 100×: 500 sign-ins/s and an attacker flooding the start endpoint | State insert is one indexed row per start, start is rate-limited per IP, a job deletes rows past `ExpiresAt` hourly; the lookup is by the unique `StateHash` |
| Twice / parallel: two callbacks with the same state at the same moment | The conditional `UPDATE` returns the row to one of them; the other gets `400 AUTH_OAUTH_STATE` |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Sha256 = (V: string) => new Bun.CryptoHasher("sha256").update(V).digest("hex")

export async function ConsumeState(C: Context, Provider: string) {
  const State = C.req.query("state") ?? ""
  const Cookie = getCookie(C, "__Host-OAuthState") ?? ""
  deleteCookie(C, "__Host-OAuthState", { path: "/", secure: true })
  if (State.length < 32 || State.length > 512 || State !== Cookie) throw new AppError("AUTH_OAUTH_STATE", 400)
  const [Row] = await db.update(OAuthStates).set({ UsedAt: sql`now()` })
    .where(and(eq(OAuthStates.StateHash, Sha256(State)), eq(OAuthStates.Provider, Provider), isNull(OAuthStates.UsedAt), gt(OAuthStates.ExpiresAt, sql`now()`)))
    .returning()
  if (!Row) throw new AppError("AUTH_OAUTH_STATE", 400)
  return Row
}

export async function ResolveIdentity(Tx: TTx, State: TOAuthState, SessionUserId: string | null, Claims: TTrustedClaims) {
  const [Known] = await Tx.select({ UserId: UserIdentities.UserId }).from(UserIdentities)
    .where(and(eq(UserIdentities.Provider, Claims.Provider), eq(UserIdentities.Subject, Claims.Subject)))
  if (State.Intent === "Link") {
    if (!SessionUserId || SessionUserId !== State.UserId) throw new AppError("OAUTH_LINK_MISMATCH", 403)
    if (Known && Known.UserId !== SessionUserId) throw new AppError("OAUTH_IDENTITY_IN_USE", 409)
    if (!Known) await Tx.insert(UserIdentities).values({ UserId: SessionUserId, Provider: Claims.Provider, Subject: Claims.Subject })
    return SessionUserId
  }
  if (Known) return Known.UserId
  const [Local] = Claims.EmailTrusted ? await Tx.select().from(Users).where(eq(Users.EmailKey, Claims.Email.toLowerCase())).for("update") : []
  if (!Local) return CreateUserWithIdentity(Tx, Claims)
  if (!Local.EmailVerifiedAt) {
    await Tx.update(Users).set({ PasswordHash: null, EmailVerifiedAt: sql`now()` }).where(eq(Users.Id, Local.Id))
    await Tx.delete(UserIdentities).where(eq(UserIdentities.UserId, Local.Id))
    await RevokeAllSessionsTokensAndFactors(Tx, Local.Id)
  }
  await Tx.insert(UserIdentities).values({ UserId: Local.Id, Provider: Claims.Provider, Subject: Claims.Subject })
  return Local.Id
}
```

`TTrustedClaims` is built only from a verified ID token, and `EmailTrusted` from the per-provider trust table above. When no local user matches and the email is not trusted, `CreateUserWithIdentity` hits the unique email index if one exists and answers `409 ACCOUNT_EXISTS_SIGN_IN_TO_LINK`. The `FOR UPDATE` on the local user keeps a parallel password reset from racing the revoke. When users are per tenant, both lookups and the inserts also carry the `TenantId` resolved from the host, and the unique index is `(TenantId, Provider, Subject)`.

Other stacks: Auth.js `allowDangerousEmailAccountLinking` is exactly the unsafe default this file forbids; leave it off and link through a verified flow. Passport and Laravel Socialite give you the profile only: the linking rules above are yours to add.

## Verify

- [ ] `[M]` A callback with a valid state but no state cookie returns 400; the same state used twice returns 400.
- [ ] `[M]` An unverified password account, then a Google sign-in with that email: the old password no longer signs in.
- [ ] `[M]` `grep` finds no `userinfo` call that decides who the user is from a client-supplied access token.
- [ ] `[S]` A link callback finished in a session of another user returns 403 and links nothing.
- [ ] `[S]` A Microsoft ID token without `xms_edov` never links to an existing account.
- [ ] `[A]` An ID token with `hd` of another domain is refused for a workspace-restricted tenant.

## Pitfalls

- **Linking accounts on any matching email** → takeover through a provider that does not verify emails → per-provider trust table plus verified local email.
- **`state` only in a cookie, compared with itself** → no single-use, no provider binding → server row consumed once.
- **One shared callback for all providers** → mix-up: a code goes to the wrong token endpoint → one path per provider, checked against the state row.
- **Checking `hd` on the authorize URL** → anyone with a personal account removes it → check the ID token claim.

## Related

`backend/auth/oauth.md` · `backend/auth/sso-saml-oidc.md` · `security/open-redirect.md` · `security/jwt-pitfalls.md` · `security/session-hijack-fixation.md` · `backend/auth/step-up-auth.md` · `security/security-events.md`
