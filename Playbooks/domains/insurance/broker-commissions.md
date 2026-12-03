# Insurance broker commissions

- **Situation:** an insurance brokerage (وسيط تامين) or agency earning commission from insurers on the policies it places, rates per insurer and line of business (motor, medical, property), sub-agents and producers sharing it, commission on installments, endorsements and cancellations (استرداد العمولة), "the insurer's commission statement doesn't match ours".
- **Skip when:** real-estate broker commissions (`domains/real-estate/broker-commissions.md`, whose ledger this file reuses); marketplace fees (`domains/marketplace/commissions.md`); a flat referral fee with no premium link.
- **Decision:** the commission rate is snapshotted on the policy from dated `CommissionRates` (insurer, line of business, product) and applied only to **collected net premium**, never to taxes, stamp duty or fees; after every premium receipt, refund, endorsement or cancellation one function recomputes the policy's cumulative earned commission as `floor(CollectedNet × RateBps / 10000)` and writes the difference from what was already entered as one append-only `CommissionEntries` row, so clawbacks are negative entries and rounding never drifts. Rates, sub-agent shares and caps are the agreements' and the owner's; regulatory caps or conditions are dated rows the owner's lawyer confirms. The cumulative rule, append-only entries and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few insurers, one rate each, commission entered when the premium is paid in full |
| Standard | Rates per line and insurer, installments, endorsements, sub-agent shares, insurer statement matching |
| Advanced | Volume overrides and bonuses by year-end production, withholding tax per payout, thousands of producers |

## Rules

### Minimum — always, never cut

- `CommissionRates(TenantId, InsurerId, LineOfBusiness, ProductCode, RateBps, ValidFrom, ValidTo, Source)` with non-overlapping ranges; the rate in force on the policy's inception date is copied to `Policies.CommissionRateBps` at issue. A missing rate → `409 COMMISSION_RATE_MISSING`, never zero.
- Base is net premium only: the `NetMinor` part of collected installments (`domains/insurance/premium-installments.md`), minus net refunded. Charges are never in the base.
- Earned is cumulative: `Target = floor(CollectedNet × RateBps / 10000)`; the new entry is `Target − SUM(entries already written for this policy)`, zero → no row. Rounding therefore never adds up across installments.
- `CommissionEntries(TenantId, PartyId, PolicyId, AmountMinor, ReferenceType ('Earned','Clawback','Adjustment','Payout'), SourceType, SourceId, CreatedAt)` (the broker ledger of `domains/real-estate/broker-commissions.md`, with `PolicyId` where it has `ContractId`), never updated or deleted, unique `(TenantId, PolicyId, PartyId, SourceType, SourceId)` so a replayed receipt writes nothing.
- The recompute locks the policy row (tenant in the `WHERE`) so two receipts on one policy cannot read the same "already entered" total.
- A producer sees only his own entries and policies; another producer's or tenant's policy id → `404`.

### Standard — adds

- Sub-agent and producer shares: `CommissionShares(TenantId, PolicyId, PartyId, ShareBps, IsLead)` summing to 10,000 with exactly one lead, snapshotted at issue; each share's target is computed cumulatively from the policy's target, with the remainder on the lead party, so shares always sum to the policy's entries.
- Endorsements: the movement's collected net changes the base like any receipt; the rate stays the policy's snapshot unless the agreement says new business rate applies to additions.
- Cancellation or return premium: refunded net lowers `CollectedNet`, the recompute writes a negative `Clawback` entry. A negative party balance is netted against the next payout, never taken from another party (`domains/real-estate/broker-commissions.md`).
- Unpaid premium never earns: a lapsed installment policy earns only on what was collected.
- Insurer statements are imported (`backend/files/idempotent-imports.md`) and matched per policy and period against our entries; differences go to a review list with both values, never auto-adjusted.
- Payouts consume party balances (`domains/fintech/payouts.md`); a `Payout` entry is negative.

### Advanced — adds

- Withholding tax on commission payouts at the dated rate the accountant enters (`domains/accounting/withholding-tax-egypt.md`); VAT treatment of brokerage fees confirmed by the accountant.
- Year-end production bonuses as `Adjustment` entries computed at period close, never by rewriting the year's entries.
- Commission revenue posts to the books through `domains/accounting/general-ledger.md`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Net 10,000.00 at 1,500 bps over 4 installments of 2,500.00 net | 375.00 per collected installment; 1,500.00 in total |
| Net 10,000.01 at 1,250 bps | Cumulative floor gives 1,250.00 in total; no per-installment rounding leftovers |
| Installment 1 is 4,850.75 of which 2,350.75 is stamp duty and fees | Base for that receipt is 2,500.00 only |
| Insurer cancels after collecting 5,000.00 net at 1,500 bps (750.00 earned), refunds 2,000.00 net | Collected net 3,000.00: target 450.00; a `Clawback` entry of −300.00 |
| 1,500 bps on 3,333.33 collected, sub-agent 3,333 bps, lead the rest | Policy target 499.99; sub-agent 166.64, lead 333.35; entries sum to 499.99 |
| Rate changed on 1 July for motor | Policies incepting before keep their snapshot; renewals after 1 July use the new rate |
| Rate typed as 150 % (15,000 bps) or a negative rate | `400 VALIDATION_FAILED` at the edge (0–10,000 bps); the owner may set a lower cap row |
| Producer requests another producer's policy commissions | `404 POLICY_NOT_FOUND`; amounts never shown |
| Insurer statement shows 374.99 where we show 375.00 | Listed as a difference with both values; the owner decides; no automatic entry |
| Old policies imported with commission already paid | One `Adjustment` entry equal to the paid amount; later receipts recompute from the new cumulative rule |
| Data at 100×: 1M policies, monthly producer statements | Entries indexed `(TenantId, PartyId, CreatedAt)`; statements read one period by range, keyset paged; balances from a cached row updated with each entry |
| Twice / parallel: the same receipt event delivered twice | Unique `(TenantId, PolicyId, PartyId, SourceType, SourceId)`: the second insert does nothing |
| Twice / parallel: two receipts for one policy at the same moment | Policy row lock serialises the recomputes; each writes only its difference |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SyncCommission(Tx: TTx, TenantId: string, PolicyId: string, SourceType: string, SourceId: string) {
  const [P] = await Tx.select({ RateBps: Policies.CommissionRateBps }).from(Policies)
    .where(and(eq(Policies.TenantId, TenantId), eq(Policies.Id, PolicyId))).for("update")
  if (!P) throw new AppError("POLICY_NOT_FOUND", 404)
  const [Base] = await Tx.select({ Net: sql<string>`COALESCE(SUM(${PremiumNetMovements.NetMinor}), 0)::text` }).from(PremiumNetMovements)
    .where(and(eq(PremiumNetMovements.TenantId, TenantId), eq(PremiumNetMovements.PolicyId, PolicyId)))
  const Shares = await Tx.select({ PartyId: CommissionShares.PartyId, ShareBps: CommissionShares.ShareBps, IsLead: CommissionShares.IsLead }).from(CommissionShares)
    .where(and(eq(CommissionShares.TenantId, TenantId), eq(CommissionShares.PolicyId, PolicyId)))
  const Done = await Tx.select({ PartyId: CommissionEntries.PartyId, Sum: sql<string>`COALESCE(SUM(${CommissionEntries.AmountMinor}), 0)::text` }).from(CommissionEntries)
    .where(and(eq(CommissionEntries.TenantId, TenantId), eq(CommissionEntries.PolicyId, PolicyId), inArray(CommissionEntries.ReferenceType, ["Earned", "Clawback", "Adjustment"])))
    .groupBy(CommissionEntries.PartyId)
  const DoneBy = new Map(Done.map((D) => [D.PartyId, BigInt(D.Sum)]))
  const Collected = BigInt(Base.Net)
  const Target = (Collected > 0n ? Collected : 0n) * BigInt(P.RateBps) / 10_000n
  const Lead = Shares.find((S) => S.IsLead)
  if (!Lead) throw new AppError("COMMISSION_SHARES_MISSING", 409)
  const Others = Shares.filter((S) => !S.IsLead).map((S) => ({ PartyId: S.PartyId, Target: Target * BigInt(S.ShareBps) / 10_000n }))
  const Targets = [...Others, { PartyId: Lead.PartyId, Target: Target - Others.reduce((A, O) => A + O.Target, 0n) }]
  const Rows = Targets.map((T) => ({ PartyId: T.PartyId, Delta: T.Target - (DoneBy.get(T.PartyId) ?? 0n) })).filter((R) => R.Delta !== 0n)
  if (Rows.length) await Tx.insert(CommissionEntries).values(Rows.map((R) => ({ TenantId, PartyId: R.PartyId, PolicyId, AmountMinor: R.Delta,
    ReferenceType: R.Delta > 0n ? "Earned" : "Clawback", SourceType, SourceId }))).onConflictDoNothing()
  return Rows
}
```

`PremiumNetMovements` holds one signed row per net amount collected or refunded (written by the allocation and refund code with the receipt or refund id), so the base is a sum, not a guess. The recompute runs in the same transaction as the receipt or refund that changed it. A policy with no sub-agent has one lead share of 10,000 bps. Shares and sums are read once per policy, never per party, and all differences go in one insert.

Other stacks: the same cumulative recompute; avoid per-receipt percentages rounded and summed.

## Verify

- [ ] `[M]` After any sequence of receipts, refunds and endorsements, the policy's entries sum to `floor(CollectedNet × RateBps / 10000)`.
- [ ] `[M]` Stamp duty and fees never change commission.
- [ ] `[M]` Replaying a receipt event writes no second entry.
- [ ] `[S]` Shares always sum to the policy's entries, remainder on the lead party; a policy with three parties runs a fixed number of queries.
- [ ] `[S]` An insurer statement import run twice yields the same difference list.
- [ ] `[A]` Withholding per payout equals the dated rate on the gross payout, rounded once.

## Pitfalls

- **Commission on gross premium** → paying commission on taxes and stamp duty → net base only.
- **Commission on written premium at issue** → paid on premium never collected → collected base.
- **Deleting entries on cancellation** → statements and payouts no longer reconcile → negative entry.
- **Percent per installment rounded each time** → totals off by piasters after twelve installments → cumulative recompute.

## Related

`domains/real-estate/broker-commissions.md` · `domains/insurance/premium-installments.md` · `domains/insurance/renewals-endorsements.md` · `domains/fintech/payouts.md` · `domains/accounting/withholding-tax-egypt.md` · `backend/data/money.md`
