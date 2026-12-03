# Two-factor with an authenticator app (TOTP)

- **Situation:** "enable 2FA", Google or Microsoft Authenticator, QR code setup, "the code is always wrong", mandatory 2FA for admins or for a whole company, recovery codes, turning 2FA off, an admin resetting a member's 2FA.
- **Skip when:** auth is a managed service with MFA built in (configure it there); codes sent by SMS, WhatsApp or email only (`backend/auth/otp.md`); passkeys are the only second factor (`backend/auth/passkeys-webauthn.md`).
- **Decision:** TOTP per RFC 6238 with the `otpauth` package (SHA-1, 6 digits, 30 s, window ±1 step): the secret is generated on the server, stored encrypted, and stays `Pending` until the user proves one code; sign-in becomes two phases where a correct password yields only a 5-minute single-use MFA challenge, never a session; the accepted time step is stored so no code works twice; 10 single-use recovery codes are stored as HMACs. The project's existing auth convention (factor library, error codes) wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Optional 2FA for users who want it: pending/active setup, two-phase sign-in, replay guard, attempt limit |
| Standard | Production with staff or money: recovery codes, mandatory 2FA per role or tenant, audited admin reset, alerts |
| Advanced | Admin panels, fintech: passkeys preferred with TOTP as fallback, trusted devices, enforcement reports |

## Rules

### Minimum — always, never cut

- Secret: 20 random bytes (`new Secret({ size: 20 })`), `SHA1`, 6 digits, 30 s. Many authenticator apps ignore other algorithms and digit counts, so codes silently never match.
- The secret is encrypted at rest (`EncryptField`, `security/encryption-at-rest-key-rotation.md`), shown once at setup as a QR code and as base32 text for manual entry, and never returned by any later endpoint or written to logs.
- Setup writes `UserMfa` with `Status = 'Pending'` and `PendingExpiresAt = now() + 15 min`; only a valid code from that secret flips it to `Active`. Restarting setup replaces a pending secret, never an active one (`409 MFA_ALREADY_ACTIVE`).
- Sign-in with a correct password on an account with active 2FA returns `{ MfaRequired: true, ChallengeToken }` and nothing else: no access token, no refresh cookie. The challenge is 32 random bytes stored as SHA-256 in `MfaChallenges` (`UserId`, `ExpiresAt` 5 min, `Attempts`, `UsedAt`).
- The user id comes from the challenge row, never from the request body.
- A code is accepted only if `validate({ token, window: 1 })` matches and one conditional update moves `LastUsedStep` forward (`WHERE "LastUsedStep" < $Step`); no row back is a replay.
- Five wrong codes kill the challenge; a per-user second-factor counter follows `security/brute-force-lockout.md` and is not reset by a correct password.
- Wrong, expired, replayed code and dead challenge all answer `401 MFA_INVALID`.
- Input is trimmed of spaces and dashes and Arabic-Indic digits (`١٢٣٤٥٦`) are mapped to ASCII before the 6-digit check; anything else is `401 MFA_INVALID` without touching the secret.
- Turning 2FA off requires a current code (or a recovery code) in the same request, revokes the user's other sessions and emails the user.

### Standard — adds

- 10 recovery codes of 10 base32 characters (`ABCDE-FGHJK`), generated at activation, shown once, stored as HMAC-SHA256 with a server key from `SystemSettings` (50 bits is too little for a plain hash if the table leaks). Each is consumed by a conditional update; using one emails the user and shows how many remain; regenerating replaces all of them and needs a current code.
- Mandatory 2FA by role (`Admin`, `Owner`) or by a tenant setting with a dated grace period: after it, a user without 2FA gets a setup-only session that can call only the enrolment and sign-out routes (`403 MFA_SETUP_REQUIRED` elsewhere).
- Admin reset of a member's 2FA: permission `Users.ResetMfa`, same tenant, a reason, never on oneself or a higher role; it deletes `UserMfa`, revokes the target's sessions, emails them and writes an audit row (`backend/data/audit-log.md`). Self-service loss of the device: `backend/auth/account-recovery.md`.
- `Auth.MfaChanged` and `Auth.SignInFailed` (with `Factor: "Totp"`) go through `LogSecurityEvent` (`security/security-events.md`); MFA disabled on an admin alerts.
- Five wrong codes after a correct password email the user: "someone knows your password".

### Advanced — adds

- Passkeys as the first choice, TOTP as the fallback factor (`backend/auth/passkeys-webauthn.md`); "remember this device" per `backend/auth/trusted-devices.md`.
- A tenant enforcing 2FA sees which members still lack it, paginated.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Phone clock 90 s off | Outside the ±1 step window: `401 MFA_INVALID`; the UI suggests automatic time. The window is never widened past 1 to "fix" it |
| Code typed as `١٢٣ ٤٥٦` on an Arabic keyboard | Normalised to `123456` and checked normally |
| A code seen over the shoulder replayed within its 30 s | `LastUsedStep` already equals that step: conditional update matches nothing, `401 MFA_INVALID` |
| Valid code from step N accepted, then a still-valid code from step N−1 | Rejected: the step must be strictly greater than `LastUsedStep` |
| User scans the QR and never confirms | Stays `Pending`, sign-in is unchanged, the pending row expires after 15 minutes |
| Attacker with a stolen password fires 1,000 codes | 5 per challenge, then the challenge is dead; the per-user counter locks progressively (`429 AUTH_LOCKED`); the user is emailed |
| `ChallengeToken` reused after a successful sign-in | `UsedAt` is set: `401 MFA_INVALID` |
| Tenant A admin resets 2FA for a user id from tenant B | `404 USER_NOT_FOUND`; nothing changes, no audit row for B |
| Old rows: secrets stored in clear by an earlier version | A batched job encrypts them (1,000 rows per transaction, by `UserId`); the plain column is dropped after a verified run |
| Data at 100×: 50,000 two-factor sign-ins an hour | One primary-key read of `UserMfa` and one conditional update per attempt; `MfaChallenges` has a unique `TokenHash` index and a daily batched delete of expired rows |
| Twice / parallel: the same valid code submitted twice by a double click | The conditional update lets one through and issues the session; the other gets `401 MFA_INVALID` and the UI ignores it |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { Secret, TOTP } from "otpauth"

const ArabicDigits = /[٠-٩]/g
const NormaliseCode = (Raw: string) => Raw.replace(ArabicDigits, (D) => String(D.charCodeAt(0) - 0x0660)).replace(/[\s-]/g, "")
const MakeTotp = (Base32: string, Label: string) =>
  new TOTP({ issuer: GetSetting("App.Name"), label: Label, algorithm: "SHA1", digits: 6, period: 30, secret: Secret.fromBase32(Base32) })

export async function StartTotpSetup(User: TUser) {
  const Base32 = new Secret({ size: 20 }).base32
  const Fresh = { Status: "Pending", SecretEnc: await EncryptField(User.TenantId, "UserMfa.SecretEnc", User.Id, Base32), LastUsedStep: 0, PendingExpiresAt: sql`now() + interval '15 minutes'` }
  const [Row] = await db.insert(UserMfa).values({ UserId: User.Id, ...Fresh })
    .onConflictDoUpdate({ target: UserMfa.UserId, set: Fresh, setWhere: eq(UserMfa.Status, "Pending") })
    .returning({ UserId: UserMfa.UserId })
  if (!Row) throw new AppError("MFA_ALREADY_ACTIVE", 409)
  return { OtpAuthUri: MakeTotp(Base32, User.Email).toString(), Base32 }
}

export async function VerifyTotp(User: TUser, Raw: string, Purpose: "Activate" | "SignIn") {
  const Code = NormaliseCode(Raw)
  if (!/^\d{6}$/.test(Code)) return false
  const Mfa = await db.query.UserMfa.findFirst({ where: eq(UserMfa.UserId, User.Id) })
  if (!Mfa || (Purpose === "SignIn" && Mfa.Status !== "Active") || (Purpose === "Activate" && Mfa.Status !== "Pending")) return false
  const Base32 = await DecryptField(User.TenantId, "UserMfa.SecretEnc", User.Id, Mfa.SecretEnc)
  const Now = Date.now()
  const Delta = MakeTotp(Base32, User.Email).validate({ token: Code, timestamp: Now, window: 1 })
  if (Delta === null) return false
  const Step = Math.floor(Now / 30_000) + Delta
  const [Moved] = await db.update(UserMfa)
    .set({ LastUsedStep: Step, ...(Purpose === "Activate" ? { Status: "Active", ConfirmedAt: sql`now()` } : {}) })
    .where(and(eq(UserMfa.UserId, User.Id), lt(UserMfa.LastUsedStep, Step), eq(UserMfa.Status, Purpose === "Activate" ? "Pending" : "Active"),
      Purpose === "Activate" ? gt(UserMfa.PendingExpiresAt, sql`now()`) : undefined))
    .returning({ UserId: UserMfa.UserId })
  return Boolean(Moved)
}
```

The sign-in route first consumes one attempt on the challenge (`UPDATE "MfaChallenges" SET "Attempts" = "Attempts" + 1 WHERE "TokenHash" = $1 AND "UsedAt" IS NULL AND "ExpiresAt" > now() AND "Attempts" < 5 RETURNING "UserId"`), loads the user from that row, calls `VerifyTotp`, then sets `UsedAt` with `WHERE "UsedAt" IS NULL` (no row back → `401 MFA_INVALID`) and issues the session (`backend/auth/sessions.md`); every `false` becomes `401 MFA_INVALID`. Activation also creates the recovery codes in the same request. When users are global (one login across organisations), the secret is encrypted under the platform's data key instead of a tenant's. `LastUsedStep` is a `bigint` column.

Other stacks: Laravel Fortify and ASP.NET Identity ship TOTP with the same shape; add the replay guard when it is missing. Python: `pyotp` with `valid_window=1`.

## Verify

- [ ] `[M]` Sign-in with the right password and 2FA active returns no tokens and no `Set-Cookie` for the refresh token.
- [ ] `[M]` The same code submitted twice: the second is `401`; six wrong codes on one challenge: the sixth fails even when right.
- [ ] `[M]` `UserMfa.SecretEnc` holds ciphertext; no endpoint returns the secret after setup.
- [ ] `[S]` A recovery code works once; the user gets an email; the remaining count drops.
- [ ] `[S]` An admin without 2FA after the grace date can reach only the enrolment routes.
- [ ] `[A]` A user with a passkey is offered it before TOTP.

## Pitfalls

- **Issuing the session after the password and "asking" for the code in the UI** → the API is open with a password alone → challenge token, session only after the code.
- **No `LastUsedStep`** → a phished or shoulder-surfed code works for up to 90 s → strictly increasing step.
- **Activating 2FA at QR display** → users who never finished scanning are locked out → `Pending` until one valid code.
- **SHA-256 or 8 digits for "more security"** → Google Authenticator shows codes that never match → SHA-1, 6, 30.

## Related

`backend/auth/otp.md` · `backend/auth/sessions.md` · `backend/auth/account-recovery.md` · `security/brute-force-lockout.md` · `security/encryption-at-rest-key-rotation.md` · `security/security-events.md`
