# Password storage and hashing

- **Situation:** storing passwords, choosing argon2id or bcrypt, `Bun.password`, importing users from an old system (MD5, SHA1, Laravel or WordPress hashes), raising hash cost, sign-in is slow or eats memory under load, "are our passwords stored safely".
- **Skip when:** the app has no passwords (only OAuth, OTP or magic links). Sign-in flow, sessions and lockout: `backend/auth/sessions.md`, `security/brute-force-lockout.md`.
- **Decision:** passwords are hashed with argon2id through `Bun.password.hash` with explicit parameters stored in the PHC string, verified with `Bun.password.verify`, and rehashed on the next successful sign-in whenever the stored algorithm or parameters are older than the current ones; legacy hashes are wrapped at import, never kept bare. The project's existing convention wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any password: argon2id, explicit parameters, no plaintext anywhere |
| Standard | Production: rehash on sign-in, legacy import wrapping, hashing concurrency cap, breached-password check |
| Advanced | High-value accounts or regulated data: a pepper from the secret store, parameter review yearly |

## Rules

### Minimum — always, never cut

- `Bun.password.hash(Password, { algorithm: "argon2id", memoryCost: 19456, timeCost: 2 })` (the OWASP Password Storage Cheat Sheet minimum: 19 MiB, 2 passes; Bun's `memoryCost` is in KiB) unless the project already uses stronger parameters; never `hashSync` on a request path.
- Store the full PHC string (`$argon2id$v=19$m=19456,t=2,p=1$…`) in `PasswordHash text NOT NULL`; it carries the algorithm and parameters, so no separate column is needed.
- Length bounds at the edge: minimum 10 characters, maximum 256; over the maximum is `400` before any hashing (a 1 MB password is a CPU attack).
- Normalise with `Password.normalize("NFKC")` before hash and verify; never trim, lowercase or strip characters. If existing hashes were made without normalising, verify the raw string when the normalised one fails and differs from it, then rehash, so nobody is locked out by the change; an unknown account does the same second verify against the dummy hash, so timing stays equal.
- Unknown account: verify against a fixed dummy hash with the same parameters, so the response time does not reveal which emails exist; same `401 AUTH_INVALID` body.
- The password never appears in logs, errors, audit rows, analytics or validation messages; request logging redacts `Password`, `CurrentPassword`, `NewPassword`.
- bcrypt only for existing hashes: it truncates input at 72 bytes (an Arabic password reaches that at about 36 characters), so new hashes are argon2id.

### Standard — adds

- After a successful verify, if the stored string's algorithm, `m` or `t` differ from current, rehash and save with a conditional `UPDATE … WHERE "PasswordHash" = <old>`.
- Imported legacy hashes (`md5`, `sha1`, unsalted `sha256`) are wrapped at import: `argon2id(legacy_hash)`, stored with a `PasswordScheme` marker; on the next sign-in the plain password is rehashed and the marker cleared.
- Imported bcrypt hashes (`$2y$`, `$2b$`) are verified as bcrypt and upgraded on sign-in; if the library rejects `$2y$`, rewrite the prefix to `$2b$` (same algorithm). `Bun.password.verify` pre-hashes bcrypt input over 72 bytes with SHA-512, so it can reject an imported hash for a long password that PHP truncated: test one, and if it fails verify imported bcrypt with `bcryptjs` (truncates like the source).
- At most N hashes run at once (default: CPU cores, a starting point to tune with a load test, since each argon2id hash holds its `memoryCost` while it runs); beyond that, requests wait in a bounded queue (default 100), then `503 OVERLOADED` with `Retry-After` (`quality/reliability/backpressure.md`).
- New passwords are checked against breached lists (k-anonymity range API, 2 s timeout, fail open with a log); never sent whole.
- Password change requires the current password and revokes other sessions (`backend/auth/sessions.md`).

### Advanced — adds

- Pepper: `HMAC-SHA256(Pepper, Password)` before argon2id, the pepper in the secret store with a `PepperId` beside the hash for rotation.
- Parameters reviewed yearly against hardware: target 200–500 ms per hash on the production server at the expected concurrency.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Unknown email vs known email with a wrong password | Same `401 AUTH_INVALID`, same body, response times within a few ms (dummy verify) |
| Password of 10,000 characters | `400 VALIDATION_FAILED` at the edge; no hash computed |
| `" secret pass "` with spaces at both ends | Kept as typed; spaces are part of the password |
| `"كلمة"` typed on two keyboards that produce different Unicode compositions | NFKC makes them equal; both verify |
| Arabic password of 50 characters (about 100 bytes) checked against an imported bcrypt hash | Verified with a truncating bcrypt (`bcryptjs`), since `Bun.password.verify` pre-hashes input over 72 bytes and would reject it; rehashed to argon2id on success |
| Imported unsalted MD5 rows | Wrapped as `argon2id(md5)` at import, never left as bare MD5 for even one day |
| Parameters raised from `m=19456` to `m=47104` | Old rows still verify; each is rehashed on its next sign-in |
| Twice / parallel: two sign-ins of the same user both trigger a rehash | Conditional update on the old hash: one writes, the other matches no row and does nothing |
| Data at 100×: 300 sign-ins per second at launch | Hash concurrency capped at the core count, rate limits in front (`backend/reliability/rate-limit.md`); memory stays at cap × 19 MiB, never 300 × 19 MiB |
| Attacker sends a correct password for a user of another tenant (users per tenant) | Lookup by `(TenantId, Email)`; the other tenant's row is never loaded → same `401` |
| Validation error on the sign-up form | The message names the rule ("at least 10 characters"), never echoes the value |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Params = { algorithm: "argon2id", memoryCost: 19456, timeCost: 2 } as const
const DummyHash = await Bun.password.hash("dummy-password-not-used", Params)

let Free = availableParallelism()
const Waiting: (() => void)[] = []

async function WithHashSlot<T>(Fn: () => Promise<T>): Promise<T> {
  if (Free > 0) Free--
  else if (Waiting.length >= 100) throw new AppError("OVERLOADED", 503)
  else await new Promise<void>((Resolve) => Waiting.push(Resolve))
  try {
    return await Fn()
  } finally {
    const Next = Waiting.shift()
    if (Next) Next()
    else Free++
  }
}

export const HashPassword = (Plain: string) => WithHashSlot(() => Bun.password.hash(Plain.normalize("NFKC"), Params))

const NeedsRehash = (Stored: string) =>
  !Stored.startsWith(`$argon2id$v=19$m=${Params.memoryCost},t=${Params.timeCost},`)

export async function VerifyPassword(TenantId: string, Email: string, Plain: string) {
  const [User] = await db.select({ Id: Users.Id, PasswordHash: Users.PasswordHash }).from(Users)
    .where(and(eq(Users.TenantId, TenantId), eq(Users.EmailNormalized, NormalizeEmail(Email)), eq(Users.IsDeleted, false)))
  const Ok = await WithHashSlot(() => Bun.password.verify(Plain.normalize("NFKC"), User?.PasswordHash ?? DummyHash))
  if (!User || !Ok) throw new AppError("AUTH_INVALID", 401)
  if (NeedsRehash(User.PasswordHash)) {
    const Fresh = await HashPassword(Plain)
    await db.update(Users).set({ PasswordHash: Fresh })
      .where(and(eq(Users.Id, User.Id), eq(Users.TenantId, TenantId), eq(Users.PasswordHash, User.PasswordHash)))
  }
  return User.Id
}
```

A finished hash hands its slot straight to the next waiter, so the count never drifts; the queue is bounded, and the error handler sends `OVERLOADED` as `503` with `Retry-After: 2`. Legacy wrapped rows add a `PasswordScheme` branch before `Bun.password.verify`.

Other stacks: Node uses the `argon2` package (`argon2.hash(P, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2 })`) and `argon2.needsRehash`; Laravel `Hash::make` with the `argon2id` driver and `Hash::needsRehash`.

## Verify

- [ ] `[M]` `SELECT "PasswordHash" FROM "Users" LIMIT 5` shows only `$argon2id$` (or wrapped legacy) strings.
- [ ] `[M]` Timing: 50 sign-ins with unknown emails and 50 with wrong passwords have medians within 10%.
- [ ] `[M]` Sign-in with a 300-character password returns 400 in under 10 ms.
- [ ] `[M]` `grep -ri password` over a day of logs finds only field names, never values.
- [ ] `[S]` After raising `memoryCost`, a user's hash changes on their next sign-in and stays the same on a failed one.
- [ ] `[S]` 200 parallel sign-ins keep process memory under the cap and some get 503 with `Retry-After`.
- [ ] `[A]` Rotating the pepper leaves old users able to sign in.

## Pitfalls

- **`Bun.password.hash(P)` with defaults and no record of them** → silent parameter drift between versions → explicit parameters.
- **Early return when the email is unknown** → timing reveals accounts → dummy verify.
- **Rehash written unconditionally** → a parallel password change is overwritten → conditional update on the old hash.
- **Raising cost without a concurrency cap** → sign-in storms exhaust memory → slots plus rate limit.

## Related

`backend/auth/sessions.md` · `backend/auth/password-reset.md` · `security/brute-force-lockout.md` · `security/timing-attacks-comparisons.md` · `quality/performance/event-loop-cpu.md`
