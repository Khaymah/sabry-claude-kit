# Account recovery: lost 2FA device or lost access

- **Situation:** "I lost my phone with the authenticator", "I changed my number and can't get the code", recovery codes lost too, "I no longer have access to that email", support asked to "just turn off 2FA", someone requested recovery of my account.
- **Skip when:** only a forgotten password with the email still reachable (`backend/auth/password-reset.md`); the account belongs to a company whose admin can reset members' 2FA (`backend/auth/two-factor-totp.md` Standard), unless the person locked out is that admin.
- **Decision:** recovery never removes a factor on the spot: recovery codes work immediately, everything else is a `RecoveryRequests` row that proves the factors the person still has, waits a fixed delay (72 hours default) while every known channel is told and can cancel, and only then removes the lost factor, revokes all sessions and forces re-enrolment; support can start or approve a request but cannot skip the wait. The project's existing convention (wait length, error codes) wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | 2FA exists: recovery codes, delayed self-service reset with password + email, notifications, cancel |
| Standard | Real customers: support-assisted path with identity checks, audit, per-tenant admin reset, lost-email path |
| Advanced | Money, admins, regulated data: second approver, longer wait for privileged roles, in-person or video identity check |

## Rules

### Minimum — always, never cut

- A recovery code (single use, `backend/auth/two-factor-totp.md`) signs in at once and prompts the user to set up a new authenticator; it is the only instant path.
- Self-service "lost my authenticator": the person must pass the password and click a link sent to the account email (both factors they still have); then `RecoveryRequests` gets `Status = 'Waiting'`, `EligibleAt = now() + 72 h` (setting), and nothing is removed yet.
- At creation, every channel on file is notified: email, SMS to the verified phone, push and in-app banner on existing sessions, each with a one-click cancel link (hashed single-use token, valid until `EligibleAt + 7 days`).
- Any successful full sign-in (password + current second factor or passkey) during the wait cancels the request automatically.
- Completion after `EligibleAt` requires the password and a fresh email link again; it removes the lost factor, revokes every session, refresh token and trusted device of the user, and starts a setup-only session for a new second factor.
- One active request per user: partial unique index `(TenantId, UserId) WHERE Status = 'Waiting'`.
- Responses never confirm that an email has an account or has 2FA: starting recovery answers the same `202` either way.
- Every step (start, notify, cancel, complete, support action) writes an audit row and a security event (`Auth.MfaChanged`, `security/security-events.md`).

### Standard — adds

- Support-assisted path (lost password and authenticator, or lost email): the agent records which identity evidence was checked (e.g. last invoice number and amount, last 4 card digits, account creation date; national ID only if the client's policy requires it and handled per `security/personal-data.md`), with permission `Users.Recover`, a reason and ticket id; the request still waits the full delay.
- Lost email: the new email is verified by link before the request starts; the old email still receives the notice and the cancel link; at completion the email changes per `backend/auth/email-phone-change.md`.
- Tenant-managed members are sent to their tenant admin first; platform support handles only tenant owners and consumer accounts.
- Request starts are rate limited per account (3 per 30 days) and per IP; a cancelled request blocks a new self-service one for 24 hours.
- Completion emails "your two-factor was reset" to all old and new channels.

### Advanced — adds

- Admins, payout owners and wallet accounts wait 7 days and need a second staff approval (`backend/workflows/approvals.md`, requester cannot approve).
- Withdrawals and payout changes are frozen for 7 days after a completed recovery.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker has the password and the email inbox, starts recovery | Owner gets SMS and push with a cancel link; 72 hours to cancel or simply sign in; nothing is removed before |
| Owner signs in normally with their authenticator during the wait | Request cancelled automatically; owner is told and urged to change the password |
| Cancel link clicked after `EligibleAt` but before completion | Request cancelled; completion finds no `Waiting` row and fails `409 RECOVERY_NOT_READY` |
| Person asks support to "just disable 2FA now, it's urgent" | Support can open the request; there is no endpoint that skips `EligibleAt`; urgency is the classic social-engineering signal |
| Support agent sends a recovery request id from another tenant | Loaded with the agent's tenant scope: `404 RECOVERY_NOT_FOUND`; platform support crosses tenants only with its own audited role |
| Completion attempted at `EligibleAt − 1 minute` | `409 RECOVERY_NOT_READY` with the eligible time in the user's zone (Africa/Cairo by default, DST-aware) |
| User has no email, phone only (SMS-first app in Egypt) | The phone OTP plays the email's role; the delay and cancel still apply; notifications go to every device session |
| Data at 100×: 5,000 open requests | Index `(Status, EligibleAt)` for the reminder job; notifications sent through the outbox, never inline |
| Twice / parallel: the user submits "start recovery" twice, or completes from two tabs | Partial unique index keeps one `Waiting` row; the second start inserts nothing and still answers `202`; completion is a conditional update `WHERE Status = 'Waiting' AND EligibleAt <= now()`, so one tab completes and the other gets `409 RECOVERY_NOT_READY` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function StartRecovery(TenantId: string, UserId: string) {
  return db.transaction(async (Tx) => {
    const [Created] = await Tx.insert(RecoveryRequests)
      .values({ TenantId, UserId, Status: "Waiting", EligibleAt: sql`now() + make_interval(hours => ${GetSetting("Auth.RecoveryWaitHours")})` })
      .onConflictDoNothing({ target: [RecoveryRequests.TenantId, RecoveryRequests.UserId], where: sql`"Status" = 'Waiting'` })
      .returning({ Id: RecoveryRequests.Id })
    if (!Created) return
    await WriteAudit(Tx, { TenantId, Action: "Recovery.Started", EntityType: "RecoveryRequest", EntityId: Created.Id, ActorId: UserId })
    await Enqueue(Tx, TenantId, "Auth.RecoveryNotifyAllChannels", { RequestId: Created.Id, UserId })
  })
}

export async function CompleteRecovery(TenantId: string, UserId: string) {
  await db.transaction(async (Tx) => {
    const [Done] = await Tx.update(RecoveryRequests).set({ Status: "Completed", CompletedAt: sql`now()` })
      .where(and(eq(RecoveryRequests.TenantId, TenantId), eq(RecoveryRequests.UserId, UserId), eq(RecoveryRequests.Status, "Waiting"), lte(RecoveryRequests.EligibleAt, sql`now()`)))
      .returning({ Id: RecoveryRequests.Id })
    if (!Done) throw new AppError("RECOVERY_NOT_READY", 409)
    await Tx.delete(UserMfa).where(eq(UserMfa.UserId, UserId))
    await Tx.update(RefreshTokens).set({ RevokedAt: sql`now()` }).where(and(eq(RefreshTokens.UserId, UserId), isNull(RefreshTokens.RevokedAt)))
    await Tx.update(UserDevices).set({ RevokedAt: sql`now()` }).where(and(eq(UserDevices.UserId, UserId), isNull(UserDevices.RevokedAt)))
    await WriteAudit(Tx, { TenantId, Action: "Recovery.Completed", EntityType: "RecoveryRequest", EntityId: Done.Id, ActorId: UserId })
    await Enqueue(Tx, TenantId, "Auth.RecoveryCompletedNotice", { UserId })
  })
}
```

Both functions run only after the route verified the password and consumed the email link for this `UserId`; the route answers `202` whether or not a request was created. The cancel endpoint is the same conditional update with `Status = 'Cancelled'` and no time condition; a successful full sign-in runs it too. The notify job sends email, SMS and push from the outbox, so a provider outage delays the notice but never loses it.

Other stacks: identical with Laravel jobs or Celery; managed auth (Auth0, Cognito) has MFA reset APIs: call them only at completion, never at request time.

## Verify

- [ ] `[M]` No self-service or support recovery path removes `UserMfa` before `EligibleAt` (grep every `delete(UserMfa)`; only `CompleteRecovery`, the user's own disable with a current code and the audited tenant-admin reset may call it).
- [ ] `[M]` Signing in with the authenticator during the wait cancels the request.
- [ ] `[M]` Completion revokes all refresh tokens and trusted devices.
- [ ] `[S]` A support-started request records the agent, evidence checked and ticket, and still waits.
- [ ] `[A]` An admin's recovery needs a second approver and waits 7 days.

## Pitfalls

- **Support button "disable 2FA"** → the help desk becomes the easiest account-takeover path → delayed request with notifications.
- **Recovery by SMS alone** → SIM swap takes the account → at least two factors the person still has, plus the wait.
- **Notifying only the email on file** → the attacker who owns the inbox deletes it → every channel, including existing sessions.

## Related

`backend/auth/two-factor-totp.md` · `backend/auth/password-reset.md` · `backend/auth/email-phone-change.md` · `backend/auth/trusted-devices.md` · `backend/data/audit-log.md` · `security/security-events.md`
