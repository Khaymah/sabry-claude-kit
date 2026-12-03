# Account takeover signals and recovery-path changes

- **Situation:** "someone logged into my account and changed the email", a hacked account emptied a wallet or changed the payout bank, SIM swap, sign-in from a new device or country, "notify me of new logins", "this wasn't me" link, protecting email, phone, password, 2FA and payout changes.
- **Skip when:** accounts hold nothing of value and cannot be recovered by email or phone (rare). Guessing passwords: `security/brute-force-lockout.md`; session mechanics: `security/session-hijack-fixation.md`; the email/phone change flow itself: `backend/auth/email-phone-change.md`; remembered devices: `backend/auth/trusted-devices.md`; payment fraud rules: `domains/fintech/fraud-velocity-rules.md`.
- **Decision:** changes to the account's recovery and money paths (email, phone, password, 2FA, payout destination, API keys) need a recent step-up (`RequireRecentAuth`, `backend/auth/step-up-auth.md`), notify the old contact with a one-click "this wasn't me" link that locks the account down at once, and, when they come from a session whose sign-in was risky (new device plus new country or network) within the last 24 hours, are stored as `HeldChanges` and take effect only after 24 hours if nobody cancels; signals raise challenges, never a silent permanent ban. Hold lengths and thresholds are defaults the owner confirms; step-up, notice to the old contact and the lockdown path stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any app with sign-in: step-up for recovery changes, notify the old contact, lockdown link |
| Standard | Production or stored value: new-device alerts, risk score at sign-in, holds after risky sign-ins |
| Advanced | Wallets, marketplaces, admins: behaviour alerts, hardware keys for staff, per-user baselines |

## Rules

### Minimum — always, never cut

- Email, phone, password, 2FA, payout destination and API key changes sit behind `RequireRecentAuth` (`403 STEP_UP_REQUIRED`, `backend/auth/step-up-auth.md`); disabling 2FA needs a current 2FA code, not only the password.
- Email and phone follow `backend/auth/email-phone-change.md`: the new value proves itself, the old value stays the login until then, the old contact is told.
- Every notice to the old contact carries a "this wasn't me" link: a random token stored only as a hash in `LockdownTokens`, valid 7 days, single-use, created by the job that sends it (never stored in clear in the outbox).
- The link runs `LockDownAccount` in one transaction with the token consume: revoke every refresh chain and trusted device, cancel pending and held changes, revoke payout destinations added in the last 7 days, hold payouts, require a password reset, alert staff (`Account.TakeoverReported`). An email the attacker already swapped is restored through `backend/auth/account-recovery.md`. The "this wasn't me" button of `backend/auth/login-history.md` calls the same function.
- Password reset by SMS alone is refused for an account that has an email; within 72 hours of a phone change, SMS-only recovery is off (SIM swap).
- Every change writes a security event with old and new values masked (`security/security-events.md`).

### Standard — adds

- Sign-in risk signals: device not seen before (the `Device` cookie of `backend/auth/trusted-devices.md` has no `UserDevices` row for this user), new country or network (ASN, from an offline GeoIP database), many failures before the success, sign-in within an hour of a password reset. IP address alone is not a signal (carrier NAT).
- Score ≥ threshold → step-up at sign-in (2FA or an email code), a new-device message (device, approximate city, time in Africa/Cairo, "this wasn't me" link), and `RiskyUntil = now() + 24h` on the new refresh row, copied on every refresh of that chain.
- While the current chain is risky, the changes above go through `HoldIfRisky`: a `HeldChanges` row (`Held`, `ApplyAfter = now() + 24h`), `202` with `Held: true`, a notice to the old contact, and a delayed job that applies the change (or starts its normal flow) only if the row is still `Held`.
- Payout destinations keep the cooling period of `domains/fintech/payouts.md` (default 72 hours): payouts in that window use the old verified destination or wait. Staff edits follow the same rule.
- Support cannot change email or phone on request; they use the same verified flow with a reason and an audit row (`domains/saas/admin-console.md`).

### Advanced — adds

- Large exports, API key creation or bulk messaging within an hour of a risky sign-in alert staff.
- Staff and tenant admins use WebAuthn security keys; SMS is never their second factor.
- Per-user baseline (usual countries and hours) adjusts the score; outliers go to review, not to a block.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker with a stolen session but no password tries to change the email | `403 STEP_UP_REQUIRED`; nothing changes |
| New device and new country sign in with the right password, then change the email 5 minutes later | Step-up passes, but the change is a `HeldChanges` row: `202` `Held: true`; the old email gets the "this wasn't me" link; the verify link goes out only after 24 hours |
| Owner clicks "this wasn't me" after the attacker's email change applied | All chains and trusted devices revoked, held and pending changes cancelled, payout destinations of the last 7 days revoked, payouts held, staff alerted; the old email is restored through account recovery |
| Lockdown link clicked twice, or in two tabs at once | One conditional consume wins and locks down; the other matches no row and shows "account already secured"; the lockdown ran once |
| User travels from Cairo to Dubai and signs in | Step-up with 2FA or email code, not a block; the device stays known |
| Mobile carrier changes the IP on every request | No signal; only device, country and ASN count |
| Attacker holds the victim's SIM and asks for an SMS reset | Refused for an account with an email; within 72 hours of a phone change SMS recovery is off for everyone |
| Payout bank changed, withdrawal requested an hour later | Paid to the old verified destination or waits out the cooling period; never to the new one |
| Second held change of the same kind while one is held | `409 CHANGE_PENDING` from the partial unique index |
| Tenant admin of A calls `POST /users/{id}/email` for a user of tenant B | `404 USER_NOT_FOUND` |
| Old rows: payout details set before the hold existed | Not held retroactively; the hold starts from the next change |
| Data at 100×: 50,000 sign-ins a minute | Risk check reads `UserDevices` by unique `TokenHash` and one per-user summary row (known countries and ASNs); no scan of sign-in history |
| Twice / parallel: two risky devices submit a phone change at the same moment | Partial unique index `("TenantId", "UserId", "Kind") WHERE "Status" = 'Held'`: one row is held, the other gets `409 CHANGE_PENDING` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function HoldIfRisky(Tx: TTx, C: Context<AppEnv>, Kind: THeldKind, Payload: Record<string, string>) {
  const { Sub: UserId, Tid: TenantId, Sid } = C.get("Claims")
  const [Risky] = await Tx.select({ Id: RefreshTokens.Id }).from(RefreshTokens)
    .where(and(eq(RefreshTokens.ChainId, Sid), eq(RefreshTokens.UserId, UserId), isNull(RefreshTokens.ReplacedById), gt(RefreshTokens.RiskyUntil, sql`now()`))).limit(1)
  if (!Risky) return false
  const [Held] = await Tx.insert(HeldChanges)
    .values({ TenantId, UserId, Kind, Payload, Status: "Held", ApplyAfter: sql`now() + interval '24 hours'` })
    .onConflictDoNothing({ target: [HeldChanges.TenantId, HeldChanges.UserId, HeldChanges.Kind], where: sql`"Status" = 'Held'` })
    .returning({ Id: HeldChanges.Id })
  if (!Held) throw new AppError("CHANGE_PENDING", 409)
  await EnqueueMany(Tx, TenantId, [
    { Name: "Account.SendHoldNotice", Data: { HeldChangeId: Held.Id } },
    { Name: "Account.ApplyHeldChange", Data: { HeldChangeId: Held.Id }, StartAfterSeconds: 86_400 },
  ])
  return true
}

export async function LockDownFromLink(TenantId: string, RawToken: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(RawToken)) return { AlreadySecured: true }
  return db.transaction(async (Tx) => {
    const [Token] = await Tx.update(LockdownTokens).set({ UsedAt: sql`now()` })
      .where(and(eq(LockdownTokens.TenantId, TenantId), eq(LockdownTokens.TokenHash, Sha256(RawToken)),
        isNull(LockdownTokens.UsedAt), gt(LockdownTokens.ExpiresAt, sql`now()`)))
      .returning({ UserId: LockdownTokens.UserId })
    if (!Token) return { AlreadySecured: true }
    await LockDownAccount(Tx, TenantId, Token.UserId)
    return { AlreadySecured: false }
  })
}

export async function LockDownAccount(Tx: TTx, TenantId: string, UserId: string) {
  await Tx.update(RefreshTokens).set({ RevokedAt: sql`now()` }).where(and(eq(RefreshTokens.UserId, UserId), isNull(RefreshTokens.RevokedAt)))
  await Tx.update(UserDevices).set({ RevokedAt: sql`now()` }).where(and(eq(UserDevices.UserId, UserId), isNull(UserDevices.RevokedAt)))
  await Tx.update(HeldChanges).set({ Status: "Cancelled" })
    .where(and(eq(HeldChanges.TenantId, TenantId), eq(HeldChanges.UserId, UserId), eq(HeldChanges.Status, "Held")))
  await Tx.delete(PendingContactChanges).where(and(eq(PendingContactChanges.TenantId, TenantId), eq(PendingContactChanges.UserId, UserId)))
  await Tx.update(PayoutDestinations).set({ Status: "Revoked" })
    .where(and(eq(PayoutDestinations.TenantId, TenantId), eq(PayoutDestinations.PartyId, UserId), ne(PayoutDestinations.Status, "Revoked"),
      gt(PayoutDestinations.CreatedAt, sql`now() - interval '7 days'`)))
  await Tx.update(Users).set({ PasswordResetRequired: true, PayoutsHeldAt: sql`now()` })
    .where(and(eq(Users.TenantId, TenantId), eq(Users.Id, UserId)))
  await Enqueue(Tx, TenantId, "Account.TakeoverReported", { UserId })
}
```

`Account.ApplyHeldChange` applies the change with `UPDATE "HeldChanges" SET "Status" = 'Applied' WHERE "Id" = $1 AND "Status" = 'Held' RETURNING`, so a cancel or lockdown racing it wins or loses cleanly; for an email or phone it starts the verify flow of `backend/auth/email-phone-change.md`. `RiskyUntil` and `UaFamily` are columns this kit adds to `RefreshTokens` (`backend/auth/sessions.md`). `PayoutDestinations` is the table of `domains/egypt/mobile-wallet-numbers.md`.

Other stacks: the same tables and holds; managed auth (Auth0, Cognito) offers breached-password and new-device hooks but not holds or lockdown links, which stay in our code.

## Verify

- [ ] `[M]` Changing the email 6 minutes after sign-in returns 403 `STEP_UP_REQUIRED`.
- [ ] `[M]` The old address receives a "this wasn't me" link; using it revokes all sessions and trusted devices; a second click changes nothing.
- [ ] `[S]` A sign-in from a new device and country followed by a phone change leaves a `Held` row for 24 hours and sends no verify code yet.
- [ ] `[S]` A payout created within the cooling period never uses the new destination.
- [ ] `[S]` Two parallel held changes of one kind: one 202, one 409.
- [ ] `[A]` A bulk export within an hour of a risky sign-in raises an alert.

## Pitfalls

- **Telling only the new email about an email change** → the attacker gets the notice, the owner never knows → notify the old contact.
- **Marking the lockdown token used, then locking down in a second transaction** → a crash leaves the link spent and the attacker signed in → consume and lock down in one transaction.
- **Blocking on IP change** → every mobile user locked out daily → device, country and network.
- **SMS OTP as the only recovery factor** → SIM swap is a full takeover → combine factors, cool down after a phone change.

## Related

`backend/auth/step-up-auth.md` · `backend/auth/email-phone-change.md` · `backend/auth/trusted-devices.md` · `backend/auth/account-recovery.md` · `backend/auth/login-history.md` · `security/session-hijack-fixation.md` · `security/brute-force-lockout.md` · `security/security-events.md` · `domains/fintech/payouts.md`
