# Trusted devices and new-device alerts

- **Situation:** "remember this device for 30 days" on the 2FA screen, "don't ask me for the code every time", "we noticed a sign-in from a new device" emails, a list of remembered devices, forgetting a lost laptop.
- **Skip when:** there is no second factor and no new-device alert. Active sessions and "log out of all devices": `backend/auth/sessions.md`; locking out guessers while letting the owner's browser in: `security/brute-force-lockout.md` (it reuses the device cookie defined here).
- **Decision:** a device is a random token in a long-lived `httpOnly` cookie (secure storage on mobile), stored as a SHA-256 hash in `UserDevices` per user; it only ever replaces the second factor for that user when the user ticked "remember" after passing 2FA (`TrustedUntil`, 30 days), never the password; IP address and user agent are labels for humans, never the identity. The project's existing auth convention (cookie names, lifetimes) wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | 2FA exists and users ask to skip it on their own laptop |
| Standard | Device list with revoke, new-device email, revoke on password or 2FA change, tenant may forbid remembering |
| Advanced | Admins and money: no remembering for privileged roles, device-bound keys on mobile, risk signals force 2FA anyway |

## Rules

### Minimum — always, never cut

- Token: 32 CSPRNG bytes in cookie `Device` (`HttpOnly; Secure; SameSite=Lax; Path=/api/v1/auth`, 1 year); `UserDevices` stores `UserId`, `TokenHash` (unique), `Label`, `CreatedAt`, `LastSeenAt`, `TrustedUntil` (null unless remembered), `RevokedAt`.
- Remembering happens only in the same request that passed the second factor, with an explicit `Remember: true`; it sets `TrustedUntil = now() + 30 days` (from `SystemSettings`), never extended silently by later use.
- At sign-in the password is always checked first; the second factor is skipped only when the cookie's hash matches a row of **that** user with `TrustedUntil > now()` and `RevokedAt IS NULL`. A cookie of another user on the same browser counts as no cookie.
- Password change, password reset, 2FA disabled or reset, and "sign out everywhere" set `RevokedAt` on all the user's devices in the same transaction.
- At most 20 device rows per user; adding one beyond that revokes the least recently seen.
- Device labels come from a parsed user agent ("Chrome on Windows") and a coarse location at most; the full IP is not shown and not used to decide anything.

### Standard — adds

- A sign-in without a matching device row creates one (untrusted) and sends a "new sign-in" email or push from a queued job (device label, Cairo-local time, coarse location, a "this wasn't me" link to `backend/auth/account-recovery.md`); at most one such email per user per hour.
- Devices screen: list (label, last seen, remembered until), rename, revoke one, revoke all others; revoking also revokes the refresh tokens issued on that device (`RefreshTokens.DeviceId`).
- Tenant setting `AllowRememberDevice` (default on); when off, `TrustedUntil` is ignored for that tenant's members.
- `LastSeenAt` written at most once per hour per device, not on every request.

### Advanced — adds

- Roles with admin, payout or user-management permissions never skip 2FA, whatever `TrustedUntil` says.
- Risk signals (new country, impossible travel, many failures on the account) require the second factor even on a trusted device.
- Mobile: a device key pair in the Secure Enclave / Keystore signs a server challenge instead of a bearer cookie (`mobile/biometric-login.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Stolen laptop with a remembered device | Password still required; the user revokes the device from another session or via "sign out everywhere"; the next sign-in on the laptop asks for 2FA |
| Two family members share a browser | The cookie's row belongs to one user; the other is treated as a new device and asked for 2FA |
| `Device` cookie copied to another computer | It works there until revoked or expired (bearer token); the new IP shows in "last seen", and Advanced risk signals force 2FA |
| Browser update changes the user agent | Same device (token, not fingerprint); label refreshed |
| User clears cookies | New device: 2FA asked, one new-device email |
| Tenant A admin calls revoke on a device id of a user in tenant B | Device lookup joins on the caller's own user (self-service) or the admin's tenant: `404 DEVICE_NOT_FOUND` |
| Remembered 31 days ago | `TrustedUntil` passed: 2FA asked; ticking "remember" again starts a new 30 days |
| Data at 100×: 5M device rows, 500 sign-ins/s | Unique `TokenHash` index for lookup, `(UserId, LastSeenAt)` for the list and the 20-device cap; `LastSeenAt` throttled; yearly expired rows deleted in batches |
| Twice / parallel: two tabs pass 2FA with "remember" at once | Each tab has the same `Device` cookie: the upsert on `TokenHash` keeps one row; if the cookie was absent, two rows are created and the cap trims later |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SecondFactorNeeded(c: Context<AppEnv>, UserId: string, TenantId: string) {
  const Raw = getCookie(c, "Device")
  if (!Raw || !/^[A-Za-z0-9_-]{43}$/.test(Raw)) return true
  if (!(await TenantAllowsRemember(TenantId)) || (await HasPrivilegedRole(UserId, TenantId))) return true
  const [Row] = await db.select({ Id: UserDevices.Id }).from(UserDevices)
    .where(and(eq(UserDevices.TokenHash, Sha256(Raw)), eq(UserDevices.UserId, UserId), isNull(UserDevices.RevokedAt), gt(UserDevices.TrustedUntil, sql`now()`)))
  return !Row
}

export async function RememberDevice(c: Context<AppEnv>, UserId: string, PassedSecondFactor: boolean) {
  if (!PassedSecondFactor) throw new AppError("MFA_INVALID", 401)
  const Raw = getCookie(c, "Device")
  const NewToken = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")
  const Until = sql`now() + make_interval(days => ${GetSetting("Auth.RememberDeviceDays")})`
  const Upsert = (Token: string) => db.insert(UserDevices)
    .values({ UserId, TokenHash: Sha256(Token), Label: DeviceLabel(c.req.header("User-Agent")), TrustedUntil: Until })
    .onConflictDoUpdate({ target: UserDevices.TokenHash, set: { TrustedUntil: Until, LastSeenAt: sql`now()` }, setWhere: and(eq(UserDevices.UserId, UserId), isNull(UserDevices.RevokedAt)) })
    .returning({ Id: UserDevices.Id })
  let Token = Raw && /^[A-Za-z0-9_-]{43}$/.test(Raw) ? Raw : NewToken()
  if ((await Upsert(Token)).length === 0) {
    Token = NewToken()
    await Upsert(Token)
  }
  setCookie(c, "Device", Token, { httpOnly: true, secure: true, sameSite: "Lax", path: "/api/v1/auth", maxAge: 365 * 86_400 })
}
```

The `setWhere` keeps a cookie that belongs to another user, or a revoked one, from being re-trusted: no row comes back and a fresh token is minted instead. `DeviceLabel` truncates the parsed user agent to 64 characters. The new-device email is enqueued in the sign-in transaction with `EnqueueMany(Tx, TenantId, [{ Name: "Auth.NewDeviceEmail", Data: { UserId, DeviceId }, DedupeKey: `new-device:${UserId}:${HourBucket}` }])` (`backend/reliability/background-jobs.md`), so ten sign-ins in one hour send one email.

Other stacks: ASP.NET Identity "remember this browser" cookie and Laravel Fortify follow the same idea; check that password change revokes it.

## Verify

- [ ] `[M]` With a remembered device, sign-in still needs the password; without it, 2FA is asked.
- [ ] `[M]` After a password change, a previously remembered device is asked for 2FA.
- [ ] `[M]` A `Device` cookie from user A does not skip 2FA for user B.
- [ ] `[S]` The first sign-in on a new browser sends one email; ten sign-ins in an hour send one.
- [ ] `[A]` An admin with a remembered device is still asked for 2FA.

## Pitfalls

- **Identifying devices by IP + user agent** → office NAT makes every colleague "trusted", browser updates untrust everyone → random token.
- **Sliding `TrustedUntil` on every use** → 2FA effectively off forever → fixed window from the 2FA moment.
- **Remember cookie that skips the password too** → a stolen cookie is a full account → only the second factor is skipped.

## Related

`backend/auth/sessions.md` · `backend/auth/two-factor-totp.md` · `security/brute-force-lockout.md` · `backend/auth/login-history.md` · `mobile/biometric-login.md`
