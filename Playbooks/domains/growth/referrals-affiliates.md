# Referrals and affiliates

- **Situation:** "invite a friend and both get 50 EGP", referral codes and links, influencer or affiliate links with a commission per sale, "the reward was given twice", "he referred himself with a second number", affiliate payouts.
- **Skip when:** a one-off promo code with no referrer (`domains/billing/coupons.md`), or an affiliate network (Impact, Tapfiliate) owns attribution and pays.
- **Decision:** attribution is written once, at signup (or the first order for affiliates), into a `Referrals` row with the reward terms snapshotted, and never changes afterwards; a reward is earned only on a qualifying event (default: the referee's first order delivered and past the return window), written as a ledger row with a unique `(TenantId, ReferralId, RewardKind)` key, and reversed by another ledger row if that order is refunded. Reward amounts, windows and codes are defaults when the project has none; the owner's terms and existing code win. Amounts in integer minor units, tenant filter, idempotent reward writes and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One reward for the referrer, credited as points or a coupon |
| Standard | Rewards for both sides, qualifying event, reversal on refund, fraud checks, referral dashboard |
| Advanced | Affiliates with commission per sale, cookie windows, tiers, monthly payouts |

## Rules

### Minimum — always, never cut

- Generated codes are 8 characters from an unambiguous alphabet (`ABCDEFGHJKLMNPQRSTUVWXYZ23456789`); vanity codes are 4–20 letters or digits; all codes are stored uppercase with unique `(TenantId, Code)` and matched uppercase.
- Unknown, expired or other-tenant code → `404 REFERRAL_CODE_NOT_FOUND` with the same body; code lookups are rate-limited per IP (10/min).
- A user can be referred once: unique `(TenantId, RefereeId)` on `Referrals`; a code applied after the referee's first order → `409 REFERRAL_TOO_LATE`.
- The referee is always the signed-in user (`Ctx.UserId`), never an id from the body. Self-referral (same user, or the referee's verified phone or national ID equals the referrer's) → `400 REFERRAL_SELF`.
- Rewards are ledger rows (`domains/commerce/loyalty-points.md` for points, `domains/fintech/wallets.md` for money), never a field incremented in app code.

### Standard — adds

- The qualifying event is processed by an idempotent job; the reward insert uses `onConflictDoNothing` on `(TenantId, ReferralId, RewardKind)`.
- Reward terms (`RewardMinor`, `Currency`, `QualifyRule`) are copied onto the `Referrals` row at attribution; a later campaign change does not alter pending referrals.
- Refund or cancellation of the qualifying order inside the window writes a reversal row (`Kind = 'Reversal'`, same reference); a referrer's money balance may go negative and is netted from future rewards or payouts, never silently ignored.
- Fraud signals (same device id, same payment card fingerprint, same delivery address as the referrer, more than 20 referrals a day) put the reward in `Held` for review instead of `Granted`.
- Monthly cap per referrer (default 50 rewarded referrals); beyond it rewards are `Held`.
- The "my referrals" screen shows referees masked (first name, last 2 phone digits), never their contact data.

### Advanced — adds

- Affiliates: the `ref` parameter is stored server-side in a first-party cookie for 30 days (last click wins), copied to the order at checkout; commission is a per-order row computed from the order's net amount after discount and before VAT.
- Commission becomes payable after the return window and is paid through `domains/fintech/payouts.md`; a refund after payout creates a negative row netted in the next run.
- Affiliate statements are tenant- and affiliate-scoped; an affiliate never sees order ids or customer data, only dates, amounts and status.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Code `ab12cd34` typed in lowercase, or with leading/trailing spaces | Trimmed and uppercased at the edge; matched; anything other than 4–20 letters or digits → `400 VALIDATION_FAILED` with `Details: [{ Field: "Code" }]`, no lookup |
| Code from tenant A entered on tenant B's signup | `404 REFERRAL_CODE_NOT_FOUND`; identical to a code that never existed |
| User enters their own code, or a second account with their own national ID | `400 REFERRAL_SELF`; no `Referrals` row |
| Code applied after the referee already ordered | `409 REFERRAL_TOO_LATE`; attribution unchanged |
| Referee's first order is delivered, then refunded on day 5 of a 14-day window | Reward stays `Pending` until the window ends, so it is never granted; no reversal needed |
| Refund after the reward was granted (late return approved by staff) | Reversal ledger row; referrer balance may go to −5000 piasters and is netted from the next reward or payout |
| Campaign reward changed from 50 EGP to 30 EGP while referrals are pending | Pending referrals pay 50 EGP (snapshot); new ones pay 30 EGP |
| Script tries 10,000 codes from one IP | After 10 lookups per minute → `429`; codes stay unguessable at 32^8 combinations |
| Referrer is banned or deleted before the reward | Reward goes to `Held`; nothing is credited to an inactive account |
| Data at 100×: an influencer with 200k referees, 1M referrals per tenant | Dashboard reads daily counters per referrer, not `COUNT(*)`; list keyset-paged on `(TenantId, ReferrerId, CreatedAt, Id)` |
| Twice / parallel: the "order delivered" webhook arrives twice, or two first orders complete at once | Unique `(TenantId, ReferralId, RewardKind)`: one reward row, the second insert does nothing |
| Old referrals created before the snapshot columns existed | Migration fills the terms from the campaign active at their `CreatedAt`; rows with no campaign are `Held` for the owner to decide |

## Example — Standard, Bun + Hono + Drizzle

```ts
const CodeSchema = z.string().trim().toUpperCase().regex(/^[A-Z0-9]{4,20}$/)

export async function ApplyReferral(Ctx: TCtx, Input: unknown) {
  const Code = CodeSchema.parse(Input)
  const RefereeId = Ctx.UserId
  return Db.transaction(async (Tx) => {
    const [Owner] = await Tx.select({ UserId: ReferralCodes.UserId, CampaignId: ReferralCodes.CampaignId }).from(ReferralCodes)
      .where(and(ForTenant(ReferralCodes), eq(ReferralCodes.Code, Code), eq(ReferralCodes.Active, true)))
    if (!Owner) throw new AppError("REFERRAL_CODE_NOT_FOUND", 404)
    if (Owner.UserId === RefereeId || await SharesIdentity(Tx, Owner.UserId, RefereeId)) throw new AppError("REFERRAL_SELF", 400)
    const [HasOrder] = await Tx.select({ Id: Orders.Id }).from(Orders).where(and(ForTenant(Orders), eq(Orders.CustomerId, RefereeId))).limit(1)
    if (HasOrder) throw new AppError("REFERRAL_TOO_LATE", 409)
    const Terms = await ActiveTerms(Tx, Owner.CampaignId)
    const [Row] = await Tx.insert(Referrals).values({
      TenantId: Ctx.TenantId, ReferrerId: Owner.UserId, RefereeId, Code, Status: "Pending",
      RewardMinor: Terms.RewardMinor, Currency: Terms.Currency, ReturnWindowDays: Terms.ReturnWindowDays,
    }).onConflictDoNothing({ target: [Referrals.TenantId, Referrals.RefereeId] }).returning({ Id: Referrals.Id })
    if (!Row) throw new AppError("REFERRAL_ALREADY_APPLIED", 409)
    return Row
  })
}

export async function GrantReferralReward(TenantId: string, ReferralId: string) {
  await Db.transaction(async (Tx) => {
    const [Ref] = await Tx.update(Referrals).set({ Status: "Granted", GrantedAt: sql`now()` })
      .where(and(eq(Referrals.Id, ReferralId), eq(Referrals.TenantId, TenantId), eq(Referrals.Status, "Qualified")))
      .returning({ ReferrerId: Referrals.ReferrerId, RewardMinor: Referrals.RewardMinor, Currency: Referrals.Currency })
    if (!Ref) return
    const [Reward] = await Tx.insert(ReferralRewards).values({ TenantId, ReferralId, RewardKind: "Referrer", UserId: Ref.ReferrerId, AmountMinor: Ref.RewardMinor, Currency: Ref.Currency })
      .onConflictDoNothing({ target: [ReferralRewards.TenantId, ReferralRewards.ReferralId, ReferralRewards.RewardKind] })
      .returning({ Id: ReferralRewards.Id })
    if (!Reward) return
    await CreditWallet(Tx, { TenantId, UserId: Ref.ReferrerId, AmountMinor: Ref.RewardMinor, Currency: Ref.Currency, Reference: `Referral:${ReferralId}` })
  })
}
```

The job that flips `Pending → Qualified` runs after the return window from the order's delivery time and qualifies only the referee's first order if it was created after the `Referrals` row, so an order racing `ApplyReferral` never qualifies; `GrantReferralReward` is guarded on status, so a replayed job finds no `Qualified` row and does nothing; the wallet is credited only when the reward row was inserted, and `CreditWallet` dedupes on its reference too.

Other stacks: the same unique keys in Prisma (`@@unique`) or Laravel migrations; affiliate cookies set by the backend, not by a client script.

## Verify

- [ ] `[M]` Applying the same code twice for one user gives one row; the second call is `409 REFERRAL_ALREADY_APPLIED`.
- [ ] `[M]` Another tenant's code returns `404` with the same body as a random code.
- [ ] `[S]` Replaying the qualifying event 5 times credits the referrer once.
- [ ] `[S]` A refund after grant writes one reversal row and the balance reflects it.
- [ ] `[A]` An affiliate statement contains no customer name, phone or order id.

## Pitfalls

- **Reward on signup** → fake accounts farm rewards → reward on a delivered, unreturned first order.
- **Reading today's campaign terms at grant time** → referrers paid amounts they were never promised → snapshot at attribution.
- **Sequential or name-based codes** → enumeration and stolen attribution → random codes plus rate limit.
- **`ReferralCount++` on the user row from app code** → lost updates and drift → count rows or atomic counters.

## Related

`domains/commerce/loyalty-points.md` · `domains/fintech/wallets.md` · `domains/fintech/payouts.md` · `domains/billing/coupons.md` · `backend/reliability/idempotency.md` · `backend/reliability/rate-limit.md` · `backend/data/money.md`
