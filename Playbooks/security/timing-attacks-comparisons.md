# Secret comparisons and timing leaks

- **Situation:** comparing a token, signature, API key, OTP or CSRF token; `===` on a secret; "user enumeration" through response time or different messages; sign-up says "email already registered"; forgot-password reveals which emails exist; a pentest finding about timing or enumeration.
- **Skip when:** the code compares no secrets and no endpoint answers differently for existing and missing accounts (rare). Password hashing itself: `security/password-storage-hashing.md`; webhook signatures: `security/incoming-webhook-verification.md`.
- **Decision:** a secret presented by a client is either hashed and looked up by its hash through a unique index, or compared with `timingSafeEqual` on equal-length digests; endpoints that touch accounts give the same status, body and roughly the same time whether the account exists or not, with slow work moved to a job. The project's existing convention wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any app with tokens or sign-in: no `===` on secrets, hash lookups, identical answers for unknown accounts |
| Standard | Production: equal-time paths for sign-in, reset and sign-up, background sending, tests that measure both paths |
| Advanced | Public API or high-value targets: response padding on sensitive endpoints, enumeration monitoring |

## Rules

### Minimum — always, never cut

- Never `===`, `==`, `startsWith`, `includes` or a database `WHERE "Token" = $1` on a plaintext secret. Store `SHA-256(token)` and look up by the hash (`WHERE "TokenHash" = $1`) on a unique index; the attacker cannot steer the hash, so the index comparison leaks nothing useful.
- HMAC and signature checks: decode both to bytes, compare lengths (public information), then `timingSafeEqual`. Never call `timingSafeEqual` on unequal lengths (it throws `RangeError` → `500`, itself an oracle).
- Empty expected value is a configuration error: a missing secret fails at boot (`security/secrets.md`); a comparison of two empty buffers must never return "valid".
- For variable-length secrets compared directly (a static shared key), compare `HMAC(K, A)` with `HMAC(K, B)`, so lengths are equal and nothing about the secret's length leaks.
- Sign-in with an unknown identifier runs a dummy password verify with the same parameters and returns the same `401 AUTH_INVALID` body.
- Forgot-password, magic-link and resend-verification answer the same status and body for every well-formed address (`200` per `backend/auth/password-reset.md`, or the project's own); the email is sent from a job.
- Lookups include the tenant: a token for tenant A presented on tenant B's route finds nothing and gets the same `401` as an invalid token.
- Inputs are bounded at the edge (token length, character set) → `400` for malformed, so garbage never reaches a hash or a query.

### Standard — adds

- Sign-up for an existing email answers like a new one ("check your inbox") and sends the existing user a "someone tried to sign up with your email" message from a job, when the owner accepts that flow; otherwise the "already registered" message is behind a rate limit and CAPTCHA.
- API keys: a short public prefix selects the row (indexed), the secret part is verified by hash comparison (`backend/auth/api-keys.md`).
- OTP codes are compared by HMAC digest with `timingSafeEqual`, with attempt limits (`backend/auth/otp.md`).
- A test measures median response time of the existing and missing paths for sign-in and reset over 50 calls each; the difference stays under 10%.

### Advanced — adds

- Sensitive endpoints pad responses to a minimum duration (e.g. 300 ms) so remaining differences disappear in the floor.
- Bursts of reset or sign-up requests across many addresses from one source raise a security event (`security/security-events.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Signature header shorter or longer than the expected digest | `401`, no exception: length checked before `timingSafeEqual` |
| Expected secret missing from config (empty string) | The app refused to boot; at runtime an empty expected value is treated as invalid, never as a match |
| Hex signature in uppercase | Decoded to bytes first, then compared; case does not matter |
| Password reset for `unknown@x.com` vs `known@x.com` | Same `200`, same body, same median time (email sent by a job in both cases, the unknown one sends nothing) |
| Sign-in for unknown vs known email with wrong password | Same `401 AUTH_INVALID` and times within a few ms thanks to the dummy verify |
| Attacker guesses an API key byte by byte measuring response time | Lookup is by hash of the whole key; time does not depend on how many bytes match |
| Cross-tenant: a valid invite token of tenant A used on tenant B's accept route | Lookup by `(TenantId, TokenHash)` finds nothing → same `401` as an invalid token |
| Token of 10 KB in a query string | `400` at the edge (max length per token type); never hashed |
| Data at 100×: 2,000 token verifications per second | SHA-256 plus one unique-index lookup each: microseconds of CPU and one indexed read; no full scan, no per-request key derivation |
| Twice / parallel: the same one-time token redeemed by two requests at once | Conditional `UPDATE … SET "UsedAt" = now() WHERE "TokenHash" = $1 AND "UsedAt" IS NULL RETURNING`: one wins, the other gets `401` |
| Old rows: tokens stored in plaintext by an earlier version | A migration hashes them into `TokenHash` and drops the plaintext column; until then, lookups use the hash column only |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Sha256 = (Value: string) => createHash("sha256").update(Value).digest("hex")

export function SafeEqualBytes(A: Buffer, B: Buffer) {
  return A.length > 0 && A.length === B.length && timingSafeEqual(A, B)
}

export function SafeEqualStrings(Key: Buffer, A: string, B: string) {
  const Ha = createHmac("sha256", Key).update(A).digest()
  const Hb = createHmac("sha256", Key).update(B).digest()
  return B.length > 0 && timingSafeEqual(Ha, Hb)
}

const TokenParam = z.string().regex(/^[A-Za-z0-9_-]{43}$/)

export async function RedeemInvite(TenantId: string, RawToken: string) {
  const Token = TokenParam.safeParse(RawToken)
  if (!Token.success) throw new AppError("VALIDATION_FAILED", 400)
  const [Row] = await db.update(Invites)
    .set({ UsedAt: new Date() })
    .where(and(eq(Invites.TenantId, TenantId), eq(Invites.TokenHash, Sha256(Token.data)), isNull(Invites.UsedAt), gt(Invites.ExpiresAt, sql`now()`)))
    .returning({ Id: Invites.Id, Email: Invites.Email, Role: Invites.Role })
  if (!Row) throw new AppError("AUTH_INVALID", 401)
  return Row
}

AuthRoutes.post("/password/forgot", zValidator("json", z.object({ Email: z.email().max(254) })), async (C) => {
  const { Email } = C.req.valid("json")
  await Boss.send("Auth.SendResetIfExists", { TenantId: C.get("TenantId"), Email: NormalizeEmail(Email) })
  return C.json({ Success: true, Message: "auth.reset_sent_if_exists" })
})
```

The 43-character pattern matches 32 random bytes in base64url; use the project's token format. `Auth.SendResetIfExists` does the lookup and sends nothing when there is no account, so the HTTP path costs the same either way. `SafeEqualStrings` is for static shared secrets compared directly; tokens use the hash lookup.

Other stacks: Node and Bun share `crypto.timingSafeEqual`; Python `hmac.compare_digest`; PHP `hash_equals`; Go `subtle.ConstantTimeCompare`. Laravel's password broker already answers the same for unknown emails when `PASSWORD_RESET_THROTTLE` and generic messages are configured.

## Verify

- [ ] `[M]` `grep -rnE "(token|signature|secret|apiKey|otp)\w*\s*===" -i src/` finds no comparison of secrets.
- [ ] `[M]` A signature of the wrong length returns 401, not 500.
- [ ] `[M]` Forgot-password for a known and an unknown email returns identical status and body.
- [ ] `[S]` 50 sign-ins with unknown emails and 50 with wrong passwords: medians within 10%.
- [ ] `[S]` Two parallel redemptions of one invite: one 200, one 401.
- [ ] `[A]` Responses of the padded endpoints never complete under the floor duration.

## Pitfalls

- **`if (Header === Config.WebhookSecret)`** → byte-by-byte timing leak → HMAC both and `timingSafeEqual`.
- **`timingSafeEqual(Buffer.from(A), Buffer.from(B))` without a length check** → throws on mismatch → check lengths first.
- **Sending the reset email inside the request only when the account exists** → timing reveals accounts → job for both cases.
- **Plaintext tokens in the database** → a read-only leak is a full takeover → store hashes.

## Related

`security/password-storage-hashing.md` · `backend/auth/api-keys.md` · `backend/auth/password-reset.md` · `backend/auth/otp.md` · `security/incoming-webhook-verification.md`
