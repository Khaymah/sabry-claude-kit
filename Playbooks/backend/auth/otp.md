# One-time codes (SMS, WhatsApp, email) and 2FA

- **Situation:** phone verification, sign-in by code, "send me a code on WhatsApp", two-factor authentication, authenticator apps, recovery codes.
- **Skip when:** a link works better (email verification and password reset use links: `backend/auth/password-reset.md`).
- **Decision:** 6-digit codes from a CSPRNG, stored hashed, valid 5 minutes, at most 5 attempts per code, resend cooldown, and hard rate limits per destination, per IP and per country because SMS costs money and attackers abuse it (SMS pumping). 2FA uses TOTP (authenticator apps) with hashed recovery codes; SMS is a fallback, not the default. The project's existing convention wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Phone or email verification only |
| Standard | Sign-in by code or optional 2FA in production |
| Advanced | Mandatory 2FA, high-value accounts, SMS spend at scale |

## Rules

### Minimum — always, never cut

- Code: 6 digits from `crypto.getRandomValues` (no `Math.random`), stored as HMAC-SHA256 with a server secret (6 digits are guessable offline, so a plain hash is not enough).
- One active code per `(TenantId, Destination, Purpose)` (drop `TenantId` only when users are global, not per tenant); a new code replaces the old. Without the tenant, one phone signing up at two tenants would replace or consume the other tenant's code.
- Expires in 5 minutes; 5 wrong attempts invalidate it.
- Verification is one conditional update (`… AND "Attempts" < 5 AND "ExpiresAt" > now() AND "UsedAt" IS NULL`), like password reset tokens.
- Resend cooldown 60 s; rate limit per destination (e.g. 5 per hour) and per IP.
- The same response whether the phone or email exists or not.

### Standard — adds

- SMS pumping defence: allow-list of countries the business serves, daily SMS budget with an alert, CAPTCHA (Turnstile) after the first resend.
- WhatsApp OTP through an approved template (authentication category), SMS as fallback; provider choice and keys in `SystemSettings`.
- TOTP 2FA: secret generated server-side, shown as QR once, stored encrypted (`Stacks/Database.md` §1 encryption), enabled only after the user enters a valid code; 30 s window ±1 step; the last used step stored to block replay.
- 10 recovery codes, shown once, stored hashed, each single use.
- Phone numbers normalised to E.164 (`libphonenumber-js`) before any lookup or limit.

### Advanced — adds

- 2FA mandatory for admins and staff; step-up 2FA for sensitive actions.
- Passkeys (WebAuthn) as the preferred second factor or passwordless sign-in.
- Per-provider delivery metrics (sent, delivered, verified) to detect a broken route or fraud.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Egyptian number typed as `010…`, `+2010…`, `002010…` | All normalise to `+2010…`; one rate-limit bucket |
| Code delivered after it expired (slow SMS) | Expired; resend allowed after the cooldown; the UI says the code expires in 5 minutes |
| User requests 3 codes, enters the first | Invalid: only the newest is active |
| Attacker tries 1,000 numbers from one IP | IP limit and country allow-list stop it; budget alert fires |
| User loses the authenticator phone | Recovery code, or support flow with identity checks, audit-logged |
| Same phone verifies at tenant A and tenant B within a minute | Two rows under `(TenantId, Destination, Purpose)`; each code works only at its own tenant, neither replaces the other |
| 100×: 50 code requests/s, 5M code rows a month | Unique `(TenantId, Destination, Purpose)` index keeps one row per destination and tenant; a daily job deletes expired rows; budget per day enforced; provider failover |
| Twice / parallel: the same code submitted twice at once, or 100 guesses fired in parallel | The single conditional update lets one succeed and the other is invalid; parallel guesses serialise on the row, so at most 5 are evaluated |

## Example — Standard, Bun + Drizzle

```ts
const HmacCode = async (Code: string, Destination: string) => {
  const Key = await crypto.subtle.importKey("raw", new TextEncoder().encode(GetSetting("Auth.OtpSecret")), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const Sig = await crypto.subtle.sign("HMAC", Key, new TextEncoder().encode(`${Destination}:${Code}`))
  return Buffer.from(Sig).toString("hex")
}

export const NewOtpCode = () => String(randomInt(0, 1_000_000)).padStart(6, "0")

export async function VerifyOtp(TenantId: string, Destination: string, Purpose: string, Code: string) {
  if (!/^\d{6}$/.test(Code)) return false
  const Candidate = await HmacCode(Code, Destination)
  const [Row] = await db.update(OtpCodes)
    .set({ Attempts: sql`${OtpCodes.Attempts} + 1`, UsedAt: sql`CASE WHEN ${OtpCodes.CodeHash} = ${Candidate} THEN now() END` })
    .where(and(eq(OtpCodes.TenantId, TenantId), eq(OtpCodes.Destination, Destination), eq(OtpCodes.Purpose, Purpose),
      isNull(OtpCodes.UsedAt), gt(OtpCodes.ExpiresAt, sql`now()`), lt(OtpCodes.Attempts, 5)))
    .returning({ UsedAt: OtpCodes.UsedAt })
  return Boolean(Row?.UsedAt)
}
```

`randomInt` (`node:crypto`) is a CSPRNG without modulo bias. One `UPDATE` counts the attempt and consumes the code together: the row lock makes parallel guesses queue and re-check `Attempts < 5`, so 100 parallel guesses get at most 5 evaluations. `Destination` is the E.164 phone or the lowercased email; a unique index on `(TenantId, Destination, Purpose)` keeps one code row per tenant, replaced with an upsert on resend (which resets `Attempts`).

## Verify

- [ ] `[M]` Codes are stored as HMACs, not digits.
- [ ] `[M]` Sixth attempt fails even with the right code.
- [ ] `[M]` Resend within 60 s is refused.
- [ ] `[S]` A number outside the allowed countries gets no SMS and a generic answer.
- [ ] `[S]` TOTP code reused within the same step is rejected.
- [ ] `[A]` Admin sign-in requires 2FA.

## Pitfalls

- **`Math.random()` codes** → predictable → CSPRNG.
- **Unlimited sends** → SMS bill of thousands overnight → per-destination, IP, country and daily budgets.
- **Plain SHA-256 of a 6-digit code** → brute-forced offline in milliseconds → HMAC with a secret.

## Related

`backend/auth/sessions.md` · `backend/auth/password-reset.md` · `backend/reliability/rate-limit.md`
