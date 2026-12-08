# Account lockout and credential stuffing

- **Situation:** "lock the account after 5 wrong passwords", someone is guessing a user's password, credential stuffing with leaked email and password lists, a botnet trying one password on many accounts, attackers locking real users out, CAPTCHA after failures, unlocking an account from support.
- **Skip when:** there are no passwords or PINs. Per-IP and per-route counters, `429` headers and Nginx limits: `backend/reliability/rate-limit.md`; OTP attempt limits: `backend/auth/otp.md`.
- **Decision:** failures are counted per normalised identifier (email or phone as typed, whether or not the account exists) with progressive temporary locks capped at one hour, never a permanent lock; the attempt is reserved atomically before the password is checked, and a locked identifier gets the same `429` whether the password is right, wrong, or the account does not exist. The project's existing convention wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any password sign-in: per-identifier counter, progressive temporary lock, same answer for unknown accounts |
| Standard | Production: user notification, CAPTCHA after failures, stuffing detection, audited support unlock |
| Advanced | High-value accounts or a public target: device cookies, breached-credential checks at sign-in, ASN-level signals |

## Rules

### Minimum — always, never cut

- The counter key is the normalised identifier (`trim`, lowercase email; E.164 phone, `domains/egypt/phone-numbers.md`), plus `TenantId` when users are per tenant; never the user id, so unknown accounts behave exactly like real ones.
- Reserve the attempt before verifying: one atomic statement increments the failure count only when the identifier is not locked; no row back → `429 AUTH_LOCKED` with `Retry-After`, and the password is not checked.
- The attempt that brings the count to 5 sets the lock in the same statement: `min(60, 2^(Failures − 5))` minutes; never a permanent lock that an attacker can trigger on purpose. A day without attempts resets the count.
- A successful sign-in (after 2FA when enabled) deletes the counter; a password reset through the emailed link clears the lock.
- The rate limiter runs before the lockout check and before hashing, so a flood of attempts never reaches argon2 (`security/password-storage-hashing.md`).
- Messages never reveal state beyond the lock: wrong password and unknown account are both `401 AUTH_INVALID`.
- 2FA and PIN steps have their own counter on the same rules; passing the password does not reset the 2FA counter.

### Standard — adds

- On the first lock, the account owner (if the account exists) gets an email or push: "several failed sign-ins; if this wasn't you, change your password", at most once per 24 h.
- CAPTCHA (Turnstile, hCaptcha) is required for an identifier after 3 failures, and for every sign-in from an IP or network whose failure ratio is high; the token is verified server-side before the attempt is reserved.
- Credential stuffing signal: the global failure ratio over 5 minutes, and per IP the number of distinct identifiers tried; above thresholds → CAPTCHA for everyone plus an alert (`security/security-events.md`).
- Support unlock is an admin action with a reason and an audit row (`domains/saas/admin-console.md`).
- Counter rows expire: a daily job deletes rows untouched for 24 h.

### Advanced — adds

- Device cookie (signed, per user) issued after a successful sign-in: a locked identifier still lets a known device try, so an attacker cannot lock out the real user's own browser.
- Successful sign-in with a password found in a breach list forces a reset.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 5 wrong passwords, then the correct one within the lock | `429 AUTH_LOCKED` with `Retry-After`; the correct password is not checked and not revealed |
| Unknown email, 6 attempts | Same counters, same `401` then `429` as a real account; nothing reveals that it does not exist |
| `Ahmed@Gmail.com ` and `ahmed@gmail.com` | One counter after normalisation |
| Attacker locks the CEO's account on purpose, every hour, for weeks | Locks cap at 60 minutes and the exponent at 6, so the count never overflows into a `500`; the owner is notified once a day; the device cookie (Advanced) or a reset link still gets them in |
| Twice / parallel: 50 wrong guesses sent at the same instant | Each attempt reserves a count atomically before verifying; at most 5 reach the password check before the lock, never 50 |
| One IP tries 500 different emails, one password each | Per-IP limit (`429 RATE_LIMITED`) plus the distinct-identifier signal → CAPTCHA and an alert |
| Data at 100×: a botnet at 5,000 attempts per second from 20,000 IPs | Global failure ratio triggers CAPTCHA for all; rate limits and CAPTCHA reject before hashing; counter upserts hit the primary key only |
| Correct password, 2FA code wrong 5 times | The 2FA counter locks; the password counter is not reset until 2FA passes |
| Cross-tenant: tenant A's admin calls unlock with a user id from tenant B | `404`; the unlock filters by the admin's tenant |
| Old rows: accounts permanently locked by the previous `IsLocked` flag | Migration converts them to `LockedUntil = now()` after the owner reviews the list; nobody stays locked forever by accident |
| Identifier longer than 254 characters | `400` at the edge; no counter row created |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const SignInThrottle = pgTable("SignInThrottle", {
  Key: text("Key").primaryKey(),
  Failures: integer("Failures").notNull().default(0),
  LockedUntil: timestamp("LockedUntil", { withTimezone: true }),
  UpdatedAt: timestamp("UpdatedAt", { withTimezone: true }).notNull().defaultNow(),
})

async function ReserveAttempt(Key: string) {
  const Rows = await db.execute<{ Failures: number }>(sql`
    INSERT INTO "SignInThrottle" ("Key", "Failures") VALUES (${Key}, 1)
    ON CONFLICT ("Key") DO UPDATE SET
      "Failures" = "SignInThrottle"."Failures" + 1,
      "LockedUntil" = CASE WHEN "SignInThrottle"."Failures" + 1 >= 5
        THEN now() + make_interval(mins => LEAST(60, power(2, LEAST("SignInThrottle"."Failures" - 4, 6))::int)) END,
      "UpdatedAt" = now()
    WHERE "SignInThrottle"."LockedUntil" IS NULL OR "SignInThrottle"."LockedUntil" < now()
    RETURNING "Failures"`)
  if (Rows.length === 0) throw new AppError("AUTH_LOCKED", 429)
  return Rows[0].Failures
}

export async function SignInWithThrottle(TenantId: string, Email: string, Password: string) {
  const Key = `${TenantId}:${NormalizeEmail(Email)}`
  const Failures = await ReserveAttempt(Key)
  try {
    const UserId = await VerifyPassword(TenantId, Email, Password)
    await db.delete(SignInThrottle).where(eq(SignInThrottle.Key, Key))
    return UserId
  } catch (E) {
    if (E instanceof AppError && E.Code === "AUTH_INVALID" && Failures === 5) await Boss.send("Auth.NotifyLock", { TenantId, Key })
    throw E
  }
}
```

Every attempt counts as a failure until it succeeds, and the attempt that reaches 5 sets the lock in the same statement, so parallel guesses find the lock before they reach the password check. The 5th attempt still verifies: right → the row is deleted and the lock goes with it; wrong → locked 1 minute. After a lock expires one more attempt is allowed and re-locks for double the time (2, 4, 8 … 60 minutes); the exponent is capped at 6, so a count past 35 never overflows `int` and turns every sign-in for that identifier into a `500`. The daily cleanup job deletes rows untouched for 24 h, which resets the count. The route sets `Retry-After` from `LockedUntil` for `AUTH_LOCKED`. `NotifyLock` sends nothing when no account matches the key.

Other stacks: with Redis already in place (`backend/reliability/rate-limit.md`), the same reserve is a Lua script doing `GET` lock, `INCR`, `EXPIRE`; Laravel `RateLimiter::attempt` keyed by email plus the same progressive rule.

## Verify

- [ ] `[M]` 6 wrong passwords then the right one: the 6th and 7th return 429; after the lock expires the right one works.
- [ ] `[M]` An unknown email gets the same sequence of status codes and bodies as a real one.
- [ ] `[M]` 50 parallel wrong attempts: at most 5 password verifications run (count calls in a test).
- [ ] `[S]` The first lock sends one notification; further locks the same day send none.
- [ ] `[S]` A support unlock writes an audit row with the reason.
- [ ] `[A]` A browser with a valid device cookie can still try while the identifier is locked.

## Pitfalls

- **Counter keyed by user id** → unknown emails behave differently → key by identifier.
- **Check count, verify, then increment** → parallel guesses all pass → reserve first, atomically.
- **Permanent lock** → anyone can disable any account → capped temporary locks.
- **Lockout without a rate limit in front** → every attempt still costs a full hash → limit first.

## Related

`backend/reliability/rate-limit.md` · `backend/auth/sessions.md` · `backend/auth/otp.md` · `security/password-storage-hashing.md` · `security/security-events.md`
