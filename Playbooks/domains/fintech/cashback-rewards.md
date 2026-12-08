# Cashback rewards in a wallet

- **Situation:** real-money cashback into the customer's wallet for paying merchants or bills ("استرد ٥٪ كاش باك"), campaigns with a budget, per-transaction and monthly caps, merchant-funded vs platform-funded cashback, cashback pending until the purchase can no longer be refunded, clawback after a refund, "الكاش باك منزلش", people farming cashback with fake purchases or several accounts.
- **Skip when:** points that convert to discounts later (`domains/commerce/loyalty-points.md`); credit usable only in one store (`domains/commerce/store-credit.md`); referral bonuses (`domains/growth/referrals-affiliates.md`).
- **Decision:** cashback is computed once per qualifying payment by a pure function (rate in basis points, floored to the piaster, capped per transaction, per identity per month and by the campaign's remaining budget, each cap consumed atomically in the payment's transaction), recorded as a `CashbackGrants` row unique per payment and campaign and posted as `Pending`, released to the wallet only after the purchase's refund window, and reversed proportionally by journal when the purchase is refunded. Campaign terms, caps and funding are the owner's (and the merchant's, when merchant-funded); the accounting and VAT treatment of cashback are dated rows confirmed by the accountant; names and codes the project uses win, while integer arithmetic, atomic caps, identity-level limits and balanced journals stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One platform campaign, flat rate, credited after a fixed delay |
| Standard | Several campaigns, caps, budgets, pending period, clawback on refund, merchant-funded campaigns |
| Advanced | Targeted campaigns by segment, tiered rates, real-time budget pacing, fraud scoring of earners |

## Rules

### Minimum — always, never cut

- `CashbackCampaigns (Id, TenantId, FundedBy, MerchantId, RateBps, MinTxnMinor, MaxPerTxnMinor, MaxPerIdentityMonthMinor, BudgetMinor, SpentMinor, StartsAt, EndsAt, EligibleKinds, PendingDays, Version)` with `CHECK ("SpentMinor" <= "BudgetMinor")`.
- Amount = `Txn × RateBps / 10,000` **floored** (never rounded up), then `MIN(MaxPerTxn, identity's monthly remaining, campaign's remaining budget)`; zero means no grant row.
- Caps are consumed in the payment's transaction: campaign by `UPDATE … SET "SpentMinor" = "SpentMinor" + $a WHERE "SpentMinor" + $a <= "BudgetMinor"`, identity month by the conditional upsert of `domains/fintech/p2p-transfer-limits.md` (`Direction = 'Cashback'`). A refused cap leaves the payment untouched; only the cashback is smaller or absent.
- `CashbackGrants (TenantId, CampaignId, PaymentId, IdentityKey, WalletId, AmountMinor, ReversedMinor, Status, ReleaseAt)` unique `(TenantId, PaymentId, CampaignId)`; one campaign per payment (the best by the owner's order), never stacked unless the owner says so.
- Grant journal: Dr `CashbackExpense` (platform) or `MerchantCashbackReceivable` (merchant-funded, recovered in `domains/fintech/merchant-settlement.md`), Cr `CashbackPending`. Release journal: Dr `CashbackPending` Cr `CustomerWallet`, plus the wallet's cached balance (`domains/fintech/wallets.md`).
- Only payments to merchants and billers are eligible; transfers between people, cash-in and top-ups never earn, so money cannot loop to farm cashback.
- A payment where the payer's identity equals the merchant owner's identity earns nothing.

### Standard — adds

- `Pending → Available` by a daily job once `ReleaseAt` (payment business date + `PendingDays`, Cairo days) has passed and the payment is not refunded or disputed; guarded by `WHERE "Status" = 'Pending'`, so a re-run releases nothing twice.
- Refund of a purchase: reversal = `Cashback × RefundedMinor / PaymentGrossMinor` floored, accumulated in `ReversedMinor`, never above the grant. While `Pending`, it only reduces the pending amount (Dr `CashbackPending` Cr the funding account). After release it debits the wallet up to `Available`; any remainder becomes `CashbackClawbackDue`, deducted from the identity's next grants first, never a negative wallet.
- The final refund of a payment reverses exactly what is left (`Amount − ReversedMinor`), so partial refunds that add up to the whole return the whole cashback, no piaster stranded.
- A chargeback on the payment reverses its cashback the same way.
- Campaign edits create a new version with `EffectiveFrom`; payments keep the version they earned under. A campaign whose budget is spent stops granting at once; nothing is pro-rated.
- The app shows pending and available cashback from grant rows, and the reason for zero (cap reached, campaign ended) without revealing other customers' data.

### Advanced — adds

- Budget pacing: a daily budget slice per campaign consumed the same way, so one morning does not exhaust a month's budget.
- Earners with refund rates, many new accounts per device, or merchant collusion signals are scored; high scores move grants to manual review before release.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Payment 333.33 at 5% | 1,666.65 piasters floored to 16.66 |
| Payment 0.99 at 1% | 0.99 piasters → 0; no grant row |
| Customer's monthly cap 100.00, already 95.00, payment earns 20.00 | Grant 5.00; the counter reaches 100.00 |
| Campaign budget has 3.00 left and two payments earn 5.00 each at the same moment | One gets 3.00 (or the owner's all-or-nothing rule: none), the other gets nothing; `SpentMinor` never passes the budget |
| Refund of 100.00 on a 300.00 purchase that earned 15.00, then refund of the remaining 200.00 | First reversal 5.00; second reverses exactly the remaining 10.00 |
| Refund after release, wallet balance 2.00, reversal 5.00 | Wallet debited 2.00; 3.00 recorded as clawback due and taken from the next grants |
| Merchant pays himself from his own wallet to farm cashback | Same identity on both sides: no grant |
| Attacker opens several accounts, splits purchases into many small ones, or loops money through P2P | Monthly cap per identity, per-transaction minimum, P2P and top-ups ineligible; device-linked accounts scored at Advanced |
| Attacker replays a payment confirmation, or a merchant refunds and re-charges the same purchase | Unique `(TenantId, PaymentId, CampaignId)`: one grant per payment; the refund reverses the first grant before the new payment earns |
| Customer requests another customer's or tenant's grant id | `404 CASHBACK_NOT_FOUND`; lookups filter `TenantId` and the customer |
| Data at 100×: 2M grants a day, release job over 20M pending rows | Release reads a partial index `(ReleaseAt) WHERE "Status" = 'Pending'` in pages of 1,000, one short transaction each; campaign budget row is the hot spot, so busy campaigns use daily slices |
| Twice / parallel: the release job runs on two workers | Guarded `Pending → Available` update: each grant credited once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function CashbackFor(TxnMinor: bigint, C: { RateBps: bigint; MinTxnMinor: bigint; MaxPerTxnMinor: bigint }, IdentityRoomMinor: bigint, BudgetRoomMinor: bigint) {
  if (TxnMinor < C.MinTxnMinor) return 0n
  let Amount = (TxnMinor * C.RateBps) / 10_000n
  for (const Cap of [C.MaxPerTxnMinor, IdentityRoomMinor, BudgetRoomMinor]) if (Amount > Cap) Amount = Cap
  return Amount > 0n ? Amount : 0n
}

export const ReversalFor = (Grant: bigint, AlreadyReversed: bigint, RefundedMinor: bigint, RefundedSoFarMinor: bigint, GrossMinor: bigint) =>
  RefundedSoFarMinor + RefundedMinor >= GrossMinor
    ? Grant - AlreadyReversed
    : (Grant * (RefundedSoFarMinor + RefundedMinor)) / GrossMinor - AlreadyReversed

export async function ConsumeBudget(Tx: TTx, TenantId: string, CampaignId: string, Amount: bigint) {
  if (Amount <= 0n) return false
  const Rows = await Tx.update(CashbackCampaigns).set({ SpentMinor: sql`${CashbackCampaigns.SpentMinor} + ${Amount}` })
    .where(and(eq(CashbackCampaigns.Id, CampaignId), eq(CashbackCampaigns.TenantId, TenantId), sql`${CashbackCampaigns.SpentMinor} + ${Amount} <= ${CashbackCampaigns.BudgetMinor}`))
    .returning({ Id: CashbackCampaigns.Id })
  return Rows.length > 0
}

export async function ConsumeCaps(Tx: TTx, TenantId: string, CampaignId: string, Amount: bigint, IdentityMonth: TLimitCheck) {
  try {
    return await Tx.transaction(async (Sp) => {
      if (!(await ConsumeBudget(Sp, TenantId, CampaignId, Amount))) throw new AppError("CASHBACK_BUDGET_SPENT", 409)
      await ConsumeLimits(Sp, TenantId, Amount, [IdentityMonth])
      return Amount
    })
  } catch (E) {
    if (E instanceof AppError) return 0n
    throw E
  }
}
```

`ReversalFor` computes the cumulative entitlement after this refund and subtracts what was already reversed, so a series of partial refunds never loses or doubles a piaster. The payment transaction reads the campaign's remaining budget, computes `CashbackFor`, then calls `ConsumeCaps`: budget and the identity month row (`ConsumeLimits` of `domains/fintech/p2p-transfer-limits.md`, `Direction: "Cashback"`) share one savepoint, so if either refuses (a race) neither keeps a partial consumption, the payment itself commits, and the grant is 0 rather than retried with a smaller amount, unless the owner wants partial grants. Both pure functions were run on the edge-row figures.

Other stacks: integer floor, caps consumed by conditional updates, cumulative reversal.

## Verify

- [ ] `[M]` No cashback amount is ever rounded up: 1% of 0.99 grants nothing.
- [ ] `[M]` 100 parallel grants on a campaign with budget for 10 leave `SpentMinor <= BudgetMinor`.
- [ ] `[M]` A P2P transfer and a self-payment to one's own merchant earn nothing.
- [ ] `[S]` Three partial refunds summing to the purchase reverse exactly the grant.
- [ ] `[S]` A refund after release with too little balance records clawback due and no negative wallet.
- [ ] `[A]` A daily budget slice stops grants for the day and resumes the next Cairo day.

## Pitfalls

- **Crediting cashback to the wallet at payment time** → refund-and-keep-the-cashback farming → pending until the refund window ends.
- **Reversing each partial refund with its own rounding** → piasters lost or doubled → cumulative entitlement minus already reversed.
- **Budget checked by reading `SpentMinor` then updating** → overspent campaigns → conditional update.
- **Caps per account** → one person with five SIMs gets five caps → identity key.

## Related

`domains/fintech/wallets.md` · `domains/fintech/wallet-double-entry.md` · `domains/fintech/merchant-settlement.md` · `domains/fintech/p2p-transfer-limits.md` · `domains/commerce/loyalty-points.md` · `domains/commerce/store-credit.md` · `domains/fintech/chargebacks.md`
