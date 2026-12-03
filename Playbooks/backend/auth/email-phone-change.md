# Changing the sign-in email or phone

- **Situation:** "change my email", "I got a new phone number", update the login email from the profile screen, an admin fixing a typo in a customer's email, the new address already belongs to another account, the confirmation link never arrived.
- **Skip when:** the field is contact data only and is never used to sign in, recover or receive codes (then normal validation and `backend/data/unique-business-keys.md`). Lost access to the old email and no password: `backend/auth/account-recovery.md`.
- **Decision:** the sign-in email or phone changes only through a `PendingContactChanges` row: the user re-authenticates, the new address proves itself (link or OTP), the old address is told with a "this wasn't me" link, and the swap happens in one conditional update guarded by the unique index; until then the old value stays the login and the account's recovery channel. The project's existing convention (token lifetimes, error codes) wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Email or phone is a login: step-up, verify the new value, notify the old, unique index |
| Standard | + pending change visible and cancellable, side effects (reset tokens, magic links, OAuth link, billing email), audit, throttling |
| Advanced | Money or admins: old address must also approve, or a 24-hour hold on payouts after a change |

## Rules

### Minimum — always, never cut

- Starting a change needs a recent authentication (password, 2FA or passkey within 5 minutes, `backend/auth/step-up-auth.md`): a stolen session alone cannot move the account to the thief's inbox.
- The new email is trimmed and lowercased (phones normalised to E.164 with `NormalizePhone`, `domains/egypt/phone-numbers.md`), length-checked (email ≤ 254) and must differ from the current one.
- `PendingContactChanges (TenantId, UserId, Kind, NewValue, TokenHash, ExpiresAt, UsedAt)`, one pending row per `(UserId, Kind)`, replaced on each request. Email: a 32-byte link token valid 24 h; phone: a 6-digit OTP valid 5 min (`backend/auth/otp.md`).
- Start answers the same `202` whether the new value is free or taken, so the form cannot be used to discover accounts; a taken address receives "someone tried to use this address; if it was you, sign in instead".
- Confirming is one transaction: consume the token with a conditional update, then `UPDATE "Users" SET "Email" = $New` under the unique index; a unique violation (the address was taken meanwhile) answers `409 CONTACT_TAKEN` and nothing changes.
- The old address gets "your email was changed to `n***@domain.com`" with a link that starts `backend/auth/account-recovery.md` without needing a password; never only the new address.
- On success: pending password-reset tokens and magic links of the user are deleted, `EmailVerifiedAt` is set from the confirmation, and other sessions are revoked except the current one.

### Standard — adds

- The profile screen shows the pending change with "resend" (cooldown 60 s) and "cancel"; the user keeps signing in with the old value meanwhile.
- Throttling: 5 change requests per user per day and per IP (`backend/reliability/rate-limit.md`).
- Side effects in the same transaction, listed in one place: Stripe/Paymob customer email (through the outbox, after commit), notification preferences, the email on future invoices (issued invoices keep theirs), the `UserIdentities` email copy (social identity stays linked by `Subject`, `backend/auth/oauth.md`).
- Admin change of another user's email: permission `Users.ChangeContact`, same tenant, reason, audit row, and the new address must still confirm; an admin can never set it directly.
- Audit row with old and new values masked (`backend/data/audit-log.md`) and an `Auth.ContactChanged` security event (a new name added to the closed list in `security/security-events.md`).

### Advanced — adds

- The old address must also approve (two links) unless the user proves a second factor; payouts and withdrawals are held 24 hours after a contact change (the owner's value wins); a bank-details change is a different event with its own 72-hour cooling (`domains/fintech/payouts.md`), and both holds apply when both happened.
- An email domain covered by a tenant's verified SSO domain cannot be set by hand (`backend/auth/sso-saml-oidc.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker with a stolen session changes the email | Step-up fails without the password or 2FA: `403 STEP_UP_REQUIRED` |
| New email already used by another account | Same `202`; the other address gets a "sign in instead" note; no change is created |
| Two accounts request the same free email, both click their links | The unique index lets the first confirm; the second gets `409 CONTACT_TAKEN` |
| Confirmation link clicked after 24 h | `401 LINK_INVALID`; user requests again |
| User changes email twice, clicks the first link | Only the newest pending row exists: `401 LINK_INVALID` |
| `Ahmed@Gmail.com` vs `ahmed@gmail.com` | Same address after normalisation: `400 VALIDATION_FAILED` "same as current" |
| Phone typed `01012345678`, `+201012345678`, `00201012345678` | All become `+201012345678` before comparing, storing and rate limiting |
| Password-reset link sent to the old email before the change, clicked after | Token deleted at confirmation: `400 AUTH_RESET_INVALID` (`backend/auth/password-reset.md`) |
| Tenant A admin changes the email of a user id from tenant B | `404 USER_NOT_FOUND` |
| Old rows: duplicate emails differing only in case from before the unique rule | Listed by a check query, resolved with the owner before the unique index on `EmailNormalized` (with `TenantId` first when users are per tenant) is added (`backend/data/unique-business-keys.md`) |
| Data at 100×: 10M users, 2,000 changes a day | Unique index on the normalised email (and on phone) does the check; pending rows purged daily |
| Twice / parallel: the confirm link opened in two tabs | One conditional consume wins; the other gets `401 LINK_INVALID` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ConfirmEmailChange(c: Context<AppEnv>, TenantId: string, RawToken: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(RawToken)) throw new AppError("LINK_INVALID", 401)
  const CurrentRefreshId = c.get("RefreshId")
  await db.transaction(async (Tx) => {
    const [Change] = await Tx.update(PendingContactChanges).set({ UsedAt: sql`now()` })
      .where(and(eq(PendingContactChanges.TenantId, TenantId), eq(PendingContactChanges.TokenHash, Sha256(RawToken)), eq(PendingContactChanges.Kind, "Email"),
        isNull(PendingContactChanges.UsedAt), gt(PendingContactChanges.ExpiresAt, sql`now()`)))
      .returning({ UserId: PendingContactChanges.UserId, NewValue: PendingContactChanges.NewValue })
    if (!Change) throw new AppError("LINK_INVALID", 401)
    const [Old] = await Tx.select({ Email: Users.Email }).from(Users).where(and(eq(Users.TenantId, TenantId), eq(Users.Id, Change.UserId))).for("update")
    if (!Old) throw new AppError("LINK_INVALID", 401)
    await Tx.update(Users).set({ Email: Change.NewValue, EmailVerifiedAt: sql`now()` })
      .where(and(eq(Users.TenantId, TenantId), eq(Users.Id, Change.UserId)))
      .catch((E) => { if (PgCode(E) === "23505") throw new AppError("CONTACT_TAKEN", 409); throw E })
    await Tx.delete(PasswordResetTokens).where(eq(PasswordResetTokens.UserId, Change.UserId))
    await Tx.delete(MagicLinks).where(and(eq(MagicLinks.TenantId, TenantId), eq(MagicLinks.Email, Old.Email)))
    await Tx.update(RefreshTokens).set({ RevokedAt: sql`now()` })
      .where(and(eq(RefreshTokens.UserId, Change.UserId), isNull(RefreshTokens.RevokedAt), CurrentRefreshId ? ne(RefreshTokens.Id, CurrentRefreshId) : undefined))
    await WriteAudit(Tx, { TenantId, ActorId: Change.UserId, Action: "User.EmailChanged", EntityType: "User", EntityId: Change.UserId, Changes: { Email: [MaskEmail(Old.Email), MaskEmail(Change.NewValue)] } })
    await EnqueueMany(Tx, TenantId, [
      { Name: "Auth.EmailChangedNotice", Data: { UserId: Change.UserId, OldEmail: Old.Email } },
      { Name: "Billing.SyncCustomerEmail", Data: { UserId: Change.UserId } },
    ])
  })
}
```

Drizzle 0.44+ wraps driver errors, so the PostgreSQL code is read with `PgCode` (`backend/data/advisory-locks.md`), which checks `cause` first. The unique violation rolls back the whole transaction, including the token consume, so the user can retry once the conflict is resolved. The notice to the old address is a job in the same transaction (the outbox), so it is sent even if the server crashes right after the commit. Confirming from a device that is not signed in revokes every session, since no current one is kept. `PasswordResetTokens` has no tenant column here because users' reset rows are keyed by the user id.

Other stacks: Laravel `MustVerifyEmail` verifies but does not hold the old value; add the pending table. Supabase "secure email change" sends to both addresses: keep it on.

## Verify

- [ ] `[M]` Changing the email without a recent re-authentication returns `403 STEP_UP_REQUIRED`.
- [ ] `[M]` Until the new address confirms, sign-in works only with the old one.
- [ ] `[M]` The old address receives the change notice with a recovery link.
- [ ] `[M]` Two users confirming the same address: one succeeds, one gets 409.
- [ ] `[S]` A reset link issued before the change fails after it.
- [ ] `[A]` A payout requested within 24 hours of the change is held.

## Pitfalls

- **Updating `Users.Email` directly from the profile form** → typo or attacker locks the owner out → pending row and confirmation.
- **Notifying only the new address** → the owner never learns the account moved → old address gets the notice and a recovery link.
- **"This email is already registered" on the change form** → account enumeration → same `202`, note sent to the taken address.

## Related

`backend/auth/step-up-auth.md` · `backend/auth/otp.md` · `backend/auth/password-reset.md` · `backend/data/unique-business-keys.md` · `domains/egypt/phone-numbers.md` · `backend/auth/account-recovery.md`
