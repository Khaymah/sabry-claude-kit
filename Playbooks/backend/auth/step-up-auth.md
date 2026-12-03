# Step-up authentication for sensitive actions

- **Situation:** "ask for the password again before changing the email", confirm a payout or a bank account change with the 2FA code, re-authenticate before deleting the account or creating an API key, "the session is 20 days old and can still change the password", sudo mode.
- **Skip when:** the app has no action more sensitive than normal use. Which factors exist: `backend/auth/two-factor-totp.md`, `backend/auth/passkeys-webauthn.md`, `backend/auth/otp.md`; the UI prompt: `frontend/auth-ui.md`.
- **Decision:** the server records when and how the current device session last authenticated (`AuthTime`, `Amr` on the refresh-token row, copied into each access token); sensitive routes declare a maximum age and factor count and answer `403 STEP_UP_REQUIRED` when the token is older or weaker; re-authenticating updates the row and returns a new access token. Money-moving actions at Advanced bind the step-up to the exact action (amount and destination), single use. The project's existing auth convention (claim names, ages, error codes) wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Account-takeover actions (email, password, 2FA, deletion) need a recent password or factor |
| Standard | Admin and money actions: declared per route, factor count, route test, rate-limited step-up |
| Advanced | Payouts, transfers, wallet withdrawals: action-bound confirmation (amount and destination signed or coded) |

## Rules

### Minimum — always, never cut

- `RefreshTokens` gains `AuthTime timestamptz` and `Amr text[]` (`pwd`, `otp`, `totp`, `hwk` for passkey, `email`, `sso`); sign-in sets them, refresh copies them into the new access token unchanged, and only a step-up updates them.
- Sensitive routes use `RequireRecentAuth({ MaxAgeSeconds, Factors })` middleware; defaults: 5 minutes and 1 factor for email, phone and password change and account deletion; 5 minutes and 2 factors (when the user has 2FA) for 2FA changes, API keys, role changes and payout details.
- The check reads `AuthTime` and `Amr` only from the verified access token, never from a header or body, and compares with the server clock.
- Failing the check answers `403 STEP_UP_REQUIRED` with `Details: { MaxAgeSeconds, Methods }` listing the methods this user has; the frontend prompts and retries the same request with the same idempotency key.
- The step-up endpoint verifies the factor with the same limits as sign-in (`security/brute-force-lockout.md`: per-user counter, 5 failures lock); a wrong factor is `401 AUTH_INVALID`.
- Step-up updates only the current device's live refresh row, found by the `Sid` claim (the device session's `ChainId`, stable across rotation) with `ReplacedById IS NULL AND RevokedAt IS NULL`, never every session of the user. Refresh copies `AuthTime` and `Amr` into the rotated row.
- Changing a factor requires that factor or a stronger one: turning off 2FA needs a current TOTP code or passkey, not just the password.
- Impersonation sessions can never step up (`backend/auth/impersonation.md`); those routes are blocked for them.

### Standard — adds

- Every route carries a sensitivity label in the route registry; a test fails when a route whose permission is in the sensitive list lacks `RequireRecentAuth`.
- A passkey with user verification counts as 2 factors; a magic link or SMS OTP counts as 1.
- SSO users step up at their IdP: authorization request with `prompt=login` and `max_age=0`, and the returned ID token's `auth_time` must be after the step-up start (`backend/auth/sso-saml-oidc.md`).
- Step-up success and failure write security events (`security/security-events.md`); 3 failed step-ups on one session revoke that session.

### Advanced — adds

- Action-bound confirmation for payouts and transfers: the server creates `ActionChallenges (UserId, ActionHash, ExpiresAt 5 min, UsedAt)` where `ActionHash` = SHA-256 of the canonical action (`Type`, `AmountMinor`, `Currency`, `DestinationId`); the user approves with a passkey assertion over that challenge or a TOTP code, and the action endpoint consumes the challenge for that exact hash in its own transaction.
- The approval screen shows the amount and destination from the server, never from client state.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Stolen 20-day-old refresh token used to change the email | Fresh access token still carries the old `AuthTime`: `403 STEP_UP_REQUIRED`; the thief lacks the password |
| Client sends `X-Auth-Time: now` or edits the JWT payload | Ignored; an edited JWT fails signature: `401 AUTH_INVALID` |
| Step-up at 10:00, payout details changed at 10:04, API key at 10:06 | First passes (4 min), second `403 STEP_UP_REQUIRED` (6 min > 5) |
| Step-up on the laptop, action attempted from the phone | The phone's session row is older: `403 STEP_UP_REQUIRED` |
| User without 2FA on a 2-factor route | Password step-up accepted and the UI recommends enabling 2FA; for admin roles with mandatory 2FA, `403 MFA_SETUP_REQUIRED` |
| Payout approved for 1,000.00 EGP to account A, request altered to 9,000.00 EGP or account B | `ActionHash` mismatch: `403 STEP_UP_REQUIRED`, challenge not consumed |
| Step-up attempt carrying another user's session id in the body | The session id comes from the token only; the body field is ignored |
| Data at 100×: 200 step-ups/s at month-end payouts | One conditional update of the live session row through the `ChainId` index; `ActionChallenges` purged daily, unique on `(UserId, ActionHash)` while unused |
| Twice / parallel: the payout endpoint called twice with one approved challenge | The challenge is consumed by a conditional update in the payout transaction: one payout, the second gets `403 STEP_UP_REQUIRED` (plus the idempotency key returns the first result) |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TStepUp = { MaxAgeSeconds: number; Factors: 1 | 2 }
const StrongMethods = new Set(["totp", "hwk", "otp"])
const FirstMethods = new Set(["pwd", "sso", "email"])

export const RequireRecentAuth = (Rule: TStepUp) => createMiddleware<AppEnv>(async (c, Next) => {
  const Claims = c.get("Claims")
  if (Claims.Imp) throw new AppError("FORBIDDEN", 403)
  const AgeSeconds = Math.floor(Date.now() / 1000) - Claims.AuthTime
  const Count = Claims.Amr.includes("hwk") ? 2 : (Claims.Amr.some((M) => StrongMethods.has(M)) ? 1 : 0) + (Claims.Amr.some((M) => FirstMethods.has(M)) ? 1 : 0)
  const Needs = Rule.Factors === 2 && (await UserHasSecondFactor(Claims.Sub)) ? 2 : 1
  if (AgeSeconds > Rule.MaxAgeSeconds || Count < Needs) {
    throw new AppError("STEP_UP_REQUIRED", 403, { MaxAgeSeconds: Rule.MaxAgeSeconds, Methods: await AvailableMethods(Claims.Sub) })
  }
  await Next()
})

export async function CompleteStepUp(c: Context<AppEnv>, Methods: string[]) {
  const Claims = c.get("Claims")
  const [Row] = await db.update(RefreshTokens)
    .set({ AuthTime: sql`now()`, Amr: Methods })
    .where(and(eq(RefreshTokens.ChainId, Claims.Sid), eq(RefreshTokens.UserId, Claims.Sub), isNull(RefreshTokens.ReplacedById), isNull(RefreshTokens.RevokedAt)))
    .returning({ AuthTime: RefreshTokens.AuthTime, Amr: RefreshTokens.Amr })
  if (!Row) throw new AppError("AUTH_INVALID", 401)
  return { AccessToken: await SignAccess(Claims.Sub, { Sid: Claims.Sid, AuthTime: Row.AuthTime, Amr: Row.Amr }) }
}

UsersRoutes.post("/me/email", Auth, RequireRecentAuth({ MaxAgeSeconds: 300, Factors: 1 }), zValidator("json", EmailChangeSchema), UsersController.StartEmailChange)
```

`CompleteStepUp` runs only after the route verified the submitted password, TOTP code or passkey assertion under the brute-force counter, and passes the methods that were proven. `Sid` is the device session's `ChainId` (`backend/auth/sessions.md`), so a rotation between the token and the step-up still finds the live row; a magic-link (`email`) or SSO sign-in counts as the first factor like a password. `UserHasSecondFactor` and `AvailableMethods` read a per-user cache invalidated when factors change.

Other stacks: Laravel `password.confirm` middleware (default 3 hours: lower it); ASP.NET `MaxAge` with `auth_time`; Auth0 and Okta step-up via `acr_values` and `max_age`.

## Verify

- [ ] `[M]` Changing email with a token whose `AuthTime` is 6 minutes old returns `403 STEP_UP_REQUIRED`.
- [ ] `[M]` A tampered `AuthTime` claim fails signature verification.
- [ ] `[M]` Turning off 2FA with only the password is refused.
- [ ] `[S]` The route test fails when a sensitive-permission route lacks `RequireRecentAuth`.
- [ ] `[A]` A payout whose amount differs from the approved challenge is refused and the challenge stays unused.

## Pitfalls

- **Step-up flag stored in the browser (`sessionStorage.Confirmed = true`)** → trivially set by an attacker → server-side `AuthTime`.
- **Updating `AuthTime` on every refresh** → old stolen tokens always look fresh → only sign-in and step-up set it.
- **"Confirm payout" without binding amount and destination** → approved small payout replayed as a large one → `ActionHash`.

## Related

`backend/auth/sessions.md` · `frontend/auth-ui.md` · `backend/auth/two-factor-totp.md` · `backend/auth/passkeys-webauthn.md` · `security/brute-force-lockout.md` · `backend/reliability/idempotency.md`
