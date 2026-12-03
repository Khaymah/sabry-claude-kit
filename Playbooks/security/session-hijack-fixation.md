# Session hijacking and fixation

- **Situation:** "someone used my session", a pentest finding about session fixation, session ids in URLs, cookies shared across subdomains, tenant subdomains hosting custom pages, anonymous cart sessions that become logged-in sessions, 2FA half-way states, admin sessions that never expire, "log out everywhere" that does not.
- **Skip when:** auth is a managed service that issues and rotates its own sessions (still apply the cookie-scope and subdomain rules). Token design, rotation and reuse detection: `backend/auth/sessions.md`; cookie flags and CSRF: `security/headers-cors-csrf.md`.
- **Decision:** every privilege change (sign-in, 2FA completed, impersonation start or end, password change) issues a brand-new session (new refresh chain, new cookie) and discards anything the client held before; session credentials live only in host-only cookies or the `Authorization` header, never in URLs; every session is revocable on the server with idle and absolute limits, and a refresh from a different device family ends the chain. Cookie names, lifetimes and codes are defaults when the project has none; rotation on privilege change and host-only scope stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any app with sign-in: new session on sign-in, nothing in URLs, server-side revocation |
| Standard | Production: device-family binding, recent-auth for sensitive routes, staff idle limits, device list |
| Advanced | Money, admin panels, public API clients: proof-of-possession tokens, session anomaly alerts |

## Rules

### Minimum — always, never cut

- Sign-in creates a new refresh chain and a new cookie; an id the client presented before sign-in (anonymous cart cookie, pre-auth token) is never promoted to an authenticated session. The cart is merged into the user's cart and the anonymous cookie is deleted.
- Password + 2FA: the password step returns a pending token scoped to `/auth/2fa/verify` only, valid 5 minutes, single-use; the full session is created only after 2FA passes.
- Session credentials never appear in a URL, query string, `postMessage` target, log line or analytics event. No route reads a session from `?token=` or `?sid=`; magic links carry a one-time token exchanged for a new session, then redirect to a clean URL (`backend/auth/password-reset.md`).
- Cookies are host-only: no `Domain` attribute. `__Host-` prefix for cookies on `Path=/`; a refresh cookie scoped to the auth path uses `__Secure-`. A sibling subdomain then cannot read, set or shadow them.
- Tenant-authored HTML or scripts (white-label pages, custom storefront code) are served from a separate registrable domain, never a subdomain of the app's domain (`domains/saas/white-label.md`).
- Sign-out revokes the chain in the database, not only the cookie. Password change and reset revoke every other chain and rotate the current one.
- A session belongs to one tenant: a token whose `TenantId` differs from the host's tenant is `401`, never served with the host tenant's data.

### Standard — adds

- Each chain stores `UaFamily` (OS + browser family, not version) next to `AuthTime` and `Amr` (`backend/auth/step-up-auth.md`). A refresh whose family differs from the chain's revokes the chain and returns `401`, with event `Session.BindingMismatch` (`security/security-events.md`). IP changes alone are not a signal: Egyptian mobile carriers change them constantly.
- `AuthTime` is copied on every refresh, never reset; sensitive routes (change email, phone, password, 2FA, payout details, API keys) use `RequireRecentAuth` from `backend/auth/step-up-auth.md` (default 5 minutes, else `403 STEP_UP_REQUIRED`) plus `RequireLiveSession`, so a revoked chain cannot act on its remaining 15 minutes of access token.
- Staff and admin sessions: 30 minutes idle, 12 hours absolute, then sign in again; customer sessions follow `backend/auth/sessions.md`.
- Device list with revoke-one and revoke-all; at most 20 live chains per user, the oldest revoked when a new one starts.

### Advanced — adds

- Public API clients use sender-constrained tokens (DPoP, RFC 9449) or mTLS where the client can hold a key; mobile apps bind refresh tokens to a device key.
- One chain used from two countries within an hour alerts and forces step-up (`security/account-takeover-signals.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker plants a cookie (shared kiosk, or a subdomain setting `Domain=.example.com`) and the victim signs in | Sign-in ignores any presented id and issues a new chain; `__Host-` / host-only cookies cannot be overwritten from a subdomain |
| Old email link with `?token=<access token>` | Ignored for auth; the user lands signed out or on their existing session |
| Pending 2FA token used to call `GET /orders` | `401 AUTH_INVALID`; it is accepted only by `/auth/2fa/verify`, expires in 5 minutes, works once |
| Stolen refresh cookie replayed from another machine with a different browser family | Refresh revokes the chain; `401`; the real user signs in again; event logged |
| Same browser family, attacker refreshes before the victim | Reuse detection on the victim's next refresh revokes the chain (`backend/auth/sessions.md`) |
| User changes password on the phone | Laptop chain revoked; its next refresh is `401`; the phone gets a rotated chain and stays signed in |
| Admin idle for 31 minutes, or active for 12 hours | Next request `401 AUTH_REQUIRED`; sign in again |
| Change payout details 40 minutes after sign-in | `403 STEP_UP_REQUIRED`; after re-entering the password or 2FA code the change proceeds |
| Signed out on the laptop, its 10-minute-old access token then calls a sensitive route | `RequireLiveSession` finds the chain revoked: `401 AUTH_REQUIRED` |
| Cross-tenant: tenant A's token sent to tenant B's host | `401 AUTH_INVALID`; no data from either tenant |
| Data at 100×: 5M chains, 2,000 sensitive requests/s | The live-session check is one lookup of the chain's live row (`ChainId` = `Sid`, partial index `WHERE "ReplacedById" IS NULL` of `backend/auth/sessions.md`); ordinary routes stay stateless on the 15-minute JWT; expired rows are deleted daily in batches of 10,000 |
| Twice / parallel: the user signs in from two tabs at once | Two independent chains, both listed in devices; no shared id, neither revokes the other |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function CompleteSignIn(C: Context<AppEnv>, UserId: string, TenantId: string, Amr: string[]) {
  const Refresh = RandomToken()
  const [Row] = await db.insert(RefreshTokens).values({
    UserId, ActiveTenantId: TenantId, ChainId: crypto.randomUUID(), TokenHash: Sha256(Refresh), DeviceName: DeviceNameOf(C),
    UaFamily: UaFamilyOf(C), AuthTime: sql`now()`, Amr, ExpiresAt: sql`now() + interval '30 days'`,
  }).returning({ ChainId: RefreshTokens.ChainId, AuthTime: RefreshTokens.AuthTime })
  const AnonId = getCookie(C, "__Host-Anon")
  if (AnonId) {
    await MergeAnonymousCart(TenantId, AnonId, UserId)
    deleteCookie(C, "__Host-Anon", { path: "/", secure: true })
  }
  setCookie(C, "__Secure-Refresh", Refresh, { httpOnly: true, secure: true, sameSite: "Lax", path: "/api/v1/auth", maxAge: 30 * 86_400 })
  return { AccessToken: await SignAccess(UserId, { Sid: Row.ChainId, Tid: TenantId, AuthTime: Row.AuthTime, Amr }) }
}

export const RequireLiveSession = createMiddleware<AppEnv>(async (C, Next) => {
  const Claims = C.get("Claims")
  const [Live] = await db.select({ Id: RefreshTokens.Id }).from(RefreshTokens)
    .where(and(eq(RefreshTokens.ChainId, Claims.Sid), eq(RefreshTokens.UserId, Claims.Sub), isNull(RefreshTokens.ReplacedById), isNull(RefreshTokens.RevokedAt), gt(RefreshTokens.ExpiresAt, sql`now()`)))
    .limit(1)
  if (!Live) throw new AppError("AUTH_REQUIRED", 401)
  await Next()
})

AccountRoutes.post("/payout-details", RequireLiveSession, RequireRecentAuth({ MaxAgeSeconds: 300, Factors: 2 }), zValidator("json", PayoutDetailsInput), ChangePayoutDetails)
```

`RequireRecentAuth`, `AuthTime`, `Amr` and `Sid` (the chain's `ChainId`, stable across rotation) are those of `backend/auth/step-up-auth.md`; `RevokeChain` sets `RevokedAt` on every row of the chain, so the live row is caught too. The `Refresh` handler of `backend/auth/sessions.md` copies `AuthTime`, `Amr` and `UaFamily` to the new row, keeps the same `ChainId` as `Sid`, and compares `UaFamilyOf(C)` with the stored family before rotating. `UaFamilyOf` maps the user agent to a short label (`Android-Chrome`, `iOS-Safari`, `Windows-Edge`); for the mobile app it is the app platform.

Other stacks: Express `express-session` needs `req.session.regenerate()` after sign-in; Laravel calls `$request->session()->regenerate()` on login (built into its auth scaffolding); ASP.NET Core cookie auth issues a new ticket on `SignInAsync`.

## Verify

- [ ] `[M]` The session cookie value before and after sign-in differs; the pre-sign-in value is rejected afterwards.
- [ ] `[M]` `grep -rnE "query\(['\"](token|sid|session)" -i src/` finds no route that authenticates from the URL.
- [ ] `[M]` `Set-Cookie` headers carry no `Domain=` attribute.
- [ ] `[S]` A refresh with a different browser family returns 401 and revokes the chain.
- [ ] `[S]` A sensitive route 6 minutes after sign-in returns 403 `STEP_UP_REQUIRED`; after sign-out on that device it returns 401.
- [ ] `[A]` A DPoP-bound token replayed without the key is rejected.

## Pitfalls

- **Upgrading the anonymous session row to "logged in"** → fixation: whoever set that id is now signed in → new session, merge the cart.
- **`Domain=.example.com` so the cookie works on every subdomain** → any tenant subdomain reads or overwrites it → host-only cookies, a separate domain for tenant content.
- **Resetting `AuthTime` on refresh** → step-up never triggers → keep the original sign-in time.

## Related

`backend/auth/sessions.md` · `backend/auth/step-up-auth.md` · `security/headers-cors-csrf.md` · `backend/auth/impersonation.md` · `backend/auth/otp.md` · `security/account-takeover-signals.md` · `domains/saas/white-label.md`
