# Biometric login

- **Situation:** "login with fingerprint or Face ID", quick unlock in a banking or wallet app, confirm a transfer with biometrics, "remember me" on mobile, revoking a lost phone, what happens when a new fingerprint is added.
- **Skip when:** biometrics only unlock the app's screen on top of an existing session (app lock) and never sign in or approve actions; then a local check is enough. Passkeys already in use for sign-in: keep them.
- **Decision:** biometrics unlock a device-bound private key, never a stored password: at enrolment the app creates a key pair in the Secure Enclave / Android Keystore that requires biometric presence and is invalidated when biometrics change, the server stores the public key per device, and login (or step-up) signs a single-use server challenge. Fallback is the normal login (password, OTP), never a local PIN that skips the server.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Quick re-login: refresh token in Keychain / Keystore with biometric access control, rotated by the server |
| Standard | Real accounts, payments or personal data: device key + signed challenge, device list, revocation |
| Advanced | Wallets and fintech: step-up signing bound to the action, App Attest / Play Integrity |

## Rules

### Minimum — always, never cut

- Never store the password on the device, and never "biometric OK → send the saved password".
- The stored secret is protected by the OS with biometry bound to the current enrolment (`.biometryCurrentSet` on iOS, `setInvalidatedByBiometricEnrollment(true)` on Android); a new fingerprint or face invalidates it and forces a normal login.
- Enrolling biometrics requires a full login (password, plus OTP when enabled) within the last 5 minutes.
- Every biometric login produces a normal server session (`backend/auth/sessions.md`) with `AuthMethod = "Biometric"` recorded; refresh tokens rotate as usual.
- Password change, account lock, "sign out everywhere" and admin deactivation revoke every device credential of that user in the same transaction.
- Biometric endpoints are rate limited per credential and per IP (`backend/reliability/rate-limit.md`); all failures return the same `401`.
- Inputs are bounded at the edge: `CredentialId` a UUID, `Nonce` exactly the 43-character base64url the server issued, `Signature` base64 of at most 200 bytes (a P-256 DER signature is ≤ 72), `PublicKey` at enrolment at most 200 bytes and parsed as P-256 before it is stored.
- The biometric option is hidden when the device has no enrolled biometrics; no weaker local PIN replaces it.

### Standard — adds

- `DeviceCredentials (Id, TenantId, UserId, DeviceName, PublicKey, CreatedAt, LastUsedAt, RevokedAt)`; one active credential per user and device.
- Login: `POST /auth/biometric/challenge` returns a random nonce stored server-side with purpose and a 2-minute expiry; `POST /auth/biometric/verify` consumes it atomically (`DELETE … RETURNING`) and verifies the signature over `Purpose:CredentialId:Nonce` with the stored key.
- The public key is stored as SPKI DER: Android's `getEncoded()` already is; iOS `SecKeyCopyExternalRepresentation` returns the raw 65-byte point, which the app or server wraps in the P-256 SPKI header (or sends as JWK) before `createPublicKey`.
- Mobile keystores produce DER-encoded ECDSA P-256 signatures: verify with `node:crypto` (DER by default), or convert to raw `r||s` before WebCrypto.
- Users see their devices (name, last used) and can revoke one; revocation is effective on the next challenge.
- Every enrolment, use and revocation writes an audit row (`backend/data/audit-log.md`); the nonce, signature and public key never go into logs.
- `BiometricChallenges` has primary key `(CredentialId, Nonce)` and an index on `ExpiresAt`; a job deletes expired rows in batches, and at most 5 unexpired challenges per credential exist (older ones are deleted on insert), so the unauthenticated challenge endpoint cannot grow the table without bound.
- On iOS, Keychain items survive uninstall: on the first launch after install, the app deletes leftover keys; orphaned server credentials unused for 90 days are revoked by a job.

### Advanced — adds

- Step-up: sensitive actions (transfer, change phone, view card) sign a challenge that includes the action and its parameters (`Transfer:<Amount>:<RecipientId>:<Nonce>`); the server verifies them against the request.
- App Attest (iOS) and Play Integrity (Android) on enrolment to tie the key to a genuine app.
- Passkeys (WebAuthn) when the product can adopt them, replacing the custom challenge flow.

## Edge cases

| Case | Expected behaviour |
|---|---|
| New fingerprint added on the phone | The key is invalidated by the OS; biometric login fails locally; normal login, then a re-enrol prompt |
| Password changed on the web | All device credentials revoked; next biometric login `401`; normal login |
| Phone stolen, user revokes it from the web | Next challenge or verify for that credential `401` |
| Same nonce and signature replayed | `401`: the challenge row was deleted on first use |
| Signature sent after 3 minutes | `401`: challenge expired |
| Two accounts used on one phone | One credential per account and device; the app asks which account; no cross-use |
| OS biometric lockout after failed attempts | Normal login screen; no app-specific fallback |
| Account deactivated by an admin | `401` even with a valid signature |
| Step-up for a 5,000 EGP transfer, amount changed to 50,000 after signing | `401`: the signed amount doesn't match the request |
| Old rows: users with long-lived "remember me" tokens from before biometrics | Tokens keep their expiry; biometric enrolment offered after the next full login |
| Data at 100×: 50 biometric logins/s, many devices per user over years | Verify is one `DELETE` by primary key, one select by credential primary key and one update; index `(UserId, RevokedAt)` for the device list; expired challenges purged so the table stays near 50 × 120 s ≈ 6,000 rows; cleanup job revokes credentials unused for 90 days |
| Attacker: floods `/challenge` with random credential ids | Rate limit per IP; per-credential cap of 5 live challenges; rows expire in 2 minutes and are purged |
| Twice / parallel: two verify requests with the same challenge | `DELETE … RETURNING` lets exactly one succeed; the other gets `401` |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { createPublicKey, randomBytes, verify } from "node:crypto"

App.post("/auth/biometric/challenge", RateLimit("BiometricChallenge"), async (C) => {
  const Body = BiometricChallengeSchema.parse(await C.req.json())
  const Nonce = randomBytes(32).toString("base64url")
  const Now = C.get("Now")
  await db.transaction(async (Tx) => {
    await Tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${Body.CredentialId}))`)
    await Tx.insert(BiometricChallenges).values({ CredentialId: Body.CredentialId, Nonce, Purpose: "Login", ExpiresAt: new Date(Now.getTime() + 120_000) })
    await Tx.execute(sql`DELETE FROM "BiometricChallenges" WHERE "CredentialId" = ${Body.CredentialId} AND "Nonce" NOT IN (
      SELECT "Nonce" FROM "BiometricChallenges" WHERE "CredentialId" = ${Body.CredentialId} AND "ExpiresAt" > ${Now.toISOString()}::timestamptz ORDER BY "ExpiresAt" DESC LIMIT 5)`)
  })
  return C.json({ Data: { Nonce } })
})

App.post("/auth/biometric/verify", RateLimit("BiometricVerify"), async (C) => {
  const Body = BiometricVerifySchema.parse(await C.req.json())
  const [Challenge] = await db.delete(BiometricChallenges)
    .where(and(eq(BiometricChallenges.CredentialId, Body.CredentialId), eq(BiometricChallenges.Nonce, Body.Nonce), gt(BiometricChallenges.ExpiresAt, C.get("Now"))))
    .returning()
  const [Row] = Challenge ? await db.select({ Credential: DeviceCredentials, User: Users }).from(DeviceCredentials)
    .innerJoin(Users, and(eq(Users.Id, DeviceCredentials.UserId), eq(Users.TenantId, DeviceCredentials.TenantId)))
    .where(and(eq(DeviceCredentials.Id, Body.CredentialId), isNull(DeviceCredentials.RevokedAt), eq(Users.IsActive, true), NotDeleted(Users))) : []
  const Key = Row && createPublicKey({ key: Buffer.from(Row.Credential.PublicKey, "base64"), format: "der", type: "spki" })
  const Signed = Buffer.from(`${Challenge?.Purpose}:${Body.CredentialId}:${Body.Nonce}`)
  if (!Row || !Key || !verify("sha256", Signed, Key, Buffer.from(Body.Signature, "base64"))) throw new AppError("BIOMETRIC_INVALID", 401)
  await db.update(DeviceCredentials).set({ LastUsedAt: C.get("Now") })
    .where(and(eq(DeviceCredentials.TenantId, Row.Credential.TenantId), eq(DeviceCredentials.Id, Row.Credential.Id), isNull(DeviceCredentials.RevokedAt)))
  return C.json({ Data: await IssueSession(Row.User, { AuthMethod: "Biometric", DeviceCredentialId: Row.Credential.Id }) })
})
```

The per-credential advisory lock serialises parallel challenge requests, so after each insert at most 5 unexpired challenges remain (the newest) and expired ones for that credential are gone. The challenge is issued for any well-formed id without revealing whether it exists; verification fails the same way for every reason. `IssueSession` is the project's normal session issuer.

Other stacks: `react-native-biometrics` or `expo-local-authentication` + `expo-secure-store` on the device; Flutter `local_auth` with a Keystore-backed key.

## Verify

- [ ] `[M]` No password or password-equivalent is stored in the app (`grep` the app for Keychain writes of the password field).
- [ ] `[M]` Adding a fingerprint on a test device forces a normal login.
- [ ] `[M]` Changing the password revokes every device credential.
- [ ] `[S]` Replaying a used nonce and an expired nonce both return `401`.
- [ ] `[S]` Revoking a device from the web blocks its next biometric login.
- [ ] `[A]` A step-up signature for one amount fails for another.

## Pitfalls

- **Biometric check as a local `if` before sending a stored token** → anyone who extracts the token skips it → key bound to biometry, server challenge.
- **Keys that survive new enrolments** → someone adds their own fingerprint and gets in → invalidate on enrolment change.
- **Different errors for "unknown credential" and "bad signature"** → credential probing → one `401`.
- **Verifying DER signatures with WebCrypto directly** → every login fails → `node:crypto` or convert.

## Related

`backend/auth/sessions.md` · `backend/auth/otp.md` · `backend/reliability/rate-limit.md` · `backend/data/audit-log.md` · `security/secrets.md` · `mobile/push-deep-links.md`
