# "Delete my account" flow

- **Situation:** a "Delete account" button in settings or the mobile app, App Store / Google Play rejecting the app for missing in-app deletion, the user owns a company workspace or has an active subscription or wallet balance, "I deleted by mistake, can I get it back?".
- **Skip when:** a whole company or tenant leaves (`domains/saas/tenant-offboarding.md`). What gets anonymised, kept for law or purged, and the purge job itself: `backend/data/data-retention.md` (this file is the user-facing flow in front of it).
- **Decision:** deletion is requested in-app after a fresh re-authentication, is refused with a clear `409` while a blocker exists (sole owner of a workspace with other members, money still owed to or by the user), and otherwise cuts access at once (sessions, keys, push tokens, marketing) and creates the `DeletionRequests` row with a 14-day grace period during which the user can restore; after it the data-retention job anonymises. The project's existing convention (grace length, error codes) wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any app with accounts, and every app in the App Store or Google Play: in-app request, re-auth, access cut, grace, anonymise |
| Standard | Workspaces, subscriptions or balances: blockers, provider cancellation, restore screen, web deletion page, notices |
| Advanced | Wallets, regulated data: settlement of balances, legal hold, deletion certificate |

## Rules

### Minimum — always, never cut

- The option is reachable inside the app (Apple requires in-app initiation for apps with account creation) and from a web page linked in the store listing (Google Play requires one); both call the same endpoint. Store rules change: check the current App Store and Play policy pages before quoting a requirement or date to a client.
- Re-authentication within 5 minutes is required (`backend/auth/step-up-auth.md`); a passwordless account confirms by OTP or email link. The request also takes a typed confirmation (`Confirm: "DELETE"` or the localised word).
- Requesting cuts access in the same transaction: all refresh tokens, trusted devices (`UserDevices`), API keys the user created, push tokens (`DeviceTokens`, `domains/messaging/push.md`) and pending invites the user sent revoked; marketing consent withdrawn; the profile hidden from other users.
- One `DeletionRequests` row per user (`TenantId`, `UserId`, `Status`, `RequestedAt`, `ScheduledFor = now() + 14 days`); a repeat request returns the existing one.
- During the grace period, signing in (password plus 2FA as usual) shows only "Your account will be deleted on <date, Cairo time>: Restore or Sign out"; restore sets `Status = 'Cancelled'` and the user re-enables notifications themselves.
- After `ScheduledFor` the retention job anonymises (`AnonymiseUser`, `backend/data/data-retention.md`); invoices and legally kept records stay with the anonymised placeholder.
- Admins cannot delete a user's personal account from the tenant UI: they remove the membership; the person's own account stays theirs.

### Standard — adds

- Blockers answer `409 DELETION_BLOCKED` with `Details: [{ Code }]` listing every one at once: `SOLE_OWNER` (owns a workspace that has other active members: transfer ownership first; a workspace with no other member is offboarded with the account), `BALANCE_NOT_ZERO` (wallet or store credit: withdraw first, or the terms decide forfeiture; confirm with the owner's lawyer), `OPEN_ORDERS` (orders not yet delivered or refunded).
- Subscriptions are cancelled at period end through the payment provider by an outbox job after commit (`backend/reliability/background-jobs.md`), never inside the transaction; no refund unless the owner's policy says so.
- Sign in with Apple tokens are revoked at execution time (`backend/auth/oauth.md`, Apple requires it).
- Emails: "deletion scheduled for <date>, restore here" at request, a reminder 2 days before, "your account was deleted" after; sent to the address captured at request time, then that address is dropped.
- The email or phone can register a new, unrelated account only after execution; during grace the sign-up form treats it as taken (sign in to restore).
- The request, restore and execution are audit-logged with ids only.

### Advanced — adds

- A legal hold on the user suspends execution and tells support, not the user, why (`backend/data/data-retention.md`).
- A deletion certificate (date, categories deleted, categories kept and why) is stored and emailed.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker with a stolen session presses "Delete account" | No recent authentication: `403 STEP_UP_REQUIRED`; nothing changes |
| User owns a workspace with 12 members | `409 DELETION_BLOCKED` with `SOLE_OWNER` and the workspace name; transfer ownership, then retry |
| User owns a workspace with no other members | Workspace goes to tenant offboarding together with the account; no blocker |
| Wallet balance of 150.00 EGP | `409 DELETION_BLOCKED` with `BALANCE_NOT_ZERO`; the app links to withdrawal |
| User signs in on day 10 | Sees the restore screen only; restore cancels; on day 15 nothing is deleted |
| Restore pressed on day 15 after the job ran | `409 DELETION_ALREADY_DONE`; the account no longer exists to sign into, so this comes only from a stale screen |
| Tenant admin calls delete-user with a user id from another tenant | `404 USER_NOT_FOUND` |
| Provider down when cancelling the subscription | Outbox retries; the account deletion is not blocked; the job alerts after its retry budget |
| Data at 100×: 20,000 deletions due on one day | The retention job takes batches of 100 with `FOR UPDATE SKIP LOCKED`; index `(Status, ScheduledFor)` |
| Twice / parallel: delete pressed on phone and web at the same moment | Unique `UserId` on active requests: one row; the second call returns it with the same `ScheduledFor` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RequestAccountDeletion(TenantId: string, UserId: string) {
  return db.transaction(async (Tx) => {
    const [Locked] = await Tx.select({ Id: Users.Id }).from(Users).where(and(eq(Users.TenantId, TenantId), eq(Users.Id, UserId), NotDeleted(Users))).for("update")
    if (!Locked) throw new AppError("USER_NOT_FOUND", 404)
    const Blockers = await FindDeletionBlockers(Tx, TenantId, UserId)
    if (Blockers.length) throw new AppError("DELETION_BLOCKED", 409, Blockers.map((Code) => ({ Code })))
    const [Created] = await Tx.insert(DeletionRequests)
      .values({ TenantId, UserId, Status: "Pending", ScheduledFor: sql`now() + make_interval(days => ${GetSetting("Auth.DeletionGraceDays")})` })
      .onConflictDoNothing({ target: DeletionRequests.UserId, where: sql`"Status" = 'Pending'` })
      .returning({ Id: DeletionRequests.Id, ScheduledFor: DeletionRequests.ScheduledFor })
    if (!Created) {
      const [Existing] = await Tx.select({ ScheduledFor: DeletionRequests.ScheduledFor }).from(DeletionRequests)
        .where(and(eq(DeletionRequests.TenantId, TenantId), eq(DeletionRequests.UserId, UserId), eq(DeletionRequests.Status, "Pending")))
      return Existing
    }
    await Tx.update(RefreshTokens).set({ RevokedAt: sql`now()` }).where(and(eq(RefreshTokens.UserId, UserId), isNull(RefreshTokens.RevokedAt)))
    await Tx.update(ApiKeys).set({ RevokedAt: sql`now()` }).where(and(eq(ApiKeys.TenantId, TenantId), eq(ApiKeys.CreatedBy, UserId), isNull(ApiKeys.PrincipalId), isNull(ApiKeys.RevokedAt)))
    await Tx.update(UserDevices).set({ RevokedAt: sql`now()` }).where(and(eq(UserDevices.UserId, UserId), isNull(UserDevices.RevokedAt)))
    await Tx.update(Invitations).set({ Status: "Revoked" }).where(and(eq(Invitations.TenantId, TenantId), eq(Invitations.InvitedBy, UserId), eq(Invitations.Status, "Pending")))
    await Tx.delete(DeviceTokens).where(and(eq(DeviceTokens.TenantId, TenantId), eq(DeviceTokens.UserId, UserId)))
    await Tx.update(Users).set({ Status: "PendingDeletion", MarketingConsentAt: null }).where(and(eq(Users.TenantId, TenantId), eq(Users.Id, UserId)))
    await WriteAudit(Tx, { TenantId, ActorId: UserId, Action: "User.DeletionRequested", EntityType: "User", EntityId: UserId })
    await EnqueueMany(Tx, TenantId, [
      { Name: "Billing.CancelAtPeriodEnd", Data: { UserId }, DedupeKey: `cancel-sub:${Created.Id}` },
      { Name: "Auth.DeletionScheduledEmail", Data: { UserId } },
    ])
    return Created
  })
}
```

The user row is locked first, so an ownership transfer or a top-up running at the same moment cannot slip past the blocker check. `FindDeletionBlockers` runs three `exists` queries (sole owner with other members, non-zero balance, open orders) and returns their codes. The route requires a recent authentication and validates `Confirm`.

Other stacks: Firebase `deleteUser` and Auth0 delete endpoints remove the login only: run this flow first, call them at execution.

## Verify

- [ ] `[M]` After the request, every old refresh token returns 401 and push stops.
- [ ] `[M]` Without a recent authentication the request returns 403.
- [ ] `[M]` On day 15 the user's name, email and phone are anonymised and their invoices still sum the same.
- [ ] `[S]` A sole owner with members gets 409 listing `SOLE_OWNER`; after transfer it succeeds.
- [ ] `[S]` Restoring during grace brings the account back with no data lost.
- [ ] `[A]` A user under legal hold is not executed and support sees why.

## Pitfalls

- **Deleting immediately on click** → no undo, broken invoices → grace period, then anonymise.
- **Keeping sessions alive during grace** → "deleted" account still used by an attacker → cut access at request time.
- **Silently deleting a workspace with other members** → a whole team loses its data → `SOLE_OWNER` blocker.

## Related

`backend/data/data-retention.md` · `security/personal-data.md` · `domains/saas/tenant-offboarding.md` · `backend/auth/step-up-auth.md` · `backend/auth/oauth.md` · `backend/auth/multi-org-membership-switching.md`
