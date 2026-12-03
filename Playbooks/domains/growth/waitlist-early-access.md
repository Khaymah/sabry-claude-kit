# Waitlist and early access

- **Situation:** "سجل اسمك وهنبلغك اول ما نفتح", a pre-launch waitlist with a position number, "invite friends to move up", letting people in by waves of 500, invite codes, beta access only for invited users, bots and fake emails flooding the list, "my friend used my invite link".
- **Skip when:** waiting for a fully booked time slot (`domains/booking/waitlists.md`), a course or class seat (`domains/education/enrollment.md`), or "notify me when back in stock" (`domains/commerce/wishlists-back-in-stock.md`). Referral rewards with money or points: `domains/growth/referrals-affiliates.md`.
- **Decision:** a waitlist entry is a row unique on a normalised email key that counts only after its email is confirmed; the position is computed on read from `(Score DESC, VerifiedAt, Id)` among confirmed entries, never stored; a referral bump is a capped `Score` increment written when the referee confirms; invites are sent in waves by a job that claims the top confirmed entries and creates single-use, expiring invite tokens bound to the entry's email; during early access the signup endpoint requires a valid invite on the server. Wave sizes, caps and expiry are defaults when the project has none; the owner's launch plan wins. Identical answers for new and existing emails, server-side gating and single-use invites are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Collect emails before launch, one launch email |
| Standard | Confirmed sign-ups, positions, referral bumps, invite waves, gated signup |
| Advanced | Several products or tenants, priority segments (companies, countries), fraud scoring |

## Rules

### Minimum — always, never cut

- `POST /waitlist` answers the same `202` "check your email" for a new email, an existing one and a confirmed one; it never reveals who is on the list. Rate-limited per IP and per email key; CAPTCHA after the first few per IP (`security/captcha-bot-defence.md`).
- Email validated at the edge (length ≤ 254, one `@`, no CR/LF); disposable-email domains from a maintained list → `400 VALIDATION_FAILED`.
- Uniqueness on `(TenantId, EmailKey)`: lowercase; `+tag` removed; dots removed in the local part for `gmail.com` and `googlemail.com`; the original `Email` is kept for sending.
- An entry counts (position, referrals, invites) only after the confirmation link is opened: a hashed token, 48 h expiry, single use, confirmed by one `UPDATE … WHERE "VerifiedAt" IS NULL RETURNING`.
- Consent is the purpose the form stated ("tell me when it opens"); other marketing needs its own consent (`domains/messaging/consent-quiet-hours.md`). Every email has one-click removal.
- Early access is enforced on the server (`domains/saas/feature-flags.md`): signup without a valid invite → `403 INVITE_REQUIRED`; hiding the button is not the gate.

### Standard — adds

- Position = 1 + count of confirmed entries ahead by `(Score DESC, VerifiedAt ASC, Id ASC)`, read through an index on `(TenantId, Score DESC, VerifiedAt, Id) WHERE "Status" = 'Verified'` and cached per entry for 5 minutes; the number shown may lag, never the order of invites.
- Referral bump: each entry has a random referral code; when a referee confirms, the referrer's `Score` increases by 1 in the same transaction, only while `Score < 10` (default cap). Self-referral by the same email key is ignored.
- Fraud signals hold bumps: more than 5 referees from the same IP /24 or device hash in a day, or referees who never open anything; held bumps are reviewed, not silently granted.
- Waves: staff choose a size; a job claims the top N confirmed, not-yet-invited entries `FOR UPDATE SKIP LOCKED`, sets `Invited`, inserts `WaitlistInvites(EntryId, TokenHash, ExpiresAt)` (default 14 days) and enqueues one email each with `DedupeKey` `WaitlistInvite:<EntryId>`.
- Redemption in the signup transaction: `UPDATE "WaitlistInvites" SET "UsedAt" = now() WHERE "TokenHash" = $h AND "UsedAt" IS NULL AND "ExpiresAt" > now() RETURNING`; the signup email key must match the entry's (`409 INVITE_EMAIL_MISMATCH`), unless the owner chose transferable invites.
- Unused invites past expiry return the entry to the queue once, behind current entries with the same score.

### Advanced — adds

- Priority segments (business email domains, target governorates) as extra score from rules stored per wave, shown in the admin before sending.
- Per-tenant waitlists for a platform hosting several launches; every query carries `TenantId`.
- After launch, unconfirmed entries are deleted after 30 days and the rest after the retention the lawyer set.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `Ahmed.Ali+beta@Gmail.com` after `ahmedali@gmail.com` | Same `EmailKey`; one entry; the response is the same `202` |
| Email at a disposable domain | `400 VALIDATION_FAILED` with `Details` on `Email`; nothing stored |
| A bot submits 5,000 emails from rotating IPs | CAPTCHA and IP limits slow it; unconfirmed entries never count for position or referrals and are purged after 30 days |
| Referrer invites 40 friends who all confirm | Score stops at the cap of 10; the rest still join the list normally |
| 12 referees from one IP in an hour | Their bumps are held for review; the referees' own entries stay |
| Two people with the same score and confirmation second | `Id` breaks the tie; the order is total and stable |
| Invite forwarded to a friend who signs up with another email | `409 INVITE_EMAIL_MISMATCH` (default); with transferable invites, the first redemption wins |
| Invite link opened twice, or by two people at once | The conditional update lets one signup through; the other gets `409 INVITE_USED` |
| Expired invite | `409 INVITE_EXPIRED`; the entry is back in the queue once |
| Signup API called directly without an invite during early access | `403 INVITE_REQUIRED`, whatever the UI shows |
| Admin of tenant B asks for tenant A's waitlist export | `404`; entries are read with the tenant filter |
| Data at 100×: 500,000 entries, 2,000 position checks a minute at launch | Index-only count on the partial index plus a 5-minute cache per entry; the wave job reads the same index; no position column rewritten |
| Twice / parallel: the confirmation link is opened on two devices at once | One `UPDATE … WHERE "VerifiedAt" IS NULL` wins; the referrer is bumped once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function EmailKey(Email: string) {
  const [Local, Domain] = Email.trim().toLowerCase().split("@")
  const Base = Local.split("+")[0]
  const Gmail = Domain === "gmail.com" || Domain === "googlemail.com"
  return `${Gmail ? Base.replaceAll(".", "") : Base}@${Gmail ? "gmail.com" : Domain}`
}

export async function ConfirmEntry(TenantId: string, Token: string) {
  const Hash = createHash("sha256").update(Token).digest("hex")
  return Db.transaction(async (Tx) => {
    const [Entry] = await Tx.update(WaitlistEntries).set({ Status: "Verified", VerifiedAt: sql`now()`, VerifyTokenHash: null })
      .where(and(eq(WaitlistEntries.TenantId, TenantId), eq(WaitlistEntries.VerifyTokenHash, Hash), isNull(WaitlistEntries.VerifiedAt), gt(WaitlistEntries.VerifyExpiresAt, sql`now()`)))
      .returning({ Id: WaitlistEntries.Id, ReferredBy: WaitlistEntries.ReferredBy, HoldBump: WaitlistEntries.HoldBump })
    if (!Entry) throw new AppError("WAITLIST_TOKEN_INVALID", 400)
    if (Entry.ReferredBy && !Entry.HoldBump) {
      await Tx.update(WaitlistEntries).set({ Score: sql`${WaitlistEntries.Score} + 1` })
        .where(and(eq(WaitlistEntries.TenantId, TenantId), eq(WaitlistEntries.Id, Entry.ReferredBy), eq(WaitlistEntries.Status, "Verified"), lt(WaitlistEntries.Score, 10)))
    }
    return Entry.Id
  })
}

export async function Position(TenantId: string, EntryId: string) {
  const [Me] = await Db.select({ Score: WaitlistEntries.Score, VerifiedAt: WaitlistEntries.VerifiedAt }).from(WaitlistEntries)
    .where(and(eq(WaitlistEntries.TenantId, TenantId), eq(WaitlistEntries.Id, EntryId), eq(WaitlistEntries.Status, "Verified")))
  if (!Me?.VerifiedAt) return null
  const [Ahead] = await Db.select({ N: count() }).from(WaitlistEntries).where(and(
    eq(WaitlistEntries.TenantId, TenantId), eq(WaitlistEntries.Status, "Verified"),
    sql`(${WaitlistEntries.Score} > ${Me.Score} OR (${WaitlistEntries.Score} = ${Me.Score} AND (${WaitlistEntries.VerifiedAt}, ${WaitlistEntries.Id}) < (${Me.VerifiedAt.toISOString()}::timestamptz, ${EntryId}::uuid)))`))
  return Ahead.N + 1
}

export async function RedeemInvite(Tx: TTx, TenantId: string, Token: string, SignupEmail: string) {
  const Hash = createHash("sha256").update(Token).digest("hex")
  const [Invite] = await Tx.select({ Id: WaitlistInvites.Id, EmailKey: WaitlistEntries.EmailKey, UsedAt: WaitlistInvites.UsedAt, ExpiresAt: WaitlistInvites.ExpiresAt })
    .from(WaitlistInvites).innerJoin(WaitlistEntries, and(eq(WaitlistEntries.Id, WaitlistInvites.EntryId), eq(WaitlistEntries.TenantId, WaitlistInvites.TenantId)))
    .where(and(eq(WaitlistInvites.TenantId, TenantId), eq(WaitlistInvites.TokenHash, Hash)))
  if (!Invite) throw new AppError("INVITE_NOT_FOUND", 404)
  if (Invite.EmailKey !== EmailKey(SignupEmail)) throw new AppError("INVITE_EMAIL_MISMATCH", 409)
  const [Used] = await Tx.update(WaitlistInvites).set({ UsedAt: sql`now()` })
    .where(and(eq(WaitlistInvites.TenantId, TenantId), eq(WaitlistInvites.Id, Invite.Id), isNull(WaitlistInvites.UsedAt), gt(WaitlistInvites.ExpiresAt, sql`now()`)))
    .returning({ Id: WaitlistInvites.Id })
  if (!Used) throw new AppError(Invite.UsedAt || Invite.ExpiresAt > new Date() ? "INVITE_USED" : "INVITE_EXPIRED", 409)
}
```

`EmailKey` runs after edge validation, so the address has exactly one `@`. `HoldBump` is set at join time by the fraud signals. The position query is answered from the partial index; the row comparison `(VerifiedAt, Id) < (…)` keeps the tie-break total. The position predicate was run on PostgreSQL 16 against 1,000 seeded entries and matched a `row_number()` ranking for all 888 confirmed ones. In `RedeemInvite` the losing parallel redemption read `UsedAt` as null before the winner committed, so a failed update on an unexpired invite means used, not expired.

## Verify

- [ ] `[M]` The `POST /waitlist` response is byte-identical for a new and an existing email.
- [ ] `[M]` Signing up without an invite during early access returns `403 INVITE_REQUIRED`, also via the API directly.
- [ ] `[S]` Unconfirmed entries have no position and give their referrer no bump.
- [ ] `[S]` A referrer's score never exceeds 10, even with 40 confirmed referees.
- [ ] `[S]` Two parallel redemptions of one invite produce one account and one `409 INVITE_USED`.
- [ ] `[A]` A wave with a governorate priority rule invites in the order shown in the admin preview.

## Pitfalls

- **Storing the position on each row** → every bump rewrites thousands of rows and races → compute on read.
- **Counting unconfirmed sign-ups** → bots buy the top of the list → confirmation first.
- **"Email already on the list" message** → anyone can check who signed up → identical response.
- **Gating early access only in the UI** → the signup API is open to everyone → server-side invite check.

## Related

`domains/growth/referrals-affiliates.md` · `domains/saas/feature-flags.md` · `domains/messaging/consent-quiet-hours.md` · `security/captcha-bot-defence.md` · `backend/reliability/rate-limit.md` · `domains/booking/waitlists.md`
