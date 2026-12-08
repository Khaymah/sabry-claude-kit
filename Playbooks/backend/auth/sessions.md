# Sessions: sign-in, refresh and sign-out

- **Situation:** sign-in and sign-out, "remember me", access and refresh tokens, JWT, cookies, mobile sessions, "log out of all devices", a device list.
- **Skip when:** auth is a managed service (Clerk, Auth0, Supabase Auth, Firebase); use its SDK and add only what it lacks.
- **Decision:** (owner stack; token type, lifetimes and cookie name and path follow the project's existing auth, and only a project with none gets these defaults) a short-lived access JWT (15 min, `jose`) sent in `Authorization: Bearer`, plus a long-lived **rotating** refresh token: random, stored only as a hash, one row per device, sent as an `httpOnly; Secure; SameSite` cookie on the web and kept in secure storage on mobile. Reusing an already-rotated refresh token revokes the whole device session.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Internal tool: hashed passwords, hashed refresh tokens, sign-out revokes |
| Standard | Public production: rotation with reuse detection, device list, sign-in throttling |
| Advanced | Money, admin panels, sensitive data: 2FA, new-device alerts, step-up for sensitive actions |

## Rules

### Minimum — always, never cut

- Passwords: `Bun.password.hash` (argon2id) / `verify`; minimum length 10, checked against a small breached-passwords list; no maximum below 128.
- Sign-in answers the same `401 AUTH_INVALID` for unknown email and wrong password.
- Refresh token (type and lifetime follow existing auth; defaults shown): 32 random bytes, stored as SHA-256; lifetime 30 days. One row per token in `RefreshTokens(Id, UserId, ChainId, TokenHash, ExpiresAt, RevokedAt, ReplacedById, ReplacedAt, DeviceId, DeviceName, LastUsedAt, LastActivityAt, SessionStartedAt, AuthTime, Amr text[], ActiveTenantId, UaFamily, RiskyUntil)`; a chain is one device session, and other auth files add no columns of their own (`step-up-auth.md` reads `AuthTime`/`Amr`, `multi-org-membership-switching.md` `ActiveTenantId`, `trusted-devices.md` `DeviceId`, `security/session-hijack-fixation.md` `UaFamily`, `security/account-takeover-signals.md` `RiskyUntil`).
- Web cookie (name and path follow existing auth; the flags below stay mandatory): `HttpOnly; Secure; SameSite=Lax; Path=/api/v1/auth`; the access token lives in memory in the SPA, never in `localStorage`.
- Sign-out revokes the device's refresh token; password change and reset revoke all of the user's tokens.
- JWT: `HS256` with a secret from `SystemSettings` (or `EdDSA` when other services verify), `exp` 15 min, `sub` = user id, `Sid` = the chain's `ChainId` (stable across rotation), `Tid` = `ActiveTenantId`, `AuthTime`, `Amr`, `iss`/`aud` checked, 30 s clock leeway. Code that needs the device session finds its one live row with `"ChainId" = Sid AND "ReplacedById" IS NULL AND "RevokedAt" IS NULL`, never by row id (the row id changes on every rotation).

### Standard — adds

- Rotation: every refresh issues a new refresh token, copies `ChainId`, `DeviceId`, `DeviceName`, `SessionStartedAt`, `LastActivityAt`, `AuthTime`, `Amr`, `ActiveTenantId`, `UaFamily` and `RiskyUntil` into the new row, marks the old one replaced (`ReplacedById`), signs `Sid`/`Tid` from the chain and returns `TenantId` in the body, so a tab notices a tenant switch made in another tab. Presenting a replaced token → `RevokeChain` (sets `RevokedAt` on every row of the chain) and `401`.
- A 20-second grace window for the just-replaced token returns the same new pair, so two tabs refreshing at once don't trigger reuse detection.
- Sign-in throttling: per identifier with progressive temporary locks (5 failures → 1 min, doubling to a 60 min cap, `security/brute-force-lockout.md`) and per IP (`backend/reliability/rate-limit.md`); never a permanent lock an attacker can trigger.
- Devices view: list active refresh tokens with device name and last use; revoke one or all.
- Idle and absolute limits, when the owner or a client policy asks (`Auth.IdleMinutes`, off by default; `Auth.AbsoluteHours`, default 720; a tenant may shorten both within platform bounds): idle deadline = `LastActivityAt` + idle minutes, absolute = `SessionStartedAt` + hours. `GET /api/session` returns `{ IdleExpiresAt, AbsoluteExpiresAt, ServerNow }` from the live row and never extends anything; `POST /api/session/keep-alive` sets `LastActivityAt = now()` (one per minute per chain, else `429 RATE_LIMITED`) and returns the same body. Any other request without `X-Background: 1` moves `LastActivityAt` at most once a minute with a conditional `UPDATE … WHERE "LastActivityAt" < now() - interval '1 minute'`; requests with that header never do. With an idle limit set, the auth middleware checks the live row by `Sid` through a cache of at most 30 s and answers `401 AUTH_REQUIRED` past either deadline; refresh refuses past them too. Endpoint names and the header are the defaults `frontend/session-expiry-ui.md` uses.
- Access tokens carry `PermissionsVersion`; a role change bumps it, and the auth middleware rejects stale tokens for permission-sensitive routes (cached lookup, not a DB hit per request).

### Advanced — adds

- 2FA (TOTP, `backend/auth/otp.md`) with hashed recovery codes; required for admins.
- New-device sign-in email or push; step-up (re-enter password or 2FA) for changing email, password, payout details.
- Refresh tokens bound to the device (a device key on mobile) where the platform supports it.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Access token expired mid-request burst | The client refreshes once (single in-flight refresh), then retries the queued requests |
| User deleted or disabled | Refresh fails (join on an active user); access tokens die within 15 min, or at once for sensitive routes via `PermissionsVersion` |
| Stolen refresh token used after the real client rotated | Reuse detected → whole chain revoked → real user signs in again; event logged |
| Mobile app offline for 40 days | Refresh token expired → sign-in screen, no silent failure loop |
| CSRF on the refresh cookie | Refresh endpoint is `POST`, checks `Origin` against allowed origins; the cookie is `SameSite=Lax` and scoped to the auth path |
| 100×: millions of refresh rows, 1,000 refreshes/s | Index on `TokenHash` (unique), `ChainId` (for `RevokeChain`), partial `("ChainId") WHERE "ReplacedById" IS NULL` (the live-row lookup by `Sid`) and `(UserId, RevokedAt)`; a daily job deletes expired rows in batches |
| Dashboard polling every 30 s with `X-Background: 1`, idle limit 15 min | `LastActivityAt` never moves; the first poll after the deadline gets `401 AUTH_REQUIRED` and refresh is refused |
| Client sends its own `IdleExpiresAt` or calls keep-alive in a loop with a stolen cookie | Deadlines are server state; keep-alive is rate limited and never passes `AbsoluteExpiresAt`; revoking the chain ends it at once |
| Twice / parallel: two tabs refresh at once | The grace window returns the same new pair to both |

## Example — Standard, Bun + Hono

The sample uses the owner's default token, cookie name and path; keep the project's own.

```ts
export async function Refresh(c: Context, Presented: string) {
  const Hash = await Sha256Hex(Presented)
  const [Row] = await db.select().from(RefreshTokens).where(and(eq(RefreshTokens.TokenHash, Hash),
    exists(db.select({ Id: Users.Id }).from(Users).where(and(eq(Users.Id, RefreshTokens.UserId), eq(Users.IsActive, true), NotDeleted(Users))))))
  if (!Row || Row.RevokedAt || Row.ExpiresAt < new Date()) throw new AppError("AUTH_INVALID", 401)
  if (PastDeadline(Row, Date.now())) throw new AppError("AUTH_REQUIRED", 401)
  if (Row.ReplacedById) {
    if (Date.now() - Row.ReplacedAt!.getTime() < 20_000) return ReissueFor(Row.ReplacedById)
    await RevokeChain(Row.ChainId)
    Logger.warn({ UserId: Row.UserId, ChainId: Row.ChainId }, "refresh token reuse")
    throw new AppError("AUTH_INVALID", 401)
  }
  const Next = RandomToken()
  const { ChainId, DeviceId, DeviceName, SessionStartedAt, LastActivityAt, AuthTime, Amr, ActiveTenantId, UaFamily, RiskyUntil } = Row
  const NewId = await db.transaction(async (Tx) => {
    const [Created] = await Tx.insert(RefreshTokens).values({
      UserId: Row.UserId, TokenHash: await Sha256Hex(Next), ChainId, DeviceId, DeviceName, SessionStartedAt, LastActivityAt, AuthTime, Amr, ActiveTenantId, UaFamily, RiskyUntil,
      ExpiresAt: sql`now() + interval '30 days'`,
    }).returning({ Id: RefreshTokens.Id })
    const [Marked] = await Tx.update(RefreshTokens)
      .set({ ReplacedById: Created.Id, ReplacedAt: sql`now()`, LastUsedAt: sql`now()` })
      .where(and(eq(RefreshTokens.Id, Row.Id), isNull(RefreshTokens.ReplacedById)))
      .returning({ Id: RefreshTokens.Id })
    if (!Marked) throw new AppError("AUTH_RETRY", 409)
    return Created.Id
  })
  setCookie(c, "Refresh", Next, { httpOnly: true, secure: true, sameSite: "Lax", path: "/api/v1/auth", maxAge: 30 * 86_400 })
  return { AccessToken: await SignAccess(Row.UserId, { Sid: ChainId, Tid: ActiveTenantId, AuthTime, Amr }), TenantId: ActiveTenantId, RefreshId: NewId }
}
```

`ReissueFor` returns the pair already issued for the grace window from a 20-second cache keyed by the new token id; the conditional update makes two simultaneous refreshes of the same token produce one rotation. `PastDeadline` compares `SessionStartedAt` + `Auth.AbsoluteHours` and, when an idle limit is set, `LastActivityAt` + `Auth.IdleMinutes` with the same `Now`. `RevokeChain(ChainId)` is one `UPDATE "RefreshTokens" SET "RevokedAt" = now() WHERE "ChainId" = $1 AND "RevokedAt" IS NULL`, so a rotated-away row is revoked too.

Other stacks: Next.js with Auth.js database sessions is fine when the project uses it; Laravel Sanctum for SPA cookie sessions.

## Verify

- [ ] `[M]` No plaintext refresh token in the database; no access token in `localStorage` (`grep -rn localStorage src/`).
- [ ] `[M]` Wrong password and unknown email return the same body.
- [ ] `[M]` After sign-out, the old refresh token returns 401.
- [ ] `[S]` Replaying a rotated token after 30 s revokes the chain.
- [ ] `[S]` Two parallel refreshes with the same token both succeed with the same new pair.
- [ ] `[S]` Six wrong passwords in a minute are throttled.
- [ ] `[S]` After a refresh, the new access token has the same `Sid` and `Tid`, and step-up and tenant switch still find the live row.
- [ ] `[S]` With `Auth.IdleMinutes = 15`, background polls alone end the session after 15 minutes; one keep-alive per minute at most.
- [ ] `[A]` Admin sign-in without 2FA is refused.

## Pitfalls

- **Long-lived JWT with no refresh** → can't revoke a stolen token → 15-minute access + revocable refresh.
- **Tokens in `localStorage`** → any XSS steals sessions → memory + httpOnly cookie.
- **Rotation without a grace window** → users logged out by their own tabs → 20 s grace.

## Related

`backend/auth/password-reset.md` · `backend/auth/step-up-auth.md` · `backend/auth/multi-org-membership-switching.md` · `frontend/session-expiry-ui.md` · `backend/auth/rbac.md` · `backend/auth/otp.md` · `Stacks/Bun-Hono.md` §Auth
