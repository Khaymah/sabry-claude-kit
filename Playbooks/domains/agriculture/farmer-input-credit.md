# Farmer input credit

- **Situation:** an agricultural company, cooperative, contract-farming buyer or input dealer gives farmers seeds, fertiliser and pesticides on credit (على الحساب / آجل لحد الحصاد) and recovers it from the crop they deliver, a credit limit by contracted area, "the farmer sold his crop to another trader", subsidised fertiliser quotas per feddan, a price change after issue, statements for farmers who sign with a thumbprint.
- **Skip when:** inputs are sold for cash only (POS); cash microloans to farmers (`domains/fintech/microfinance-loans.md`). Weighing and paying for the crop: `domains/agriculture/weighbridge-trading.md`.
- **Decision:** each farmer has a season credit row (limit from contracted area × a dated per-feddan input package, approved by a second person) and an append-only receivable ledger; issuing inputs on credit takes stock out through the stock ledger and raises the used credit with one guarded update that cannot pass the limit, at a credit price fixed on the issue line; recovery happens when the crop is settled, by allocating up to the contract's maximum share of the settlement to the oldest open issues first, and whatever is unpaid at season end rolls into the next season as an overdue balance, never silently written off. Markups, late charges and subsidised quotas are dated rows the owner's accountant and legal or sharia adviser confirm; codes and names are defaults when the project has none.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One store, a list of farmers with limits, issues on credit, manual repayment |
| Standard | Contract farming: limits from area, recovery from weighbridge settlements, statements, season roll-over |
| Advanced | Several stores and seasons, guarantors and farmer groups, subsidised quotas, field agents with offline issue vouchers |

## Rules

### Minimum — always, never cut

- `FarmerSeasonCredit(TenantId, FarmerId, SeasonId, LimitMinor, UsedMinor, CHECK (0 <= "UsedMinor" AND "UsedMinor" <= "LimitMinor"), ApprovedBy, Version)`, one row per farmer and season (primary key).
- `CreditIssues(Id, TenantId, FarmerId, SeasonId, BranchId, IssuedOn, TotalMinor, OpenMinor, Status: Open | Paid | Returned, VoucherNo, SignatureFileId)` with lines `(ProductId, Quantity, UnitCashPriceMinor, UnitCreditPriceMinor)`: the credit price is fixed on the line at issue and never re-read from today's price list.
- Issue is one transaction: guarded `UPDATE "FarmerSeasonCredit" SET "UsedMinor" = "UsedMinor" + $total WHERE … AND "UsedMinor" + $total <= "LimitMinor" RETURNING` (no row → `409 CREDIT_LIMIT_EXCEEDED`), the issue rows, and `MoveStock(Reason = "Sale", ReferenceType = "CreditIssue")` per line (`domains/inventory/stock-ledger.md`).
- Receivable entries are append-only rows (`FarmerLedger(Id, TenantId, FarmerId, SeasonId, AmountMinor signed, Kind: Issue | Recovery | Payment | Return | LateCharge | RollOver | WriteOff, ReferenceType, ReferenceId)`) unique `(TenantId, ReferenceType, ReferenceId, Kind)`; balances come from them (`backend/data/money.md`).
- Farmers are identified by national ID (keyed hash unique per tenant, `domains/egypt/national-id.md`), so one farmer cannot hold two credit accounts; every query filters `TenantId` and the user's branches; a farmer, issue or season id outside them → `404`.
- Limit changes need a second person (`backend/workflows/approvals.md`); the field agent who issues cannot approve their own farmer's limit.

### Standard — adds

- Limit = contracted area (sahm, from `domains/agriculture/crop-cycles.md`) × the season's `InputPackages(CropId, SeasonId, PerFeddanMinor, EffectiveFrom)` ÷ 576, rounded down; area changes recompute only by an approved edit.
- Recovery at settlement (`weighbridge-trading.md`): from each crop settlement, deduct up to `MaxRecoveryBps` of its amount (contract value; default 10,000 = all), allocated to open issues oldest first; each allocation is a `Recovery` ledger row and a decrement of `OpenMinor` by a guarded update; `UsedMinor` of the season holding the issue falls by the recovered amount so the limit frees up. A `SettlementRecoveries(TenantId, SettlementId, RecoveredMinor)` row inserted first makes each settlement recover once.
- Returns of unused, sealed inputs within the season reverse at the issue line's credit price, with a `Return` stock movement into the batch they came from (`domains/inventory/batches-expiry.md` for seeds and pesticides).
- Late charges only if the signed contract provides them, from dated `CreditTerms` rows; no compounding by default; a Murabaha-style fixed markup is set on the issue line and not changed afterwards.
- Season close: open issues move to the new season (`SeasonId` changed, with `RollOver` ledger rows out of the old season and into the new one), flagged overdue, and their open amount is added to the new season's `UsedMinor`; write-off needs the owner's approval and a reason, and is a ledger row.
- Statements in Arabic per season: issues, recoveries, payments, balance; a short SMS summary because many farmers do not read long documents; issue vouchers carry a signature or thumbprint image.
- Side-selling suspicion (contracted area delivered far below the expected yield) is a report for the field team, never an automatic penalty.

### Advanced — adds

- Subsidised fertiliser quotas per feddan and crop (the official allocation for the season, as dated rows) tracked separately from credit: `QuotaUsed` per farmer and season with its own guarded limit.
- Farmer groups with joint guarantee: a member's overdue balance blocks new issues to the group until resolved, per contract.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two branches issue fertiliser to the same farmer at the same moment, together above the limit | The guarded update lets one through; the other `409 CREDIT_LIMIT_EXCEEDED`; no stock moved for it |
| Credit price list raised after issue | Open issues keep their line prices; only new issues use the new list |
| Settlement of 40,000.00 with 55,000.00 open and `MaxRecoveryBps` 7,000 | 28,000.00 recovered (oldest issues first); 12,000.00 paid to the farmer; 27,000.00 stays open |
| Settlement smaller than one issue's open amount | Partial allocation to that issue; `OpenMinor` decremented; status stays `Open` |
| Farmer returns 5 sealed bags of seed of 10 issued | Return at the issue line's credit price; stock back into the original batch; `UsedMinor` reduced |
| Season closes with 18,500.00 open | `RollOver` rows out of the old season and into the new; next season's available credit reduced by it |
| Same national ID registered at two branches | Unique keyed hash: the second gets `409 FARMER_EXISTS`; credit stays on one account |
| Field agent of branch A reads a farmer of branch B or another tenant | `404` |
| Data at 100×: 40k farmers, 600k issue lines a season, harvest settlements of 3,000 a day | Limit check is a primary-key update; open issues per farmer on partial index `(TenantId, FarmerId, IssuedOn) WHERE "Status" = 'Open'`; statements from ledger rows keyset-paged per farmer |
| Twice / parallel: the same settlement recovered twice (retried job) | `SettlementRecoveries` primary key `(TenantId, SettlementId)` claimed first: the retry returns the recovered 28,000.00 and posts nothing |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RecoverFromSettlement(Tx: TTx, TenantId: string, In: { FarmerId: string; SettlementId: string; SettlementMinor: bigint; MaxRecoveryBps: bigint }) {
  const [Claim] = await Tx.insert(SettlementRecoveries).values({ TenantId, SettlementId: In.SettlementId, RecoveredMinor: 0n })
    .onConflictDoNothing().returning({ SettlementId: SettlementRecoveries.SettlementId })
  if (!Claim) {
    const [Prev] = await Tx.select({ RecoveredMinor: SettlementRecoveries.RecoveredMinor }).from(SettlementRecoveries)
      .where(and(eq(SettlementRecoveries.TenantId, TenantId), eq(SettlementRecoveries.SettlementId, In.SettlementId)))
    return Prev.RecoveredMinor
  }
  const Cap = (In.SettlementMinor * In.MaxRecoveryBps) / 10_000n
  const Open = await Tx.select({ Id: CreditIssues.Id, SeasonId: CreditIssues.SeasonId, OpenMinor: CreditIssues.OpenMinor }).from(CreditIssues)
    .where(and(eq(CreditIssues.TenantId, TenantId), eq(CreditIssues.FarmerId, In.FarmerId), eq(CreditIssues.Status, "Open")))
    .orderBy(asc(CreditIssues.IssuedOn), asc(CreditIssues.Id)).limit(500).for("update")
  let Left = Cap
  for (const I of Open) {
    if (Left === 0n) break
    const Take = I.OpenMinor < Left ? I.OpenMinor : Left
    await Tx.insert(FarmerLedger).values({ TenantId, FarmerId: In.FarmerId, SeasonId: I.SeasonId, AmountMinor: -Take, Kind: "Recovery", ReferenceType: "Settlement", ReferenceId: `${In.SettlementId}:${I.Id}` })
    await Tx.update(CreditIssues).set({ OpenMinor: sql`${CreditIssues.OpenMinor} - ${Take}`, Status: sql`CASE WHEN ${CreditIssues.OpenMinor} = ${Take} THEN 'Paid' ELSE 'Open' END` })
      .where(and(eq(CreditIssues.TenantId, TenantId), eq(CreditIssues.Id, I.Id)))
    await Tx.update(FarmerSeasonCredit).set({ UsedMinor: sql`${FarmerSeasonCredit.UsedMinor} - ${Take}` })
      .where(and(eq(FarmerSeasonCredit.TenantId, TenantId), eq(FarmerSeasonCredit.FarmerId, In.FarmerId), eq(FarmerSeasonCredit.SeasonId, I.SeasonId)))
    Left -= Take
  }
  await Tx.update(SettlementRecoveries).set({ RecoveredMinor: Cap - Left })
    .where(and(eq(SettlementRecoveries.TenantId, TenantId), eq(SettlementRecoveries.SettlementId, In.SettlementId)))
  return Cap - Left
}
```

It runs inside the settlement's transaction, after the settlement amount is final and before the payout to the farmer is created for `SettlementMinor − Recovered`. Open issues are locked oldest first in a fixed order, so two settlements of one farmer serialise. The `SettlementRecoveries` claim row (primary key `(TenantId, SettlementId)`) is taken first, so a retried or parallel run returns the first run's amount and allocates nothing more; per-issue ledger keys alone are not enough, because a retry sees smaller open amounts and would allocate to the next issue. Rolled-over issues keep their original `IssuedOn`, so they are recovered first, and decrement the new season's `UsedMinor` they were added to.

Other stacks: any ORM with row locks; ERP receivables work if they keep the per-issue allocation and the guarded limit.

## Verify

- [ ] `[M]` Parallel issues above the limit: one succeeds, `UsedMinor` never exceeds `LimitMinor`, and no stock moved for the refused one.
- [ ] `[M]` Changing the price list leaves open issues unchanged.
- [ ] `[S]` A settlement recovers at most `MaxRecoveryBps` of its amount, oldest issues first; running it twice recovers once.
- [ ] `[S]` Season close rolls the open balance into the next season and reduces its available credit.
- [ ] `[A]` Subsidised quota use cannot pass the farmer's allocation.

## Pitfalls

- **Credit price recomputed at recovery time** → farmers charged a price they never agreed to → price fixed on the issue line.
- **Taking the whole crop payment against old debt** → the farmer has nothing to live on and stops delivering → contract's maximum recovery share.
- **Writing off unpaid balances at season end** → the debt disappears from the next season → roll-over rows.

## Related

`domains/agriculture/weighbridge-trading.md` · `domains/agriculture/crop-cycles.md` · `domains/fintech/microfinance-loans.md` · `domains/inventory/stock-ledger.md` · `domains/fintech/credit-limits.md` · `backend/data/money.md`
