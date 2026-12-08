# Broker commissions

- **Situation:** commissions (عمولة) for brokers, brokerages and in-house sales agents on unit sales or rentals: split between several parties, team-leader overrides, paid in tranches as the buyer pays, clawback (استرجاع العمولة) when the contract is cancelled, "مين جاب العميل ده".
- **Skip when:** a flat referral bonus with no split, no tranches and no cancellation risk: one payout row is enough (`domains/fintech/payouts.md`).
- **Decision:** a commission is computed once at contract signing from a snapshotted rule on the net unit price (excluding maintenance deposit and fees), split into shares in basis points that sum to 10,000, and released in tranches when collection milestones clear; every movement is an append-only `CommissionEntries` row in the broker's ledger, so a clawback is a negative entry netted against future payouts, never a deleted or edited row. Rates, splits, milestones and clawback windows the owner or the broker agreement states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Few agents, one rate, paid manually after the contract |
| Standard | External brokerages, split shares, tranches by collection, clawback |
| Advanced | Broker portal with lead registration, tiered rates by volume, withholding tax and payouts at volume |

## Rules

### Minimum — always, never cut

- Commission base is the contract's net price (`PriceMinor` of the signed version, without maintenance deposit, club fees or transfer fees), in piasters; rate in bps; integer math (`backend/data/money.md`).
- The rule used (rate, base type, split, milestones) is snapshotted on the `Commissions` row at signing. Changing the rule table never changes a signed deal.
- `Commissions (TenantId, ContractId, BaseMinor, RateBps, TotalMinor, Status)` unique on `ContractId` per commission type, so a re-run of the signing event never creates a second one.
- Every query is tenant-filtered; a broker sees only his own shares and entries.

### Standard — adds

- `CommissionShares (CommissionId, PartyId, ShareBps, AmountMinor)`: each share an integer 1–10,000 bps, at most 10 distinct parties (`400 VALIDATION_FAILED` on `Shares`), `SUM(ShareBps) = 10000` checked at the edge (400) and by the writing transaction; the rounding remainder goes to the party the agreement names, else the lead broker, so shares sum exactly to `TotalMinor`.
- Tranches: `CommissionTranches (TenantId, ContractId, ShareId, PartyId, TrancheNo, MilestoneBps, AmountMinor, Status, PayableAt)`, e.g. 50% when the down payment clears, 50% when 20% of the price is collected. A job (or the payment-cleared event) moves a tranche `Pending → Payable` when cleared collections reach its milestone, by a guarded `UPDATE … WHERE "Status" = 'Pending' RETURNING`; the `+` entry is written only for returned rows, so two events never pay a tranche twice; unique `(TenantId, ShareId, TrancheNo)`.
- Payable tranches write a `+` entry to the party's `CommissionEntries`; payouts consume the balance (`domains/fintech/payouts.md`).
- Clawback on cancellation (from the `ContractCancelled` event, `domains/real-estate/contracts.md`): `Pending` tranches become `Void`; already paid amounts within the clawback window become a `−` entry with `ReferenceType = 'Clawback'`, unique per `(TenantId, ShareId, ContractId)`. The balance may go negative and is netted from the next payout; it is never deducted from another broker.
- A price amendment writes an `Adjustment` entry for the difference per share; the original entries stay.
- Lead protection: `LeadRegistrations (ProjectId, ClientPhoneE164, BrokerId, ExpiresAt)` with a partial unique index on active `(TenantId, ProjectId, ClientPhoneE164)`; the earliest valid registration owns the deal.

### Advanced — adds

- Withholding tax on commissions at the rate the owner's accountant states, as its own entry, with a certificate per payout period.
- Tiered rates by quarterly volume are computed at quarter close as an `Adjustment` entry, never by rewriting the quarter's deals.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Price 8,000,000.00, rate 2.5%, split 60/40 with a remainder | Total 200,000.00; 120,000.00 and 80,000.00; any odd piaster to the named party |
| Shares submitted as 50% + 30% + 19.99% | `400 SHARES_MUST_SUM_100` |
| Contract cancelled before any tranche is payable | All tranches `Void`; no entries; nothing to claw back |
| Contract cancelled after 120,000 paid out, broker balance 0 | `−120,000.00` entry; balance negative; next payout withholds until recovered |
| Cancellation outside the agreement's clawback window | No clawback entry; pending tranches still void |
| Down payment cheque bounces after tranche 1 became payable | Tranche reverts to `Pending` with a `−` entry if it was not yet paid out; if paid, treated as clawback |
| Two brokers register the same client phone for the same project | First insert wins on the partial unique index; second gets `409 LEAD_ALREADY_REGISTERED` with the expiry date |
| Phone typed as `01012345678` and `+201012345678` | Normalised to E.164 before the uniqueness check |
| Broker leaves the company | Earned tranches stay payable to him; his `PartyId` is deactivated for new deals only |
| Data at 100×: 5,000 deals a month, 4 shares each, milestone checks | Milestones evaluated on the payment-cleared event per contract through index `("TenantId", "ContractId", "Status")`, not by scanning all deals; broker balance is `SUM` over index `("TenantId", "PartyId")` or a cached balance row |
| Broker requests another broker's share or entry id | Query filters by tenant and his `PartyId`: `404`, never the other broker's amounts |
| Shares sent as `[15000, -5000]` | Sum is 10,000 but a share is out of range: `400 VALIDATION_FAILED` (`invalid_value` on `Shares`) |
| Twice / parallel: the cancellation event delivered twice | Unique `(TenantId, ShareId, ContractId)` on clawback entries: one negative entry per share |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function SplitCommission(Total: bigint, Shares: { PartyId: string; ShareBps: number; TakesRemainder: boolean }[]) {
  const ValidShare = (X: { ShareBps: number }) => Number.isInteger(X.ShareBps) && X.ShareBps >= 1 && X.ShareBps <= 10_000
  if (Shares.length === 0 || Shares.length > 10 || !Shares.every(ValidShare) || new Set(Shares.map((X) => X.PartyId)).size !== Shares.length) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Shares", Code: "invalid_value" }])
  if (Shares.reduce((S, X) => S + X.ShareBps, 0) !== 10_000) throw new AppError("SHARES_MUST_SUM_100", 400)
  const Rows = Shares.map((S) => ({ PartyId: S.PartyId, ShareBps: S.ShareBps, AmountMinor: (Total * BigInt(S.ShareBps)) / 10_000n }))
  const Left = Total - Rows.reduce((S, R) => S + R.AmountMinor, 0n)
  const Target = Shares.findIndex((S) => S.TakesRemainder)
  Rows[Target === -1 ? 0 : Target].AmountMinor += Left
  return Rows
}

export async function ClawBack(Tx: TTx, TenantId: string, ContractId: string) {
  await Tx.update(CommissionTranches).set({ Status: "Void" })
    .where(and(eq(CommissionTranches.TenantId, TenantId), eq(CommissionTranches.ContractId, ContractId), eq(CommissionTranches.Status, "Pending")))
  await Tx.execute(sql`
    INSERT INTO "CommissionEntries" ("TenantId", "PartyId", "ShareId", "ContractId", "AmountMinor", "ReferenceType")
    SELECT T."TenantId", T."PartyId", T."ShareId", T."ContractId", -SUM(T."AmountMinor"), 'Clawback'
    FROM "CommissionTranches" T
    WHERE T."TenantId" = ${TenantId} AND T."ContractId" = ${ContractId} AND T."Status" IN ('Payable', 'Paid') AND T."PayableAt" >= now() - interval '180 days'
    GROUP BY T."TenantId", T."PartyId", T."ShareId", T."ContractId"
    ON CONFLICT ("TenantId", "ShareId", "ContractId") WHERE "ReferenceType" = 'Clawback' DO NOTHING`)
}
```

The 180-day window stands for the agreement's value, read from the snapshot in real code.

## Verify

- [ ] `[M]` Changing the rate table leaves signed commissions unchanged.
- [ ] `[S]` Shares always sum to `TotalMinor` for awkward totals and splits.
- [ ] `[S]` Cancelling a contract twice creates one clawback entry per share.
- [ ] `[S]` A negative broker balance blocks payouts until recovered.
- [ ] `[A]` Withholding entries per payout equal the stated rate on the gross, rounded once.

## Pitfalls

- **Commission on the gross including maintenance deposit** → overpaid brokers → net price base.
- **Deleting paid commission rows on cancellation** → payouts no longer reconcile → negative entry.
- **Paying on contract signing when the down payment is a cheque** → paid on money never received → milestones on cleared collections.
- **Shares as percentages in floats** → totals off by a piaster → bps and a remainder row.

## Related

`domains/fintech/payouts.md` · `domains/fintech/wallets.md` · `domains/real-estate/contracts.md` · `domains/real-estate/payment-plans.md` · `backend/data/money.md` · `backend/reliability/idempotency.md`
